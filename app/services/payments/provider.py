"""Client-side view of the payment provider.

The orchestrator only ever sees three answers to a charge: APPROVED,
DECLINED/VOIDED (no money taken), or PaymentUnknown. PaymentUnknown covers
timeouts, connection errors and 5xx responses: in all of them the charge may
or may not have happened, so the caller must NOT treat it as a failure.
"""
from __future__ import annotations

from typing import Protocol

import httpx

from app.services.payments.simulator import APPROVED, DECLINED, VOIDED, PaymentSimulator

__all__ = ["APPROVED", "DECLINED", "VOIDED", "PaymentUnknown", "PaymentProvider",
           "HttpPaymentProvider", "InProcessPaymentProvider"]


class PaymentUnknown(Exception):
    """We could not learn the outcome of a provider call."""


class PaymentProvider(Protocol):
    def charge(self, payment_id: str, amount_cents: int) -> str: ...
    def status(self, payment_id: str) -> str | None: ...
    def void(self, payment_id: str) -> str: ...


class HttpPaymentProvider:
    def __init__(self, base_url: str, timeout_seconds: float):
        self._client = httpx.Client(base_url=base_url, timeout=timeout_seconds)

    def _call(self, method: str, path: str, **kwargs) -> httpx.Response:
        try:
            resp = self._client.request(method, path, **kwargs)
        except httpx.HTTPError as exc:  # timeouts, refused connections, resets...
            raise PaymentUnknown(f"{type(exc).__name__}: {exc}") from exc
        if resp.status_code >= 500:
            raise PaymentUnknown(f"provider returned {resp.status_code}")
        return resp

    def charge(self, payment_id: str, amount_cents: int) -> str:
        resp = self._call("POST", "/payments", json={"payment_id": payment_id, "amount_cents": amount_cents})
        resp.raise_for_status()
        return resp.json()["status"]

    def status(self, payment_id: str) -> str | None:
        resp = self._call("GET", f"/payments/{payment_id}")
        if resp.status_code == 404:
            return None
        resp.raise_for_status()
        return resp.json()["status"]

    def void(self, payment_id: str) -> str:
        resp = self._call("POST", f"/payments/{payment_id}/void")
        resp.raise_for_status()
        return resp.json()["status"]


class InProcessPaymentProvider:
    """Same contract over a local simulator. Used by service-level tests."""

    def __init__(self, simulator: PaymentSimulator):
        self.simulator = simulator

    def charge(self, payment_id: str, amount_cents: int) -> str:
        result = self.simulator.charge(payment_id, amount_cents)
        if result.timed_out:
            raise PaymentUnknown("simulated timeout")
        return result.status

    def status(self, payment_id: str) -> str | None:
        return self.simulator.status(payment_id)

    def void(self, payment_id: str) -> str:
        return self.simulator.void(payment_id)
