"""The payment provider's side of the world (the "bank").

Shared by the in-process test provider and the HTTP mock service in
harness/. Behaviour per *new* payment_id:

    80%  APPROVE          charge succeeds, answer returned
    15%  DECLINE          charge refused, answer returned
     5%  TIMEOUT          no answer reaches the caller; half the time the
                          card WAS charged (TIMEOUT_CHARGED), half the time
                          the request was lost and nothing exists (TIMEOUT_LOST)

The provider is idempotent by payment_id: charging an id again returns the
stored outcome and never charges twice. `void` atomically returns the stored
outcome if there is one, otherwise records a VOIDED tombstone so a late,
delayed charge request with that id can never succeed afterwards.
"""
from __future__ import annotations

import random
import threading
from collections import deque
from dataclasses import dataclass

APPROVED, DECLINED, VOIDED = "APPROVED", "DECLINED", "VOIDED"
OUTCOMES = ("APPROVE", "DECLINE", "TIMEOUT_CHARGED", "TIMEOUT_LOST")


@dataclass(frozen=True)
class ChargeResult:
    status: str | None  # what the provider recorded (None: nothing recorded)
    timed_out: bool  # True: the caller never hears back


class PaymentSimulator:
    def __init__(self, approve_rate: float = 0.80, decline_rate: float = 0.15, seed: int | None = None):
        self.approve_rate = approve_rate
        self.decline_rate = decline_rate
        self._rng = random.Random(seed)
        self._lock = threading.Lock()
        self._payments: dict[str, dict] = {}
        self._forced: deque[str] = deque()

    def force(self, *outcomes: str) -> None:
        """Tests: the next N new charges get these outcomes, in order."""
        for o in outcomes:
            if o not in OUTCOMES:
                raise ValueError(o)
        with self._lock:
            self._forced.extend(outcomes)

    def configure(self, approve_rate: float, decline_rate: float) -> None:
        with self._lock:
            self.approve_rate, self.decline_rate = approve_rate, decline_rate
            self._forced.clear()

    def forced(self) -> list[str]:
        """Outcomes still queued by force(), next first."""
        with self._lock:
            return list(self._forced)

    def _roll(self) -> str:
        if self._forced:
            return self._forced.popleft()
        r = self._rng.random()
        if r < self.approve_rate:
            return "APPROVE"
        if r < self.approve_rate + self.decline_rate:
            return "DECLINE"
        return "TIMEOUT_CHARGED" if self._rng.random() < 0.5 else "TIMEOUT_LOST"

    def charge(self, payment_id: str, amount_cents: int) -> ChargeResult:
        with self._lock:
            existing = self._payments.get(payment_id)
            if existing is not None:
                return ChargeResult(existing["status"], timed_out=False)
            outcome = self._roll()
            if outcome == "TIMEOUT_LOST":
                return ChargeResult(None, timed_out=True)
            status = DECLINED if outcome == "DECLINE" else APPROVED
            self._payments[payment_id] = {"status": status, "amount_cents": amount_cents}
            return ChargeResult(status, timed_out=outcome == "TIMEOUT_CHARGED")

    def status(self, payment_id: str) -> str | None:
        with self._lock:
            p = self._payments.get(payment_id)
            return None if p is None else p["status"]

    def void(self, payment_id: str) -> str:
        with self._lock:
            p = self._payments.setdefault(payment_id, {"status": VOIDED, "amount_cents": 0})
            return p["status"]

    def ledger(self) -> dict[str, dict]:
        with self._lock:
            return {k: dict(v) for k, v in self._payments.items()}

    def reset(self) -> None:
        with self._lock:
            self._payments.clear()
            self._forced.clear()
