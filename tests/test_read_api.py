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
    assert st["payments_by_status"] == {"APPROVED": 1, "DECLINED": 1}


def test_lists_filter_by_customer_and_status(client, simulator):
    cart = {"ship_to": {"x": 0, "y": 0}, "lines": [{"sku_id": "A", "qty": 1}]}
    r1 = _post(client, "/reservations", {**cart, "customer_id": "alice"}, "f1").json()
    _post(client, "/reservations", {**cart, "customer_id": "bob"}, "f2")
    _post(client, "/checkout", {"reservation_id": r1["reservation_id"]}, "f3")

    alice = client.get("/reservations?customer_id=alice").json()
    assert [r["reservation_id"] for r in alice] == [r1["reservation_id"]]
    assert [r["customer_id"] for r in client.get("/reservations?status=ACTIVE").json()] == ["bob"]
    assert client.get("/reservations?customer_id=nobody").json() == []

    orders = client.get("/orders?customer_id=alice&status=CONFIRMED").json()
    assert len(orders) == 1 and orders[0]["reservation_id"] == r1["reservation_id"]
    assert client.get("/orders?customer_id=bob").json() == []


def test_list_limits_are_validated(client):
    assert client.get("/orders?limit=0").status_code == 422
    assert client.get("/reservations?limit=500").status_code == 422


def test_validation_errors_use_the_domain_error_envelope(client):
    r = _post(client, "/reservations", {"customer_id": "", "ship_to": {"x": -1, "y": 0}, "lines": []}, "v1")
    assert r.status_code == 422
    body = r.json()
    assert body["error"] == "VALIDATION_ERROR" and body["message"]
    locs = {tuple(e["loc"]) for e in body["details"]["errors"]}
    assert ("body", "customer_id") in locs and ("body", "ship_to", "x") in locs and ("body", "lines") in locs

    q = client.get("/orders?limit=0").json()
    assert q["error"] == "VALIDATION_ERROR" and q["details"]["errors"][0]["loc"] == ["query", "limit"]
    bad_id = client.get("/orders/not-a-uuid").json()
    assert bad_id["error"] == "VALIDATION_ERROR"


def test_read_responses_match_their_schemas_and_are_documented(client):
    cart = {"customer_id": "c1", "ship_to": {"x": 1, "y": 0}, "lines": [{"sku_id": "B", "qty": 1}]}
    created = _post(client, "/reservations", cart, "s1")
    assert created.status_code == 201
    fetched = client.get(f"/reservations/{created.json()['reservation_id']}").json()
    assert fetched == created.json()  # response_model does not alter the stored shape
    order = _post(client, "/checkout", {"reservation_id": fetched["reservation_id"]}, "s2").json()
    events = client.get(f"/orders/{order['order_id']}/events").json()
    assert [e["to"] for e in events][-1] == "CONFIRMED" and "from" in events[0]

    spec = client.get("/openapi.json").json()
    post = spec["paths"]["/reservations"]["post"]
    assert {"201", "409", "422", "503"} <= set(post["responses"])
    header = next(p for p in post["parameters"] if p["name"] == "idempotency-key")
    assert "Idempotent-Replayed" in header["description"]
    assert {"201", "202", "402"} <= set(spec["paths"]["/checkout"]["post"]["responses"])
    assert "x-fault-inject" not in {p["name"] for p in spec["paths"]["/checkout"]["post"]["parameters"]}


def test_every_response_names_the_replica(client):
    assert client.get("/health").headers["X-Replica-Id"] == "r1"
    assert client.get("/inventory/nope").headers["X-Replica-Id"] == "r1"  # errors too
