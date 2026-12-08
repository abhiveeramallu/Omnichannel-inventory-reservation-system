"""Phase 4: checkout saga with the three payment outcomes, and reconciliation."""
from __future__ import annotations

import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

import pytest

from app.services.payments.provider import PaymentUnknown
from tests.conftest import inventory, scalar, seed
from tests.helpers import checkout, reserve


def _world(engine):
    seed(engine, [("W1", 0, 0), ("W2", 50, 0)], [("A", 1500), ("B", 2500)],
         [("A", "W1", 10, 0), ("B", "W1", 4, 0), ("A", "W2", 5, 1)])


def _events(engine, order_id) -> list[str]:
    from sqlalchemy import text
    with engine.connect() as conn:
        return [r[0] for r in conn.execute(
            text("SELECT to_status FROM order_events WHERE order_id=:o ORDER BY id"), {"o": order_id})]


def _reconcile_due(c, wait=0.3):
    time.sleep(wait)  # let the reconcile delay / lease pass
    return c.checkout.recover_once()


def test_happy_path_confirms_and_allocates(engine, c1, simulator):
    _world(engine)
    _, res = reserve(c1, [("A", 2), ("B", 1)])
    code, order = checkout(c1, res["reservation_id"])
    assert code == 201 and order["status"] == "CONFIRMED" and order["payment_status"] == "APPROVED"
    assert order["amount_cents"] == 2 * 1500 + 2500
    assert order["shipments"] == [{"location_id": "W1", "distance_km": 0.0,
                                   "lines": [{"sku_id": "A", "qty": 2}, {"sku_id": "B", "qty": 1}]}]
    assert inventory(engine, "A", "W1") == {"on_hand": 8, "reserved": 0, "safety_stock": 0}
    assert _events(engine, order["order_id"]) == ["PAYMENT_PENDING", "PAID", "ALLOCATED", "CONFIRMED"]
    assert simulator.ledger()[order["order_id"]] == {"status": "APPROVED", "amount_cents": 5500}


def test_decline_releases_reservation_and_restores_stock(engine, c1, simulator):
    _world(engine)
    before = inventory(engine, "A", "W1")
    _, res = reserve(c1, [("A", 3)])
    simulator.force("DECLINE")
    code, order = checkout(c1, res["reservation_id"])
    assert code == 402 and order["status"] == "PAYMENT_DECLINED" and order["shipments"] == []
    assert inventory(engine, "A", "W1") == before  # stock back to its prior level
    assert scalar(engine, "SELECT status FROM reservations") == "RELEASED"
    assert scalar(engine, "SELECT count(*) FROM allocations") == 0


def test_timeout_when_card_was_charged_reconciles_to_confirmed(engine, c1, simulator):
    _world(engine)
    _, res = reserve(c1, [("A", 1)])
    simulator.force("TIMEOUT_CHARGED")
    code, order = checkout(c1, res["reservation_id"])
    # Neither success nor failure: stock stays held, nothing allocated.
    assert code == 202 and order["status"] == "PAYMENT_UNKNOWN"
    assert inventory(engine, "A", "W1")["reserved"] == 1
    assert scalar(engine, "SELECT count(*) FROM allocations") == 0

    assert _reconcile_due(c1) == 1
    final = c1.checkout.get_order(order["order_id"])
    assert final["status"] == "CONFIRMED" and final["payment_status"] == "APPROVED"
    assert inventory(engine, "A", "W1") == {"on_hand": 9, "reserved": 0, "safety_stock": 0}
    assert _events(engine, order["order_id"]) == [
        "PAYMENT_PENDING", "PAYMENT_UNKNOWN", "PAID", "ALLOCATED", "CONFIRMED"]


def test_timeout_when_request_was_lost_voids_and_releases(engine, c1, simulator):
    _world(engine)
    _, res = reserve(c1, [("A", 1)])
    simulator.force("TIMEOUT_LOST")
    code, order = checkout(c1, res["reservation_id"])
    assert code == 202 and order["status"] == "PAYMENT_UNKNOWN"

    _reconcile_due(c1)
    final = c1.checkout.get_order(order["order_id"])
    assert final["status"] == "PAYMENT_DECLINED" and final["payment_status"] == "VOIDED"
    assert inventory(engine, "A", "W1")["reserved"] == 0
    # The tombstone means a delayed duplicate of the lost request cannot charge later.
    assert simulator.charge(order["order_id"], 1500).status == "VOIDED"


