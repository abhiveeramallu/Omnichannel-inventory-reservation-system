"""Inventory reads and admin writes (stock levels, safety stock)."""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db.models import Inventory, Location, Sku
from app.errors import InventoryConflict, NotFound


def inventory_row(row: Inventory) -> dict:
    available = row.on_hand - row.reserved
    return {
        "sku_id": row.sku_id,
        "location_id": row.location_id,
        "on_hand": row.on_hand,
        "reserved": row.reserved,
        "safety_stock": row.safety_stock,
        "available": available,
        "available_online": max(0, available - row.safety_stock),
    }


def get_sku_inventory(session: Session, sku_id: str) -> dict:
    sku = session.get(Sku, sku_id)
    if sku is None:
        raise NotFound(f"unknown sku {sku_id}")
    rows = [
        inventory_row(r)
        for r in session.scalars(
            select(Inventory).where(Inventory.sku_id == sku_id).order_by(Inventory.location_id)
        )
    ]
    totals = {k: sum(r[k] for r in rows) for k in ("on_hand", "reserved", "available", "available_online")}
    return {"sku_id": sku_id, "price_cents": sku.price_cents, "totals": totals, "locations": rows}


def set_stock(session: Session, sku_id: str, location_id: str, on_hand: int, safety_stock: int) -> dict:
    """Admin: set absolute on_hand / safety_stock (receiving, cycle counts).

    Rejected if it would push the row below what is already reserved, or
    leave a reservation sitting inside safety stock (DB CHECK constraints).
    """
    if session.get(Sku, sku_id) is None:
        raise NotFound(f"unknown sku {sku_id}")
    if session.get(Location, location_id) is None:
        raise NotFound(f"unknown location {location_id}")
    stmt = (
        insert(Inventory)
        .values(sku_id=sku_id, location_id=location_id, on_hand=on_hand, reserved=0, safety_stock=safety_stock)
        .on_conflict_do_update(
            index_elements=[Inventory.sku_id, Inventory.location_id],
            set_={"on_hand": on_hand, "safety_stock": safety_stock},
        )
        .returning(Inventory)
    )
    try:
        with session.begin_nested():
            row = session.scalars(stmt).one()
    except IntegrityError as exc:
        raise InventoryConflict(
            "new stock level conflicts with units already reserved", sku_id=sku_id, location_id=location_id
        ) from exc
    session.refresh(row)
    return inventory_row(row)


def list_locations(session: Session) -> list[dict]:
    return [
        {"id": l.id, "kind": l.kind, "name": l.name, "x_km": l.x_km, "y_km": l.y_km}
        for l in session.scalars(select(Location).order_by(Location.id))
    ]
