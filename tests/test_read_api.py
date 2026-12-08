"""Read-only operator endpoints used by the UI: /skus, /stats, /reservations, /orders,
and the X-Replica-Id response header."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.services.payments.provider import InProcessPaymentProvider
from tests.conftest import seed


@pytest.fixture()
def client(engine, settings, simulator):
    seed(engine, [("W1", 0, 0), ("S7", 5, 0)], [("A", 1000), ("B", 2500)],
         [("A", "W1", 10, 0), ("A", "S7", 3, 2), ("B", "W1", 4, 0)])
    with TestClient(create_app(settings, InProcessPaymentProvider(simulator))) as c:
        yield c


def _post(client, path, body, key):
    return client.post(path, json=body, headers={"Idempotency-Key": key})


def test_skus_report_stock_totals(client):
    skus = {s["sku_id"]: s for s in client.get("/skus").json()}
    assert skus["A"] == {"sku_id": "A", "name": "A", "price_cents": 1000, "on_hand": 13, "reserved": 0,
                         "available_online": 11, "nodes_with_stock": 2}
    assert skus["B"]["available_online"] == 4 and skus["B"]["nodes_with_stock"] == 1


def test_activity_lists_and_stats_follow_the_saga(client, simulator):
    cart = {"customer_id": "c1", "ship_to": {"x": 0, "y": 0}, "lines": [{"sku_id": "A", "qty": 2}]}
    paid = _post(client, "/reservations", cart, "k1").json()
    declined = _post(client, "/reservations", {**cart, "customer_id": "c2"}, "k2").json()
    assert _post(client, "/checkout", {"reservation_id": paid["reservation_id"]}, "k3").status_code == 201
    simulator.force("DECLINE")
    assert _post(client, "/checkout", {"reservation_id": declined["reservation_id"]}, "k4").status_code == 402

    reservations = client.get("/reservations").json()
    assert {r["reservation_id"] for r in reservations} == {paid["reservation_id"], declined["reservation_id"]}
    assert all(r["units"] == 2 and r["shipments"] == 1 for r in reservations)

    orders = client.get("/orders?limit=10").json()
    assert sorted(o["status"] for o in orders) == ["CONFIRMED", "PAYMENT_DECLINED"]

    st = client.get("/stats").json()
    assert st["orders_by_status"] == {"CONFIRMED": 1, "PAYMENT_DECLINED": 1}
    assert st["reservations_by_status"] == {"CONSUMED": 1, "RELEASED": 1}
    assert st["inventory"] == {"on_hand": 15, "reserved": 0, "safety_stock": 2, "available_online": 13}
    assert st["confirmed_revenue_cents"] == 2000


def test_list_limits_are_validated(client):
    assert client.get("/orders?limit=0").status_code == 422
    assert client.get("/reservations?limit=500").status_code == 422


def test_every_response_names_the_replica(client):
    assert client.get("/health").headers["X-Replica-Id"] == "r1"
    assert client.get("/inventory/nope").headers["X-Replica-Id"] == "r1"  # errors too