def test_unreachable_provider_keeps_order_unknown_and_stock_held(engine, c1, simulator):
    _world(engine)
    _, res = reserve(c1, [("A", 1)])
    simulator.force("TIMEOUT_CHARGED")
    _, order = checkout(c1, res["reservation_id"])

    real_status = c1.payments.status
    c1.payments.status = lambda pid: (_ for _ in ()).throw(PaymentUnknown("provider down"))
    try:
        _reconcile_due(c1)
        assert c1.checkout.get_order(order["order_id"])["status"] == "PAYMENT_UNKNOWN"
        assert inventory(engine, "A", "W1")["reserved"] == 1  # never assume failure
    finally:
        c1.payments.status = real_status
    _reconcile_due(c1)
    assert c1.checkout.get_order(order["order_id"])["status"] == "CONFIRMED"


def test_money_matches_orders(engine, c1, simulator):
    """Every approved charge belongs to a confirmed order with the same amount, and vice versa."""
    _world(engine)
    simulator.force("APPROVE", "DECLINE", "TIMEOUT_CHARGED", "TIMEOUT_LOST", "APPROVE")
    for _ in range(5):
        _, res = reserve(c1, [("A", 1)])
        checkout(c1, res["reservation_id"])
    _reconcile_due(c1)
    from sqlalchemy import text
    with engine.connect() as conn:
        confirmed = dict(conn.execute(text("SELECT id::text, amount_cents FROM orders WHERE status='CONFIRMED'")).all())
    approved = {k: v["amount_cents"] for k, v in simulator.ledger().items() if v["status"] == "APPROVED"}
    assert confirmed == approved and len(confirmed) == 3
    assert scalar(engine, "SELECT sum(reserved) FROM inventory") == 0


# ---------------------------------------------------------------- audit: ownership / fencing

@pytest.mark.parametrize("landed", [False, True], ids=["request-still-in-flight", "charged-answer-slow"])
def test_lease_expiry_during_slow_charge_never_double_charges(engine, replicas, simulator, landed):
    """The inline driver's charge call hangs past its 2 s saga lease, so the
    other replica's recovery worker takes the order over while the call is in
    flight. The steps carry no owner check; safety must come from the status
    guards, the payment_attempts CAS and the provider's void tombstone:
    exactly one charge request, one provider record, one outcome."""
    c1, c2 = replicas
    _world(engine)
    _, res = reserve(c1, [("A", 1)])
    provider, real_charge = c1.payments, c1.payments.charge
    gate, calls = threading.Event(), []

    def slow_charge(pid, amount):
        calls.append(pid)
        if landed:  # the bank charged the card; only the answer is late
            out = real_charge(pid, amount)
            gate.wait(10)
            return out
        gate.wait(10)  # the request itself has not reached the bank yet
        return real_charge(pid, amount)

    provider.charge = slow_charge
    try:
        with ThreadPoolExecutor(max_workers=1) as ex:
            inline = ex.submit(checkout, c1, res["reservation_id"])
            time.sleep(2.3)  # lease (2 s) runs out while the call hangs
            assert c2.checkout.recover_once() == 1  # replica 2 takes over and reconciles
            gate.set()
            code, order = inline.result(timeout=15)
    finally:
        del provider.charge

    assert len(calls) == 1  # recovery never sends a second charge
    ledger = simulator.ledger()
    assert list(ledger) == [order["order_id"]]
    events = Counter(_events(engine, order["order_id"]))
    assert all(n == 1 for n in events.values()), events  # every transition happened once
    if landed:
        assert code == 201 and order["status"] == "CONFIRMED"
        assert ledger[order["order_id"]]["status"] == "APPROVED"
        assert inventory(engine, "A", "W1") == {"on_hand": 9, "reserved": 0, "safety_stock": 0}
    else:
        assert code == 402 and order["status"] == "PAYMENT_DECLINED"
        assert ledger[order["order_id"]]["status"] == "VOIDED"  # late request hit the tombstone
        assert inventory(engine, "A", "W1") == {"on_hand": 10, "reserved": 0, "safety_stock": 0}
