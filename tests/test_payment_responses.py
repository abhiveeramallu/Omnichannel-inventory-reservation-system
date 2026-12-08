"""Audit regression: a provider answer we cannot interpret is UNKNOWN, never a decline.

Before the fix:
* any 4xx (400/409/429...) or a non-JSON 2xx body raised a raw httpx/JSON
  error out of the saga: the client got an unstored HTTP 500 and the order sat
  in PAYMENT_PENDING until its lease expired;
* any status string other than APPROVED (e.g. a provider's PENDING) was taken
  as a decline: holds were released and the reservation closed while the card
  could still be charged.
"""
from __future__ import annotations

import dataclasses
import time

import httpx
import pytest

from sqlalchemy import text

from app.container import Container
from app.services.payments.provider import HttpPaymentProvider, PaymentUnknown
from harness.data_generator import TABLES
from tests.conftest import inventory, scalar, seed
from tests.helpers import checkout, reserve


def _provider(handler) -> HttpPaymentProvider:
    p = HttpPaymentProvider("http://pay.test", 1.0)
    p._client = httpx.Client(base_url="http://pay.test", transport=httpx.MockTransport(handler))
    return p


def _reply(code: int, body) -> callable:
    def handler(request: httpx.Request) -> httpx.Response:
        if isinstance(body, (dict, list)):
            return httpx.Response(code, json=body)
        return httpx.Response(code, text=body)
    return handler


# ------------------------------------------------------------------ HTTP client contract

@pytest.mark.parametrize("code, body", [
    (400, {"detail": "bad request"}),
    (409, {"detail": "conflict"}),
    (429, {"detail": "slow down"}),
    (200, "<html>proxy error page</html>"),
    (200, {"status": "PENDING"}),
    (200, {"no_status": True}),
])
def test_charge_uninterpretable_answers_are_unknown(code, body):
    with pytest.raises(PaymentUnknown):
        _provider(_reply(code, body)).charge("p1", 100)


@pytest.mark.parametrize("code, body", [
    (401, {"detail": "unauthorised"}),
    (200, {"status": "PROCESSING"}),
    (200, "not json"),
])
def test_status_uninterpretable_answers_are_unknown(code, body):
    with pytest.raises(PaymentUnknown):
        _provider(_reply(code, body)).status("p1")


def test_void_uninterpretable_answer_is_unknown():
    with pytest.raises(PaymentUnknown):
        _provider(_reply(400, {"detail": "nope"})).void("p1")


def test_known_answers_still_pass_through():
    assert _provider(_reply(200, {"status": "APPROVED"})).charge("p1", 100) == "APPROVED"
    assert _provider(_reply(200, {"status": "DECLINED"})).charge("p1", 100) == "DECLINED"
    assert _provider(_reply(404, {"detail": "unknown payment"})).status("p1") is None
    assert _provider(_reply(200, {"status": "VOIDED"})).void("p1") == "VOIDED"


# ------------------------------------------------------------------ saga behaviour

class _ScriptedProvider:
    """charge/status return whatever the test sets; void never needed here."""

    def __init__(self, charge_result: str, status_result: str | None):
        self.charge_result, self.status_result = charge_result, status_result

    def charge(self, payment_id, amount_cents):
        return self.charge_result

    def status(self, payment_id):
        return self.status_result

    def void(self, payment_id):
        raise AssertionError("void must not be called when the provider has a record")


def _container(settings, provider) -> Container:
    return Container.build(dataclasses.replace(settings, replica_id="rx"), provider)


def test_unrecognised_charge_status_keeps_holds_and_goes_to_reconciliation(engine, settings):
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 5, 0)])
    provider = _ScriptedProvider(charge_result="PENDING", status_result="PENDING")
    c = _container(settings, provider)
    try:
        _, res = reserve(c, [("A", 2)])
        code, order = checkout(c, res["reservation_id"])
        assert code == 202 and order["status"] == "PAYMENT_UNKNOWN"
        assert inventory(engine, "A", "W1")["reserved"] == 2  # NOT released
        assert scalar(engine, "SELECT status FROM reservations") == "CONFIRMED"

        # Reconciler sees PENDING again: still unknown, still held.
        time.sleep(settings.reconcile_delay_seconds + 0.1)
        c.checkout.recover_once()
        assert scalar(engine, "SELECT status FROM orders") == "PAYMENT_UNKNOWN"
        assert inventory(engine, "A", "W1")["reserved"] == 2

        # Provider finally settles: the order completes, nothing was refunded.
        provider.status_result = "APPROVED"
        time.sleep(settings.reconcile_delay_seconds + 0.1)
        c.checkout.recover_once()
        assert scalar(engine, "SELECT status FROM orders") == "CONFIRMED"
        assert inventory(engine, "A", "W1") == {"on_hand": 3, "reserved": 0, "safety_stock": 0}
    finally:
        c.engine.dispose()


def test_provider_4xx_on_charge_is_unknown_not_a_500(engine, settings):
    """Over real HTTP client code: a 429 from the provider used to escape as an
    httpx.HTTPStatusError (HTTP 500 to the shopper)."""
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 5, 0)])
    c = _container(settings, _provider(_reply(429, {"detail": "slow down"})))
    try:
        _, res = reserve(c, [("A", 1)])
        code, order = checkout(c, res["reservation_id"])
        assert code == 202 and order["status"] == "PAYMENT_UNKNOWN"
        assert inventory(engine, "A", "W1")["reserved"] == 1
        stored = scalar(engine, "SELECT response_body FROM idempotency_keys WHERE scope='POST /checkout'")
        assert stored["status"] == "PAYMENT_UNKNOWN"  # a real, replayable answer was recorded
    finally:
        c.engine.dispose()


def test_declined_and_voided_still_release_holds(engine, settings):
    """The fix must not turn real declines into unknowns."""
    for answer in ("DECLINED", "VOIDED"):
        with engine.begin() as conn:
            conn.execute(text(f"TRUNCATE {', '.join(TABLES)} RESTART IDENTITY CASCADE"))
        seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 5, 0)])
        c = _container(settings, _ScriptedProvider(charge_result=answer, status_result=answer))
        try:
            _, res = reserve(c, [("A", 2)])
            code, order = checkout(c, res["reservation_id"])
            assert code == 402 and order["status"] == "PAYMENT_DECLINED", answer
            assert inventory(engine, "A", "W1")["reserved"] == 0
        finally:
            c.engine.dispose()
