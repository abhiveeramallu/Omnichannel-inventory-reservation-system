"""Read-only views for the operator UI: catalogue, recent activity, totals.

Plain reads, no locks. They show committed state and may be a moment stale,
which is fine for a dashboard; nothing here feeds a write decision.
"""
from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db.models import Inventory, Order, Reservation, ReservationLine, Sku


def list_skus(session: Session) -> list[dict]:
    online = func.greatest(Inventory.on_hand - Inventory.reserved - Inventory.safety_stock, 0)
    rows = session.execute(
        select(
            Sku.id, Sku.name, Sku.price_cents,
            func.coalesce(func.sum(Inventory.on_hand), 0),
            func.coalesce(func.sum(Inventory.reserved), 0),
            func.coalesce(func.sum(online), 0),
            func.count(Inventory.location_id).filter(online > 0),
        )
        .outerjoin(Inventory, Inventory.sku_id == Sku.id)
        .group_by(Sku.id)
        .order_by(Sku.id)
    ).all()
    return [
        {"sku_id": sid, "name": name, "price_cents": price, "on_hand": int(oh), "reserved": int(res),
         "available_online": int(av), "nodes_with_stock": int(nodes)}
        for sid, name, price, oh, res, av, nodes in rows
    ]


def recent_reservations(session: Session, limit: int, customer_id: str | None = None,
                        status: str | None = None) -> list[dict]:
    units = (
        select(ReservationLine.reservation_id, func.sum(ReservationLine.qty).label("units"))
        .group_by(ReservationLine.reservation_id)
        .subquery()
    )
    q = select(Reservation, func.coalesce(units.c.units, 0)).outerjoin(units, units.c.reservation_id == Reservation.id)
    if customer_id is not None:
        q = q.where(Reservation.customer_id == customer_id)
    if status is not None:
        q = q.where(Reservation.status == status)
    rows = session.execute(q.order_by(Reservation.created_at.desc(), Reservation.id).limit(limit)).all()
    return [
        {"reservation_id": str(r.id), "customer_id": r.customer_id, "status": r.status, "units": int(u),
         "shipments": (r.allocation_plan or {}).get("shipments"),
         "created_at": r.created_at.isoformat(), "expires_at": r.expires_at.isoformat()}
        for r, u in rows
    ]


def recent_orders(session: Session, limit: int, customer_id: str | None = None,
                  status: str | None = None) -> list[dict]:
    q = select(Order)
    if customer_id is not None:
        q = q.where(Order.customer_id == customer_id)
    if status is not None:
        q = q.where(Order.status == status)
    return [
        {"order_id": str(o.id), "reservation_id": str(o.reservation_id), "customer_id": o.customer_id,
         "status": o.status, "payment_status": o.payment_status, "amount_cents": o.amount_cents,
         "created_at": o.created_at.isoformat(), "updated_at": o.updated_at.isoformat()}
        for o in session.scalars(q.order_by(Order.created_at.desc(), Order.id).limit(limit))
    ]


def stats(session: Session) -> dict:
    inv = session.execute(
        select(
            func.coalesce(func.sum(Inventory.on_hand), 0),
            func.coalesce(func.sum(Inventory.reserved), 0),
            func.coalesce(func.sum(Inventory.safety_stock), 0),
            func.coalesce(func.sum(func.greatest(
                Inventory.on_hand - Inventory.reserved - Inventory.safety_stock, 0)), 0),
        )
    ).one()
    orders = dict(session.execute(select(Order.status, func.count()).group_by(Order.status)).all())
    reservations = dict(session.execute(select(Reservation.status, func.count()).group_by(Reservation.status)).all())
    payments = dict(session.execute(select(Order.payment_status, func.count()).group_by(Order.payment_status)).all())
    revenue = session.scalar(
        select(func.coalesce(func.sum(Order.amount_cents), 0)).where(Order.status == "CONFIRMED"))
    return {
        "inventory": {"on_hand": int(inv[0]), "reserved": int(inv[1]), "safety_stock": int(inv[2]),
                      "available_online": int(inv[3])},
        "orders_by_status": {k: int(v) for k, v in orders.items()},
        "reservations_by_status": {k: int(v) for k, v in reservations.items()},
        "payments_by_status": {k: int(v) for k, v in payments.items()},
        "confirmed_revenue_cents": int(revenue),
    }
