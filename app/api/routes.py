"""HTTP handlers. Deliberately thin: validate input, pick the service call,
wrap writes in the idempotency service, serialise the result."""
from __future__ import annotations

import uuid

import json

from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import JSONResponse

from app.api.schemas import CheckoutRequest, ReservationRequest, StockUpdate
from app.container import Container
from app.errors import IdempotencyKeyMissing, NotFound
from app.services import catalog_service, inventory_service

router = APIRouter()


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


@router.get("/health")
def health(request: Request):
    return {"status": "ok", "replica": _c(request).settings.replica_id}


# ------------------------------------------------------------------ operator views (read-only)

@router.get("/skus")
def get_skus(request: Request):
    """Catalogue with stock totals across all nodes."""
    with _c(request).session_factory() as s:
        return catalog_service.list_skus(s)


@router.get("/stats")
def get_stats(request: Request):
    """Stock totals and order/reservation counts by status."""
    with _c(request).session_factory() as s:
        return catalog_service.stats(s)


@router.get("/reservations")
def list_reservations(request: Request, limit: int = Query(default=50, ge=1, le=200)):
    with _c(request).session_factory() as s:
        return catalog_service.recent_reservations(s, limit)


@router.get("/orders")
def list_orders(request: Request, limit: int = Query(default=50, ge=1, le=200)):
    with _c(request).session_factory() as s:
        return catalog_service.recent_orders(s, limit)


# ------------------------------------------------------------------ inventory

@router.get("/locations")
def get_locations(request: Request):
    with _c(request).session_factory() as s:
        return inventory_service.list_locations(s)


@router.get("/inventory/{sku_id}")
def get_inventory(sku_id: str, request: Request):
    with _c(request).session_factory() as s:
        return inventory_service.get_sku_inventory(s, sku_id)


@router.put("/inventory/{sku_id}/{location_id}")
def put_inventory(
    sku_id: str,
    location_id: str,
    body: StockUpdate,
    request: Request,
    idempotency_key: str | None = Header(default=None),
):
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

@router.post("/reservations")
def create_reservation(
    body: ReservationRequest, request: Request, idempotency_key: str | None = Header(default=None)
):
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


@router.get("/reservations/{reservation_id}")
def get_reservation(reservation_id: uuid.UUID, request: Request):
    c = _c(request)
    with c.session_factory() as s:
        return c.reservations.get(s, reservation_id)


# ------------------------------------------------------------------ checkout / orders

@router.post("/checkout")
def checkout(
    body: CheckoutRequest,
    request: Request,
    idempotency_key: str | None = Header(default=None),
    x_fault_inject: str | None = Header(default=None),
):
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


@router.get("/orders/{order_id}")
def get_order(order_id: uuid.UUID, request: Request):
    return _c(request).checkout.get_order(order_id)


@router.get("/orders/{order_id}/events")
def get_order_events(order_id: uuid.UUID, request: Request):
    """The persisted saga log: every transition, which replica made it, and why."""
    c = _c(request)
    c.checkout.get_order(order_id)  # 404 if unknown
    return c.checkout.order_history(order_id)
