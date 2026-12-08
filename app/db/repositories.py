"""All SQL that touches stock counters or claims work lives here.

Concurrency rules used throughout:

* No table or global lock. Every stock change is a single conditional UPDATE on
  one (sku, location) row. Postgres takes a row lock, and under READ COMMITTED
  re-checks the WHERE clause against the latest committed row before applying
  it, so two transactions can never both take the last unit.
* Rows are always updated in (sku_id, location_id) order, so two transactions
  that touch the same rows lock them in the same order and cannot deadlock.
* Background work is claimed with SELECT ... FOR UPDATE SKIP LOCKED, so both
  replicas can run the same worker without processing the same row twice.
"""
from __future__ import annotations

import uuid
from collections import defaultdict
from dataclasses import dataclass
from typing import Iterable

from sqlalchemy import and_, select, text, update
from sqlalchemy.orm import Session

from app.db.models import Inventory, Location, Order, Reservation, ReservationLine

UNFINISHED_ORDER_STATES = ("PAYMENT_PENDING", "PAYMENT_UNKNOWN", "PAID", "ALLOCATED")


@dataclass(frozen=True)
class Hold:
    sku_id: str
    location_id: str
    qty: int


def _sorted(holds: Iterable[Hold]) -> list[Hold]:
    """Merge duplicates and sort into the global lock order."""
    merged: dict[tuple[str, str], int] = defaultdict(int)
    for h in holds:
        merged[(h.sku_id, h.location_id)] += h.qty
    return [Hold(s, l, q) for (s, l), q in sorted(merged.items())]


# ------------------------------------------------------------------ reads

def online_availability(
    session: Session, sku_ids: Iterable[str]
) -> tuple[dict[str, dict[str, int]], dict[str, tuple[float, float]]]:
    """Snapshot of sellable units and node coordinates.

    Returns ({location_id: {sku_id: on_hand - reserved - safety_stock}},
             {location_id: (x_km, y_km)}).

    Plain read, no locks. It may be stale by the time we reserve; the
    conditional UPDATE in `try_reserve` is what actually guarantees correctness.
    """
    rows = session.execute(
        select(
            Inventory.location_id,
            Inventory.sku_id,
            (Inventory.on_hand - Inventory.reserved - Inventory.safety_stock).label("avail"),
            Location.x_km,
            Location.y_km,
        )
        .join(Location, Location.id == Inventory.location_id)
        .where(
            Inventory.sku_id.in_(list(sku_ids)),
            Inventory.on_hand - Inventory.reserved - Inventory.safety_stock > 0,
        )
    ).all()
    stock: dict[str, dict[str, int]] = defaultdict(dict)
    coords: dict[str, tuple[float, float]] = {}
    for loc, sku, avail, x, y in rows:
        stock[loc][sku] = avail
        coords[loc] = (x, y)
    return dict(stock), coords


def reservation_holds(session: Session, reservation_id: uuid.UUID) -> list[Hold]:
    rows = session.execute(
        select(ReservationLine.sku_id, ReservationLine.location_id, ReservationLine.qty).where(
            ReservationLine.reservation_id == reservation_id
        )
    ).all()
    return [Hold(*r) for r in rows]


# ------------------------------------------------------------------ stock writes

def try_reserve(session: Session, holds: Iterable[Hold]) -> Hold | None:
    """Atomically move units from available to reserved for each hold.

    Returns None on success, or the first hold that could not be satisfied
    (caller must roll back the transaction/savepoint in that case).
    """
    for h in _sorted(holds):
        result = session.execute(
            update(Inventory)
            .where(
                and_(
                    Inventory.sku_id == h.sku_id,
                    Inventory.location_id == h.location_id,
                    Inventory.on_hand - Inventory.reserved - Inventory.safety_stock >= h.qty,
                )
            )
            .values(reserved=Inventory.reserved + h.qty)
        )
        if result.rowcount != 1:
            return h
    return None


def release(session: Session, holds: Iterable[Hold]) -> None:
    """Return held units to available stock (expiry, decline, void)."""
    for h in _sorted(holds):
        result = session.execute(
            update(Inventory)
            .where(
                and_(
                    Inventory.sku_id == h.sku_id,
                    Inventory.location_id == h.location_id,
                    Inventory.reserved >= h.qty,
                )
            )
            .values(reserved=Inventory.reserved - h.qty)
        )
        if result.rowcount != 1:
            raise RuntimeError(f"release underflow for {h}")  # bug: holds and counter disagree


def commit_sale(session: Session, holds: Iterable[Hold]) -> None:
    """Held units leave the building: on_hand and reserved both drop by qty."""
    for h in _sorted(holds):
        result = session.execute(
            update(Inventory)
            .where(
                and_(
                    Inventory.sku_id == h.sku_id,
                    Inventory.location_id == h.location_id,
                    Inventory.reserved >= h.qty,
                )
            )
            .values(on_hand=Inventory.on_hand - h.qty, reserved=Inventory.reserved - h.qty)
        )
        if result.rowcount != 1:
            raise RuntimeError(f"sale underflow for {h}")


# ------------------------------------------------------------------ work claiming

def claim_expired_reservations(session: Session, limit: int) -> list[Reservation]:
    """Lock ACTIVE reservations whose hold time is over (database clock)."""
    return list(
        session.scalars(
            select(Reservation)
            .where(Reservation.status == "ACTIVE", Reservation.expires_at <= text("now()"))
            .order_by(Reservation.expires_at)
            .limit(limit)
            .with_for_update(skip_locked=True)
        )
    )


def claim_stale_sagas(session: Session, owner: str, lease_seconds: float, limit: int) -> list[uuid.UUID]:
    """Take over unfinished sagas whose lease ran out (owner crashed, or a
    PAYMENT_UNKNOWN order is due for reconciliation)."""
    ids = list(
        session.scalars(
            select(Order.id)
            .where(Order.status.in_(UNFINISHED_ORDER_STATES), Order.lease_until <= text("now()"))
            .order_by(Order.lease_until)
            .limit(limit)
            .with_for_update(skip_locked=True)
        )
    )
    if ids:
        session.execute(
            update(Order)
            .where(Order.id.in_(ids))
            .values(
                lease_owner=owner,
                lease_until=text(f"now() + interval '{float(lease_seconds)} seconds'"),
            )
        )
    return ids
