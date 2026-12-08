"""Checkout saga: confirm reservation -> charge -> allocate -> confirm order.

The saga state is the `orders.status` column; every step is its own short
database transaction that (a) locks the order row, (b) checks the order is
still in the state the step expects, (c) does the step's writes and moves the
status forward, and (d) appends to `order_events`. Because of (b), running the
same step twice (a retry, or two replicas racing) is harmless: the second
attempt sees the status already moved and does nothing.

    PAYMENT_PENDING --charge ok--> PAID --allocate--> ALLOCATED --> CONFIRMED
          |   \\--declined--> PAYMENT_DECLINED  (holds released)
          \\--timeout/crash--> PAYMENT_UNKNOWN --reconcile--> PAID | PAYMENT_DECLINED

Who drives a saga:
* the replica that received POST /checkout, inline, while it holds the lease;
* otherwise the recovery worker on any replica, once `lease_until` passes
  (owner crashed, or a PAYMENT_UNKNOWN order is due for reconciliation).

The payment call is the one step outside a transaction. It is made safe by
using the order id as the provider's idempotency key and by recording
`payment_attempts` *before* calling: after a crash we know a call may have
happened and reconcile instead of guessing.
"""
from __future__ import annotations

import logging
import os
import signal
import uuid
from collections import defaultdict
from datetime import timedelta

from sqlalchemy import func, select, text, update
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings
from app.db import repositories as repo
from app.db.models import Allocation, Location, Order, OrderEvent, Reservation, ReservationLine, Sku
from app.errors import NotFound, ReservationExpired, ReservationNotActive
from app.services.allocation_engine import distance_km
from app.services.payments.provider import APPROVED, KNOWN_STATUSES, PaymentProvider, PaymentUnknown

log = logging.getLogger(__name__)

TERMINAL = frozenset({"CONFIRMED", "PAYMENT_DECLINED"})
HTTP_STATUS = {"CONFIRMED": 201, "PAYMENT_DECLINED": 402}  # anything unfinished -> 202


