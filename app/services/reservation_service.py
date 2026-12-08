"""Reservations: hold a cart's units at specific nodes for a fixed time.

Design choice: a reservation is a *soft allocation*. When the cart is
reserved we already decide which node each unit will ship from (using the
allocation engine) and hold the units on those exact (sku, node) rows.

Why: holds must be per node anyway, or the per-node invariant
(sold + reserved + available = initial) cannot hold. And it means the
allocation step after payment can never fail for lack of stock, so a
successful charge never has to be refunded because stock vanished.
"""
from __future__ import annotations

import logging
import random
import time
import uuid
from collections import defaultdict
from datetime import timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings
from app.db import repositories as repo
from app.db.models import Reservation, ReservationLine, Sku
from app.errors import InvalidRequest, InventoryContended, NotFound, OutOfStock
from app.services import allocation_engine

log = logging.getLogger(__name__)


class _LostRace(Exception):
    """A row we planned to reserve was taken between snapshot and UPDATE."""


class ReservationService:
    def __init__(self, settings: Settings):
        self._settings = settings

    # ------------------------------------------------------------------ reserve

    def reserve(self, session: Session, customer_id: str, ship_to: tuple[float, float],
                lines: list[tuple[str, int]]) -> dict:
        """Runs inside the caller's transaction (the idempotency layer commits
        the reservation and the idempotency record together)."""
        need: dict[str, int] = defaultdict(int)
        for sku_id, qty in lines:
            need[sku_id] += qty
        known = set(session.scalars(select(Sku.id).where(Sku.id.in_(list(need)))))
        unknown = sorted(set(need) - known)
        if unknown:
            raise InvalidRequest("unknown sku(s)", skus=unknown)

        for attempt in range(self._settings.reserve_max_attempts):
            try:
                # Savepoint: a lost race rolls back only this attempt's updates.
                with session.begin_nested():
                    return self._attempt(session, customer_id, ship_to, dict(need))
            except _LostRace:
                time.sleep(random.uniform(0, 0.005 * (attempt + 1)))
        raise InventoryContended("stock kept changing under us; retry", attempts=self._settings.reserve_max_attempts)

    def _attempt(self, session: Session, customer_id: str, ship_to: tuple[float, float],
                 need: dict[str, int]) -> dict:
        stock, coords = repo.online_availability(session, need)
        dist = {loc: allocation_engine.distance_km(ship_to, xy) for loc, xy in coords.items()}
        chosen = allocation_engine.plan(need, stock, dist, self._settings.allocation_max_expansions)
        if chosen is None:
            short = {
                s: {"requested": q, "available": sum(v.get(s, 0) for v in stock.values())}
                for s, q in need.items()
                if sum(v.get(s, 0) for v in stock.values()) < q
            }
            raise OutOfStock("not enough sellable stock", shortfall=short)

        # Everything that does not need the row locks happens before we take them:
        # from the first UPDATE until commit, other shoppers of these SKUs queue.
        baseline = allocation_engine.greedy_nearest_per_line(need, stock, dist)
        db_now = session.scalar(select(func.now()))  # database clock (fixed at txn start): no replica skew

        holds = [repo.Hold(sku, loc, qty) for loc, skus in chosen.assignments.items() for sku, qty in skus.items()]
        if repo.try_reserve(session, holds) is not None:
            raise _LostRace()

        reservation = Reservation(
            id=uuid.uuid4(),
            customer_id=customer_id,
            status="ACTIVE",
            ship_to_x=ship_to[0],
            ship_to_y=ship_to[1],
            allocation_plan=allocation_engine.explain(chosen, baseline),
            expires_at=db_now + timedelta(seconds=self._settings.reservation_ttl_seconds),
        )
        session.add(reservation)
        session.flush()
        session.add_all(
            ReservationLine(reservation_id=reservation.id, sku_id=h.sku_id, location_id=h.location_id, qty=h.qty)
            for h in holds
        )
        session.flush()
        return self._to_dict(reservation, holds)

    # ------------------------------------------------------------------ read

    def get(self, session: Session, reservation_id: uuid.UUID) -> dict:
        reservation = session.get(Reservation, reservation_id)
        if reservation is None:
            raise NotFound(f"reservation {reservation_id} not found")
        return self._to_dict(reservation, repo.reservation_holds(session, reservation_id))

    @staticmethod
    def _to_dict(r: Reservation, holds: list[repo.Hold]) -> dict:
        lines: dict[str, int] = defaultdict(int)
        for h in holds:
            lines[h.sku_id] += h.qty
        return {
            "reservation_id": str(r.id),
            "status": r.status,
            "customer_id": r.customer_id,
            "expires_at": r.expires_at.isoformat(),
            "ship_to": {"x": r.ship_to_x, "y": r.ship_to_y},
            "lines": [{"sku_id": s, "qty": q} for s, q in sorted(lines.items())],
            "holds": [
                {"sku_id": h.sku_id, "location_id": h.location_id, "qty": h.qty}
                for h in sorted(holds, key=lambda h: (h.sku_id, h.location_id))
            ],
            "allocation": r.allocation_plan,
        }

    # ------------------------------------------------------------------ expiry

    @staticmethod
    def expire_due(session_factory: sessionmaker, limit: int = 200) -> int:
        """Release every ACTIVE reservation past its expiry. Called by the
        background worker on every replica; SKIP LOCKED keeps them apart."""
        with session_factory() as s, s.begin():
            due = repo.claim_expired_reservations(s, limit)
            if not due:
                return 0
            holds: list[repo.Hold] = []
            for r in due:
                holds.extend(repo.reservation_holds(s, r.id))
                r.status = "EXPIRED"
            repo.release(s, holds)  # merged + sorted: one ordered pass, deadlock-free
        log.info("expired %d reservation(s)", len(due))
        return len(due)
