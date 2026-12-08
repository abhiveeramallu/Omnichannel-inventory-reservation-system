"""HTTP handlers. Deliberately thin: validate input, pick the service call,
wrap writes in the idempotency service, serialise the result."""
from __future__ import annotations

import uuid

import json

from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import JSONResponse

from app.api.schemas import (
    CheckoutRequest,
    ErrorBody,
    Health,
    InventoryRow,
    LocationOut,
    OrderEventOut,
    OrderOut,
    OrderSummary,
    ReservationOut,
    ReservationRequest,
    ReservationSummary,
    SkuInventory,
    SkuSummary,
    Stats,
    StockUpdate,
)
from app.container import Container
from app.errors import IdempotencyKeyMissing, NotFound
from app.services import catalog_service, inventory_service

router = APIRouter()

IDEMPOTENCY_KEY_DOC = (
    "Required on every write (1-128 chars). Reusing a key with the same body replays the "
    "stored response (header Idempotent-Replayed: true); with a different body -> 422."
)
_E = {"model": ErrorBody}


def _errors(*codes: int) -> dict:
    return {c: _E for c in codes}


def _c(request: Request) -> Container:
    return request.app.state.container


def _require_key(key: str | None) -> str:
    if not key or len(key) > 128:
        raise IdempotencyKeyMissing("Idempotency-Key header (1-128 chars) is required on writes")
    return key


class CanonicalJSONResponse(JSONResponse):
    """Sorted keys, so a first response and its replay (read back from JSONB,
    which reorders keys) are byte-for-byte identical."""

    def render(self, content) -> bytes:
        return json.dumps(content, sort_keys=True, separators=(",", ":")).encode()


def _respond(result) -> JSONResponse:
    headers = {"Idempotent-Replayed": "true"} if result.replayed else {}
    return CanonicalJSONResponse(status_code=result.status_code, content=result.body, headers=headers)


@router.get("/health", response_model=Health, tags=["system"])
def health(request: Request):
    return {"status": "ok", "replica": _c(request).settings.replica_id}


# ------------------------------------------------------------------ operator views (read-only)

@router.get("/skus", response_model=list[SkuSummary], tags=["catalogue"])
def get_skus(request: Request):
    """Catalogue with stock totals across all nodes."""
    with _c(request).session_factory() as s:
        return catalog_service.list_skus(s)


@router.get("/stats", response_model=Stats, tags=["operations"])
def get_stats(request: Request):
    """Stock totals and order/reservation counts by status."""
    with _c(request).session_factory() as s:
        return catalog_service.stats(s)


@router.get("/reservations", response_model=list[ReservationSummary], tags=["reservations"],
            responses=_errors(422))
def list_reservations(
    request: Request,
    limit: int = Query(default=50, ge=1, le=200),
    customer_id: str | None = Query(default=None, min_length=1, max_length=64),
    status: str | None = Query(default=None, min_length=1, max_length=16),
):
    """Most recent first; optionally only one customer's and/or one status."""
    with _c(request).session_factory() as s:
        return catalog_service.recent_reservations(s, limit, customer_id, status)


@router.get("/orders", response_model=list[OrderSummary], tags=["orders"], responses=_errors(422))
def list_orders(
    request: Request,
    limit: int = Query(default=50, ge=1, le=200),
    customer_id: str | None = Query(default=None, min_length=1, max_length=64),
    status: str | None = Query(default=None, min_length=1, max_length=32),
):
    """Most recent first; optionally only one customer's and/or one status."""
    with _c(request).session_factory() as s:
        return catalog_service.recent_orders(s, limit, customer_id, status)


# ------------------------------------------------------------------ inventory

@router.get("/locations", response_model=list[LocationOut], tags=["catalogue"])
def get_locations(request: Request):
    with _c(request).session_factory() as s:
        return inventory_service.list_locations(s)


@router.get("/inventory/{sku_id}", response_model=SkuInventory, tags=["inventory"], responses=_errors(404))
def get_inventory(sku_id: str, request: Request):
    with _c(request).session_factory() as s:
        return inventory_service.get_sku_inventory(s, sku_id)


@router.put("/inventory/{sku_id}/{location_id}", tags=["inventory"],
            responses={200: {"model": InventoryRow}, **_errors(400, 404, 409, 422)})