class CheckoutOrchestrator:
    def __init__(self, session_factory: sessionmaker, payments: PaymentProvider, settings: Settings):
        self._sf = session_factory
        self._payments = payments
        self._settings = settings
        self._me = settings.replica_id

    # ================================================================ entry points

    def checkout(self, reservation_id: uuid.UUID, fault: str | None = None) -> tuple[int, dict]:
        order_id = self._start(reservation_id, fault)
        self.drive(order_id, reconcile=False, fault=fault)
        order = self.get_order(order_id)
        return HTTP_STATUS.get(order["status"], 202), order

    def drive(self, order_id: uuid.UUID, reconcile: bool, fault: str | None = None) -> str:
        """Advance the saga as far as possible. Returns the status it stopped at.

        reconcile=False (inline request): stop at PAYMENT_UNKNOWN and let the
        worker resolve it. reconcile=True (worker): query the provider."""
        for _ in range(10):  # each iteration moves at least one step or returns
            order = self._load(order_id)
            status = order.status
            if status in TERMINAL:
                return status
            if status == "PAYMENT_PENDING":
                if order.payment_attempts == 0:
                    self._charge(order, fault)
                elif reconcile:
                    # We only get here after the lease expired: the driver that sent
                    # the charge died before recording the answer. Don't guess.
                    self._mark_unknown(order_id, "driver died during payment call")
                else:
                    return status  # another request is mid-charge right now
            elif status == "PAYMENT_UNKNOWN":
                if not reconcile or not self._reconcile(order):
                    return status
            elif status == "PAID":
                self._allocate(order_id, fault)
            elif status == "ALLOCATED":
                self._confirm(order_id)
        return self._load(order_id).status

    def recover_once(self, limit: int = 20) -> int:
        """Worker tick: take over sagas whose lease expired and drive them."""
        with self._sf() as s, s.begin():
            ids = repo.claim_stale_sagas(s, self._me, self._settings.saga_lease_seconds, limit)
        for order_id in ids:
            try:
                final = self.drive(order_id, reconcile=True)
                log.info("recovered order %s -> %s", order_id, final)
            except Exception:  # keep going; lease expiry will hand it to someone again
                log.exception("recovery of order %s failed", order_id)
        return len(ids)

    # ================================================================ step 1: confirm reservation

    def _start(self, reservation_id: uuid.UUID, fault: str | None) -> uuid.UUID:
        expired = False
        with self._sf() as s, s.begin():
            # Row lock on the reservation serialises: concurrent checkouts of the
            # same cart, and checkout vs the expiry sweeper.
            res = s.scalars(
                select(Reservation).where(Reservation.id == reservation_id).with_for_update()
            ).one_or_none()
            if res is None:
                raise NotFound(f"reservation {reservation_id} not found")
            existing = s.scalar(select(Order.id).where(Order.reservation_id == reservation_id))
            if existing is not None:
                return existing  # duplicate checkout of the same cart: resume, never a 2nd order
            if res.status == "EXPIRED":  # the sweeper got there first: same answer as below
                raise ReservationExpired("reservation expired before checkout", reservation_id=str(reservation_id))
            if res.status != "ACTIVE":
                raise ReservationNotActive(f"reservation is {res.status}", status=res.status)

            now = s.scalar(select(func.now()))
            if res.expires_at <= now:
                # Sweeper hasn't got to it yet; release it ourselves.
                repo.release(s, repo.reservation_holds(s, res.id))
                res.status = "EXPIRED"
                expired = True
            else:
                amount = s.scalar(
                    select(func.coalesce(func.sum(ReservationLine.qty * Sku.price_cents), 0))
                    .join(Sku, Sku.id == ReservationLine.sku_id)
                    .where(ReservationLine.reservation_id == res.id)
                )
                order = Order(
                    id=uuid.uuid4(),
                    reservation_id=res.id,
                    customer_id=res.customer_id,
                    status="PAYMENT_PENDING",
                    amount_cents=int(amount),
                    payment_status="NONE",
                    payment_attempts=0,
                    lease_owner=self._me,
                    lease_until=now + timedelta(seconds=self._settings.saga_lease_seconds),
                )
                res.status = "CONFIRMED"  # no longer expirable: holds now belong to the saga
                s.add(order)
                s.flush()
                self._event(s, order.id, None, "PAYMENT_PENDING", {"reservation_id": str(res.id)})
                order_id = order.id
        if expired:
            raise ReservationExpired("reservation expired before checkout", reservation_id=str(reservation_id))
        self._fault(fault, "after_reservation_confirmed")
        return order_id

    # ================================================================ step 2: payment

    def _charge(self, order: Order, fault: str | None) -> None:
        # Record the attempt before calling (and claim it: only one driver may send).
        with self._sf() as s, s.begin():
            claimed = s.execute(
                update(Order)
                .where(Order.id == order.id, Order.status == "PAYMENT_PENDING", Order.payment_attempts == 0)
                .values(payment_attempts=1, lease_owner=self._me, lease_until=self._lease_expr())
            ).rowcount
        if not claimed:
            return  # someone else is charging; the drive loop re-reads state

        try:
            result = self._payments.charge(str(order.id), order.amount_cents)
            if result not in KNOWN_STATUSES:  # only DECLINED/VOIDED prove no money was taken
                raise PaymentUnknown(f"unrecognised payment status {result!r}")
        except PaymentUnknown as exc:
            self._mark_unknown(order.id, str(exc))
            return

        if result == APPROVED:
            self._fault(fault, "after_payment_approved")  # charged, but PAID not yet persisted
            self._mark_paid(order.id, "charge approved")
            self._fault(fault, "after_paid")  # PAID persisted, allocation not done
        else:
            self._decline(order.id, payment_status=result)

    def _reconcile(self, order: Order) -> bool:
        """Ask the provider what really happened. True if resolved."""
        pid = str(order.id)
        try:
            status = self._payments.status(pid)
            if status is None:
                # Provider never recorded it. Void atomically: returns the real
                # outcome if the charge lands right now, otherwise a tombstone
                # guarantees a delayed charge request can never succeed later.
                status = self._payments.void(pid)
            if status not in KNOWN_STATUSES:
                raise PaymentUnknown(f"unrecognised payment status {status!r}")
        except PaymentUnknown as exc:
            with self._sf() as s, s.begin():
                s.execute(
                    update(Order)
                    .where(Order.id == order.id, Order.status == "PAYMENT_UNKNOWN")
                    .values(lease_owner=None, lease_until=self._lease_expr(self._settings.reconcile_delay_seconds),
                            last_error=f"reconcile: {exc}")
                )
            return False
        if status == APPROVED:
            self._mark_paid(order.id, "reconciled: provider says charged")
        else:
            self._decline(order.id, payment_status=status)
        return True

    def _mark_unknown(self, order_id: uuid.UUID, reason: str) -> None:
        with self._sf() as s, s.begin():
            o = self._lock(s, order_id)
            if o.status != "PAYMENT_PENDING":
                return
            o.status, o.payment_status = "PAYMENT_UNKNOWN", "UNKNOWN"
            o.last_error = reason
            # Hand the order to the reconciler: lease ends after a short delay.
            o.lease_owner = None
            o.lease_until = s.scalar(select(self._lease_expr(self._settings.reconcile_delay_seconds)))
            self._event(s, order_id, "PAYMENT_PENDING", "PAYMENT_UNKNOWN", {"reason": reason})

    def _mark_paid(self, order_id: uuid.UUID, reason: str) -> None:
        with self._sf() as s, s.begin():
            o = self._lock(s, order_id)
            if o.status not in ("PAYMENT_PENDING", "PAYMENT_UNKNOWN"):
                return
            prev = o.status
            o.status, o.payment_status = "PAID", "APPROVED"
            self._renew(s, o)
            self._event(s, order_id, prev, "PAID", {"reason": reason})

    def _decline(self, order_id: uuid.UUID, payment_status: str) -> None:
        """Compensation: give the held units back. Nothing else was done yet."""
        with self._sf() as s, s.begin():
            o = self._lock(s, order_id)
            if o.status not in ("PAYMENT_PENDING", "PAYMENT_UNKNOWN"):
                return
            res = s.scalars(select(Reservation).where(Reservation.id == o.reservation_id).with_for_update()).one()
            repo.release(s, repo.reservation_holds(s, res.id))
            res.status = "RELEASED"
            prev = o.status
            o.status, o.payment_status = "PAYMENT_DECLINED", payment_status
            o.lease_owner = None
            self._event(s, order_id, prev, "PAYMENT_DECLINED", {"payment_status": payment_status})

    # ================================================================ step 3/4: allocate, confirm

    def _allocate(self, order_id: uuid.UUID, fault: str | None) -> None:
        with self._sf() as s, s.begin():
            o = self._lock(s, order_id)
            if o.status != "PAID":
                return
            res = s.scalars(select(Reservation).where(Reservation.id == o.reservation_id).with_for_update()).one()
            holds = repo.reservation_holds(s, res.id)
            repo.commit_sale(s, holds)  # reserved -> sold at exactly the held nodes

            coords = {l.id: (l.x_km, l.y_km) for l in s.scalars(
                select(Location).where(Location.id.in_({h.location_id for h in holds})))}
            merged: dict[tuple[str, str], int] = defaultdict(int)
            for h in holds:
                merged[(h.location_id, h.sku_id)] += h.qty
            for (loc, sku), qty in sorted(merged.items()):
                s.add(Allocation(order_id=o.id, location_id=loc, sku_id=sku, qty=qty,
                                 distance_km=round(distance_km((res.ship_to_x, res.ship_to_y), coords[loc]), 3)))
            res.status = "CONSUMED"
            o.status = "ALLOCATED"
            self._renew(s, o)
            self._event(s, order_id, "PAID", "ALLOCATED", {"shipments": len({loc for loc, _ in merged})})
        self._fault(fault, "after_allocated")

    def _confirm(self, order_id: uuid.UUID) -> None:
        with self._sf() as s, s.begin():
            o = self._lock(s, order_id)
            if o.status != "ALLOCATED":
                return
            o.status = "CONFIRMED"
            o.lease_owner = None
            self._event(s, order_id, "ALLOCATED", "CONFIRMED", None)

    # ================================================================ reads

    def get_order(self, order_id: uuid.UUID) -> dict:
        with self._sf() as s:
            o = s.get(Order, order_id)
            if o is None:
                raise NotFound(f"order {order_id} not found")
            shipments: dict[str, dict] = {}
            for a in s.scalars(select(Allocation).where(Allocation.order_id == order_id).order_by(Allocation.id)):
                sh = shipments.setdefault(a.location_id, {"location_id": a.location_id,
                                                          "distance_km": a.distance_km, "lines": []})
                sh["lines"].append({"sku_id": a.sku_id, "qty": a.qty})
            return {
                "order_id": str(o.id),
                "reservation_id": str(o.reservation_id),
                "customer_id": o.customer_id,
                "status": o.status,
                "payment_status": o.payment_status,
                "amount_cents": o.amount_cents,
                "shipments": sorted(shipments.values(), key=lambda x: x["location_id"]),
            }

    def order_history(self, order_id: uuid.UUID) -> list[dict]:
        with self._sf() as s:
            return [
                {"from": e.from_status, "to": e.to_status, "actor": e.actor, "detail": e.detail,
                 "at": e.created_at.isoformat()}
                for e in s.scalars(select(OrderEvent).where(OrderEvent.order_id == order_id).order_by(OrderEvent.id))
            ]

    # ================================================================ helpers

    def _load(self, order_id: uuid.UUID) -> Order:
        with self._sf() as s:
            o = s.get(Order, order_id)
            if o is None:
                raise NotFound(f"order {order_id} not found")
            return o

    @staticmethod
    def _lock(s: Session, order_id: uuid.UUID) -> Order:
        return s.scalars(select(Order).where(Order.id == order_id).with_for_update()).one()

    def _lease_expr(self, seconds: float | None = None):
        secs = self._settings.saga_lease_seconds if seconds is None else seconds
        return text(f"now() + interval '{float(secs)} seconds'")

    def _renew(self, s: Session, o: Order) -> None:
        o.lease_owner = self._me
        o.lease_until = s.scalar(select(self._lease_expr()))

    def _event(self, s: Session, order_id: uuid.UUID, frm: str | None, to: str, detail: dict | None) -> None:
        s.add(OrderEvent(order_id=order_id, from_status=frm, to_status=to, actor=self._me, detail=detail))

    def _fault(self, fault: str | None, point: str) -> None:
        """Test hook: die exactly like `kill -9` at a named point (only if enabled)."""
        if fault == point and self._settings.fault_injection_enabled:
            log.warning("FAULT INJECTION: SIGKILL at %s", point)
            os.kill(os.getpid(), signal.SIGKILL)
