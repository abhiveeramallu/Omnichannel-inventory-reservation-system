"""SQLAlchemy ORM models.

The schema itself is owned by Alembic (alembic/versions); these classes mirror it.
Integrity rules that protect money and stock are enforced by the database
(CHECK constraints, UNIQUE constraints), not only by application code.
"""
from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


# ---------------------------------------------------------------- catalogue

class Location(Base):
    __tablename__ = "locations"

    id: Mapped[str] = mapped_column(String(16), primary_key=True)
    kind: Mapped[str] = mapped_column(String(16))  # WAREHOUSE | STORE
    name: Mapped[str] = mapped_column(String(64))
    x_km: Mapped[float] = mapped_column(Float)
    y_km: Mapped[float] = mapped_column(Float)


class Sku(Base):
    __tablename__ = "skus"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    price_cents: Mapped[int] = mapped_column(Integer)


class Inventory(Base):
    """One row per (SKU, location).

    on_hand       physical units in the building (drops when an order is allocated)
    reserved      units held by live reservations / in-flight checkouts
    safety_stock  units online orders may never take
    available     = on_hand - reserved
    online_avail  = on_hand - reserved - safety_stock
    """

    __tablename__ = "inventory"
    __table_args__ = (
        CheckConstraint("on_hand >= 0", name="ck_inventory_on_hand_nonneg"),
        CheckConstraint("reserved >= 0", name="ck_inventory_reserved_nonneg"),
        CheckConstraint("safety_stock >= 0", name="ck_inventory_safety_nonneg"),
        CheckConstraint("reserved <= on_hand", name="ck_inventory_reserved_le_on_hand"),
        CheckConstraint(
            "reserved = 0 OR on_hand - reserved >= safety_stock",
            name="ck_inventory_safety_stock_protected",
        ),
    )

    sku_id: Mapped[str] = mapped_column(ForeignKey("skus.id"), primary_key=True)
    location_id: Mapped[str] = mapped_column(ForeignKey("locations.id"), primary_key=True)
    on_hand: Mapped[int] = mapped_column(Integer)
    reserved: Mapped[int] = mapped_column(Integer, default=0)
    safety_stock: Mapped[int] = mapped_column(Integer, default=0)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


# ---------------------------------------------------------------- reservations

class Reservation(Base):
    """ACTIVE -> CONFIRMED (checkout started) -> CONSUMED (allocated) | RELEASED (declined)
    ACTIVE -> EXPIRED (sweeper)"""

    __tablename__ = "reservations"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    customer_id: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(16))
    ship_to_x: Mapped[float] = mapped_column(Float)
    ship_to_y: Mapped[float] = mapped_column(Float)
    allocation_plan: Mapped[dict] = mapped_column(JSONB)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class ReservationLine(Base):
    """A hold of `qty` units of `sku_id` at `location_id`."""

    __tablename__ = "reservation_lines"
    __table_args__ = (CheckConstraint("qty > 0", name="ck_reservation_lines_qty_pos"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    reservation_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("reservations.id"), index=True)
    sku_id: Mapped[str] = mapped_column(ForeignKey("skus.id"))
    location_id: Mapped[str] = mapped_column(ForeignKey("locations.id"))
    qty: Mapped[int] = mapped_column(Integer)


# ---------------------------------------------------------------- orders / saga

class Order(Base):
    """The checkout saga. Its `status` column *is* the persisted saga state.

    PAYMENT_PENDING -> PAID -> ALLOCATED -> CONFIRMED
    PAYMENT_PENDING -> PAYMENT_UNKNOWN -> (reconcile) -> PAID | PAYMENT_DECLINED
    PAYMENT_PENDING -> PAYMENT_DECLINED
    """

    __tablename__ = "orders"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    # UNIQUE: one order per reservation, whatever idempotency key the client used.
    reservation_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("reservations.id"), unique=True
    )
    customer_id: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(32))
    amount_cents: Mapped[int] = mapped_column(Integer)
    payment_status: Mapped[str] = mapped_column(String(16))  # NONE|APPROVED|DECLINED|UNKNOWN|VOIDED
    payment_attempts: Mapped[int] = mapped_column(Integer, default=0)
    lease_owner: Mapped[str | None] = mapped_column(String(64), nullable=True)
    lease_until: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class OrderEvent(Base):
    """Append-only saga log: every state transition, who made it, and why."""

    __tablename__ = "order_events"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    order_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("orders.id"), index=True)
    from_status: Mapped[str | None] = mapped_column(String(32), nullable=True)
    to_status: Mapped[str] = mapped_column(String(32))
    actor: Mapped[str] = mapped_column(String(64))
    detail: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Allocation(Base):
    """Final fulfilment: `qty` of `sku_id` ships from `location_id` for `order_id`."""

    __tablename__ = "allocations"
    __table_args__ = (
        UniqueConstraint("order_id", "location_id", "sku_id", name="uq_allocations_line"),
        CheckConstraint("qty > 0", name="ck_allocations_qty_pos"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    order_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("orders.id"), index=True)
    location_id: Mapped[str] = mapped_column(ForeignKey("locations.id"))
    sku_id: Mapped[str] = mapped_column(ForeignKey("skus.id"))
    qty: Mapped[int] = mapped_column(Integer)
    distance_km: Mapped[float] = mapped_column(Float)


# ---------------------------------------------------------------- idempotency

class IdempotencyKey(Base):
    __tablename__ = "idempotency_keys"

    scope: Mapped[str] = mapped_column(String(64), primary_key=True)
    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    request_hash: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(16))  # IN_PROGRESS | COMPLETED
    owner: Mapped[str | None] = mapped_column(String(64), nullable=True)
    locked_until: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    response_code: Mapped[int | None] = mapped_column(Integer, nullable=True)
    response_body: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