def put_inventory(
    sku_id: str,
    location_id: str,
    body: StockUpdate,
    request: Request,
    idempotency_key: str | None = Header(default=None, description=IDEMPOTENCY_KEY_DOC),
):
    """Operator: set absolute on-hand and safety stock for one SKU at one node.
    409 INVENTORY_CONFLICT if the new level would undercut units already reserved."""
    c = _c(request)
    # Longer than the id columns: cannot exist (and would overflow the idempotency scope column).
    if len(sku_id) > 32 or len(location_id) > 16:
        raise NotFound(f"unknown sku/location {sku_id[:40]}/{location_id[:40]}")

    def op(session):
        return 200, inventory_service.set_stock(session, sku_id, location_id, body.on_hand, body.safety_stock)

    result = c.idempotency.run(
        key=_require_key(idempotency_key),
        scope=f"PUT /inventory/{sku_id}/{location_id}",
        payload=body.model_dump(),
        operation=op,
        atomic=True,
    )
    return _respond(result)


# ------------------------------------------------------------------ reservations

@router.post("/reservations", status_code=201, tags=["reservations"],
             responses={201: {"model": ReservationOut}, **_errors(400, 409, 422, 503)})
def create_reservation(
    body: ReservationRequest,
    request: Request,
    idempotency_key: str | None = Header(default=None, description=IDEMPOTENCY_KEY_DOC),
):
    """Hold every line of the cart for RESERVATION_TTL_SECONDS (300 s), all-or-nothing.
    409 OUT_OF_STOCK (details.shortfall) if any line cannot be met; 503
    INVENTORY_CONTENDED (not cached, safe to retry with the same key)."""
    c = _c(request)

    def op(session):
        return 201, c.reservations.reserve(
            session,
            customer_id=body.customer_id,
            ship_to=(body.ship_to.x, body.ship_to.y),
            lines=[(l.sku_id, l.qty) for l in body.lines],
        )

    result = c.idempotency.run(
        key=_require_key(idempotency_key),
        scope="POST /reservations",
        payload=body.model_dump(),
        operation=op,
        atomic=True,  # reservation rows + idempotency record commit together
    )
    return _respond(result)


@router.get("/reservations/{reservation_id}", response_model=ReservationOut, tags=["reservations"],
            responses=_errors(404, 422))
def get_reservation(reservation_id: uuid.UUID, request: Request):
    c = _c(request)
    with c.session_factory() as s:
        return c.reservations.get(s, reservation_id)


# ------------------------------------------------------------------ checkout / orders

@router.post("/checkout", status_code=201, tags=["orders"],
             responses={201: {"model": OrderOut, "description": "CONFIRMED"},
                        202: {"model": OrderOut, "description": "Accepted, not finished (e.g. PAYMENT_UNKNOWN); poll GET /orders/{id}"},
                        402: {"model": OrderOut, "description": "PAYMENT_DECLINED; holds released"},
                        **_errors(400, 404, 409, 422)})
def checkout(
    body: CheckoutRequest,
    request: Request,
    idempotency_key: str | None = Header(default=None, description=IDEMPOTENCY_KEY_DOC),
    x_fault_inject: str | None = Header(default=None, include_in_schema=False),
):
    """Run the checkout saga for an ACTIVE reservation. One order per reservation:
    a second checkout (any key) returns the same order."""
    c = _c(request)
    fault = x_fault_inject if c.settings.fault_injection_enabled else None

    def op():
        return c.checkout.checkout(body.reservation_id, fault=fault)

    result = c.idempotency.run(
        key=_require_key(idempotency_key),
        scope="POST /checkout",
        payload=body.model_dump(mode="json"),
        operation=op,
        atomic=False,  # multi-step saga; made safe by order-per-reservation uniqueness
    )
    return _respond(result)


@router.get("/orders/{order_id}", response_model=OrderOut, tags=["orders"], responses=_errors(404, 422))
def get_order(order_id: uuid.UUID, request: Request):
    return _c(request).checkout.get_order(order_id)


@router.get("/orders/{order_id}/events", response_model=list[OrderEventOut], tags=["orders"],
            responses=_errors(404, 422))
def get_order_events(order_id: uuid.UUID, request: Request):
    """The persisted saga log: every transition, which replica made it, and why."""
    c = _c(request)
    c.checkout.get_order(order_id)  # 404 if unknown
    return c.checkout.order_history(order_id)
