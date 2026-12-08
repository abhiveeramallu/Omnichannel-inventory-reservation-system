"""Customer -> operator flow over HTTP, across two replicas sharing one database.

The customer reserves on one replica and checks out on the other; the operator
then sees the order, its saga log and the stock movement through the read API.
Covers the approve path, the decline path (holds released) and the
payment-unknown path (reconciled by a recovery pass, never shown as paid early).
"""
from __future__ import annotations

import dataclasses
import time

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.services.payments.provider import InProcessPaymentProvider
from tests.conftest import seed


@pytest.fixture()
def apis(engine, settings, simulator):
    seed(engine, [("W1", 0, 0), ("S2", 10, 0)], [("A", 1500), ("B", 700)],
         [("A", "W1", 5, 0), ("A", "S2", 2, 1), ("B", "S2", 3, 0)])
    provider = InProcessPaymentProvider(simulator)
    a1 = create_app(dataclasses.replace(settings, replica_id="api1"), provider)
    a2 = create_app(dataclasses.replace(settings, replica_id="api2"), provider)
    with TestClient(a1) as c1, TestClient(a2) as c2:
        yield c1, c2


def _w(client, path, body, key):
    return client.post(path, json=body, headers={"Idempotency-Key": key})


def _sku(client, sku):
    return next(s for s in client.get("/skus").json() if s["sku_id"] == sku)


def test_customer_buys_and_operator_sees_it(apis):
    c1, c2 = apis
    before = _sku(c2, "A")
    cart = {"customer_id": "e2e-cust", "ship_to": {"x": 9, "y": 0},
            "lines": [{"sku_id": "A", "qty": 2}, {"sku_id": "B", "qty": 1}]}

    r = _w(c1, "/reservations", cart, "e2e-res")
    assert r.status_code == 201 and r.headers["X-Replica-Id"] == "api1"
    res = r.json()
    assert res["status"] == "ACTIVE" and sum(h["qty"] for h in res["holds"]) == 3
    assert res["allocation"]["shipments"] == len({h["location_id"] for h in res["holds"]})
    # A client retry after a timeout reaches the other replica with the same key: same reservation.
    again = _w(c2, "/reservations", cart, "e2e-res")
    assert again.headers.get("Idempotent-Replayed") == "true" and again.content == r.content
    assert _sku(c2, "A")["reserved"] == before["reserved"] + 2

    o = _w(c2, "/checkout", {"reservation_id": res["reservation_id"]}, "e2e-pay")
    assert o.status_code == 201 and o.json()["status"] == "CONFIRMED"
    order = o.json()
    assert order["amount_cents"] == 2 * 1500 + 700
    assert sum(l["qty"] for s in order["shipments"] for l in s["lines"]) == 3

    # Operator view (other replica).
    listed = c1.get("/orders?customer_id=e2e-cust").json()
    assert [x["order_id"] for x in listed] == [order["order_id"]]
    assert listed[0]["payment_status"] == "APPROVED"
    events = [e["to"] for e in c1.get(f"/orders/{order['order_id']}/events").json()]
    assert events == ["PAYMENT_PENDING", "PAID", "ALLOCATED", "CONFIRMED"]
    assert c1.get(f"/reservations/{res['reservation_id']}").json()["status"] == "CONSUMED"
    after = _sku(c1, "A")
    assert after["on_hand"] == before["on_hand"] - 2 and after["reserved"] == before["reserved"]
    st = c1.get("/stats").json()
    assert st["confirmed_revenue_cents"] == order["amount_cents"]


def test_declined_payment_releases_the_hold(apis, simulator):
    c1, c2 = apis
    before = _sku(c1, "B")
    res = _w(c1, "/reservations", {"customer_id": "d", "ship_to": {"x": 0, "y": 0},
                                   "lines": [{"sku_id": "B", "qty": 2}]}, "d-res").json()
    simulator.force("DECLINE")
    o = _w(c2, "/checkout", {"reservation_id": res["reservation_id"]}, "d-pay")
    assert o.status_code == 402
    assert o.json()["status"] == "PAYMENT_DECLINED" and o.json()["shipments"] == []
    assert c1.get(f"/reservations/{res['reservation_id']}").json()["status"] == "RELEASED"
    assert _sku(c1, "B") == before
    # Checking out the same reservation again is not a new attempt: same order back.
    again = _w(c1, "/checkout", {"reservation_id": res["reservation_id"]}, "d-pay-2")
    assert again.json()["order_id"] == o.json()["order_id"]


def test_unknown_payment_is_pending_until_reconciled(apis, simulator, settings):
    c1, c2 = apis
    res = _w(c1, "/reservations", {"customer_id": "u", "ship_to": {"x": 0, "y": 0},
                                   "lines": [{"sku_id": "A", "qty": 1}]}, "u-res").json()
    simulator.force("TIMEOUT_CHARGED")
    o = _w(c1, "/checkout", {"reservation_id": res["reservation_id"]}, "u-pay")
    assert o.status_code == 202
    order = o.json()
    assert order["status"] == "PAYMENT_UNKNOWN" and order["payment_status"] == "UNKNOWN"
    assert order["shipments"] == []  # nothing shipped while the outcome is unknown

    # The recovery worker of the *other* replica reconciles once the lease lapses.
    deadline = time.time() + 10
    while time.time() < deadline:
        c2.app.state.container.checkout.recover_once()
        if c2.get(f"/orders/{order['order_id']}").json()["status"] == "CONFIRMED":
            break
        time.sleep(0.2)
    final = c2.get(f"/orders/{order['order_id']}").json()
    assert final["status"] == "CONFIRMED" and final["payment_status"] == "APPROVED"
    actors = {e["actor"] for e in c2.get(f"/orders/{order['order_id']}/events").json()}
    assert any("api2" in a for a in actors)
