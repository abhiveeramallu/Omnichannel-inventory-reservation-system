"""Request and response schemas of the REST API.

Request models validate input. Response models document (and, for reads,
enforce) the shape of what the services return. Write responses are replayed
byte-for-byte from the idempotency table, so those routes declare their models
for OpenAPI only and do not re-serialise.

Timestamps are ISO-8601 strings produced by the database (UTC offset included).
"""
from __future__ import annotations

import uuid

from pydantic import BaseModel, ConfigDict, Field

# ================================================================== requests


class StockUpdate(BaseModel):
    on_hand: int = Field(ge=0, description="Absolute physical units at the node")
    safety_stock: int = Field(ge=0, default=0, description="Units online orders may never take")


class Point(BaseModel):
    x: float = Field(ge=0, le=10_000, description="km on the synthetic grid")
    y: float = Field(ge=0, le=10_000, description="km on the synthetic grid")


class CartLine(BaseModel):
    sku_id: str = Field(min_length=1, max_length=32)
    qty: int = Field(ge=1, le=100)


class ReservationRequest(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)
    ship_to: Point
    lines: list[CartLine] = Field(min_length=1, max_length=50)


class CheckoutRequest(BaseModel):
    reservation_id: uuid.UUID


# ================================================================== errors


class ErrorBody(BaseModel):
    """Every non-2xx answer from the API has this shape."""

    error: str = Field(description="Stable machine-readable code, e.g. OUT_OF_STOCK")
    message: str
    details: dict | None = None


# ================================================================== responses


class Health(BaseModel):
    status: str
    replica: str


class LocationOut(BaseModel):
    id: str
    kind: str = Field(description="WAREHOUSE or STORE")
    name: str
    x_km: float
    y_km: float


class SkuSummary(BaseModel):
    sku_id: str
    name: str
    price_cents: int
    on_hand: int
    reserved: int
    available_online: int = Field(description="Sum over nodes of max(0, on_hand - reserved - safety_stock)")
    nodes_with_stock: int


class InventoryRow(BaseModel):
    sku_id: str
    location_id: str
    on_hand: int
    reserved: int
    safety_stock: int
    available: int = Field(description="on_hand - reserved")
    available_online: int = Field(description="max(0, available - safety_stock)")


class InventoryTotals(BaseModel):
    on_hand: int
    reserved: int
    available: int
    available_online: int


class SkuInventory(BaseModel):
    sku_id: str
    price_cents: int
    totals: InventoryTotals
    locations: list[InventoryRow]


class Qty(BaseModel):
    sku_id: str
    qty: int


class Hold(BaseModel):
    sku_id: str
    location_id: str
    qty: int


class AllocationNode(BaseModel):
    location_id: str
    distance_km: float
    skus: dict[str, int]


class GreedyBaseline(BaseModel):
    shipments: int
    total_distance_km: float
    nodes: list[str]


class AllocationExplanation(BaseModel):
    """Why the optimiser chose these nodes (stored with the reservation)."""

    model_config = ConfigDict(extra="allow")

    strategy: str
    shipments: int
    total_distance_km: float
    search_complete: bool | None = None
    expansions: int | None = None
    nodes: list[AllocationNode]
    greedy_baseline: GreedyBaseline | None = None


class ReservationOut(BaseModel):
    reservation_id: str
    status: str = Field(description="ACTIVE | CONFIRMED | CONSUMED | RELEASED | EXPIRED")
    customer_id: str
    expires_at: str
    ship_to: Point
    lines: list[Qty]
    holds: list[Hold]
    allocation: AllocationExplanation


class ReservationSummary(BaseModel):
    reservation_id: str
    customer_id: str
    status: str
    units: int
    shipments: int | None
    created_at: str
    expires_at: str


class Shipment(BaseModel):
    location_id: str
    distance_km: float
    lines: list[Qty]


class OrderOut(BaseModel):
    order_id: str
    reservation_id: str
    customer_id: str
    status: str = Field(description="PAYMENT_PENDING | PAYMENT_UNKNOWN | PAID | ALLOCATED | CONFIRMED | PAYMENT_DECLINED")
    payment_status: str = Field(description="NONE | APPROVED | DECLINED | UNKNOWN | VOIDED")
    amount_cents: int
    shipments: list[Shipment]


class OrderSummary(BaseModel):
    order_id: str
    reservation_id: str
    customer_id: str
    status: str
    payment_status: str
    amount_cents: int
    created_at: str
    updated_at: str


class OrderEventOut(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    from_: str | None = Field(alias="from", serialization_alias="from")
    to: str
    actor: str = Field(description="Replica or worker that made the transition")
    detail: dict | None
    at: str


class InventoryStats(BaseModel):
    on_hand: int
    reserved: int
    safety_stock: int
    available_online: int


class Stats(BaseModel):
    inventory: InventoryStats
    orders_by_status: dict[str, int]
    reservations_by_status: dict[str, int]
    payments_by_status: dict[str, int] = Field(description="orders.payment_status counts")
    confirmed_revenue_cents: int
