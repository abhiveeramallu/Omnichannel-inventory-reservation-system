"""Phase 5: idempotency keys on writes."""
from __future__ import annotations

import dataclasses
import threading
import time

import json

from app.container import Container
from app.services.payments.provider import InProcessPaymentProvider
from tests.conftest import inventory, scalar, seed
from tests.helpers import checkout, race, reserve


def _canon(results) -> set[str]:
    return {json.dumps(r, sort_keys=True) for r in results}


def _world(engine):
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 50, 0)])


def test_duplicate_checkout_same_key_returns_original(engine, c1, simulator):
    _world(engine)
    _, res = reserve(c1, [("A", 2)])
    first = checkout(c1, res["reservation_id"], key="k-77")
    second = checkout(c1, res["reservation_id"], key="k-77")
    assert first == second and first[0] == 201
    assert scalar(engine, "SELECT count(*) FROM orders") == 1
    assert len(simulator.ledger()) == 1  # charged once


def test_duplicate_checkout_different_keys_one_order(engine, replicas):
    """A client that loses its key and retries with a new one still gets one order."""
    _world(engine)
    _, res = reserve(replicas[0], [("A", 2)])
    a = checkout(replicas[0], res["reservation_id"], key="k-1")
    b = checkout(replicas[1], res["reservation_id"], key="k-2")
    assert a[1]["order_id"] == b[1]["order_id"]
    assert scalar(engine, "SELECT count(*) FROM orders") == 1
    assert inventory(engine, "A", "W1")["on_hand"] == 48


def test_concurrent_checkouts_same_key_one_logical_operation(engine, replicas, simulator):
    _world(engine)
    _, res = reserve(replicas[0], [("A", 1)])
    results = race(20, lambda i: checkout(replicas[i % 2], res["reservation_id"], key="same-key"))
    assert len(_canon(results)) == 1, results  # every caller sees the identical response
    assert results[0][0] == 201
    assert scalar(engine, "SELECT count(*) FROM orders") == 1
    assert len(simulator.ledger()) == 1


def test_concurrent_checkouts_different_keys_same_reservation(engine, replicas, simulator):
    _world(engine)
    _, res = reserve(replicas[0], [("A", 1)])
    results = race(20, lambda i: checkout(replicas[i % 2], res["reservation_id"], key=f"key-{i}"))
    assert {r[1]["order_id"] for r in results if r[0] in (201, 202)} == {results[0][1]["order_id"]}
    assert scalar(engine, "SELECT count(*) FROM orders") == 1
    assert len(simulator.ledger()) == 1
    assert inventory(engine, "A", "W1") == {"on_hand": 49, "reserved": 0, "safety_stock": 0}


def test_concurrent_reservations_same_key_create_one_reservation(engine, replicas):
    _world(engine)
    results = race(20, lambda i: reserve(replicas[i % 2], [("A", 3)], key="cart-1"))
    assert len(_canon(results)) == 1
    assert scalar(engine, "SELECT count(*) FROM reservations") == 1
    assert inventory(engine, "A", "W1")["reserved"] == 3


def test_same_key_different_request_rejected(engine, c1):
    _world(engine)
    assert reserve(c1, [("A", 1)], key="k")[0] == 201
    code, body = reserve(c1, [("A", 2)], key="k")
    assert code == 422 and body["error"] == "IDEMPOTENCY_KEY_REUSED"


def test_business_errors_are_replayed_too(engine, c1):
    _world(engine)
    code1, body1 = reserve(c1, [("A", 999)], key="big")
    assert code1 == 409
    with engine.begin() as conn:
        from sqlalchemy import text
        conn.execute(text("UPDATE inventory SET on_hand = 5000"))
    assert reserve(c1, [("A", 999)], key="big") == (code1, body1)  # same answer, not a new attempt


class _SlowProvider(InProcessPaymentProvider):
    def charge(self, payment_id, amount_cents):
        time.sleep(1.0)
        return super().charge(payment_id, amount_cents)


def test_retry_while_original_running_waits_for_its_result(engine, settings, simulator):
    _world(engine)
    c = Container.build(settings, _SlowProvider(simulator))
    try:
        _, res = reserve(c, [("A", 1)])
        out = {}
        t = threading.Thread(target=lambda: out.setdefault("first", checkout(c, res["reservation_id"], key="k")))
        t.start()
        time.sleep(0.2)  # first call is now inside the 1s payment call
        started = time.monotonic()
        retry = checkout(c, res["reservation_id"], key="k")
        waited = time.monotonic() - started
        t.join()
        assert retry == out["first"] and retry[0] == 201
        assert waited > 0.5  # it waited for the original instead of running again
        assert len(simulator.ledger()) == 1
    finally:
        c.engine.dispose()


def test_stale_owner_is_fenced_off_after_takeover(engine, settings):
    """Owner A stalls past its lease; B takes the key over and completes.
    A's late completion must fail and roll back its reservation: one reservation total."""
    _world(engine)
    c = Container.build(dataclasses.replace(settings, idempotency_lease_seconds=0.6), None)
    try:
        calls = {"n": 0}

        def op(session):
            calls["n"] += 1
            first = calls["n"] == 1
            body = c.reservations.reserve(session, "cust", (0, 0), [("A", 2)])
            if first:
                time.sleep(1.0)  # stall past the 0.6s lease while holding the row lock
            return 201, body

        payload = {"cart": 1}
        out = {}
        t = threading.Thread(target=lambda: out.setdefault(
            "a", c.idempotency.run("k", "POST /reservations", payload, op, atomic=True)))
        t.start()
        time.sleep(0.8)  # lease expired, A still running
        b = c.idempotency.run("k", "POST /reservations", payload, op, atomic=True)
        t.join()
        a = out["a"]
        assert calls["n"] == 2  # B really did re-execute
        assert (a.status_code, a.body) == (b.status_code, b.body)
        assert scalar(engine, "SELECT count(*) FROM reservations") == 1
        assert inventory(engine, "A", "W1")["reserved"] == 2
    finally:
        c.engine.dispose()
