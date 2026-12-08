"""Phase 7: two real replica processes; one is SIGKILLed mid-checkout.

These start actual uvicorn processes (plus the mock payment provider) on
ports 18001/18002/19000 against the test database.
"""
from __future__ import annotations

import random
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest
from sqlalchemy import text

from harness.cluster import Cluster
from tests.conftest import TEST_DATABASE_URL, scalar, seed

CART = {"customer_id": "c1", "ship_to": {"x": 0, "y": 0}, "lines": [{"sku_id": "A", "qty": 2}, {"sku_id": "B", "qty": 1}]}


@pytest.fixture(scope="module")
def cluster(tmp_path_factory, migrated_db):
    c = Cluster(TEST_DATABASE_URL, tmp_path_factory.mktemp("cluster-logs")).start()
    yield c
    c.stop()


@pytest.fixture()
def live(cluster, engine):
    cluster.ensure_up()
    cluster.provider(reset=True, approve_rate=1.0, decline_rate=0.0)
    seed(engine, [("W1", 0, 0), ("W2", 30, 0)], [("A", 1000), ("B", 2000)],
         [("A", "W1", 10, 0), ("B", "W1", 5, 0), ("A", "W2", 5, 1)])
    return cluster


def post(base: str, path: str, body: dict, key: str, fault: str | None = None, timeout: float = 15) -> httpx.Response:
    headers = {"Idempotency-Key": key}
    if fault:
        headers["X-Fault-Inject"] = fault
    return httpx.post(f"{base}{path}", json=body, headers=headers, timeout=timeout)


def wait_for(predicate, timeout: float = 20.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.1)
    return False


@pytest.mark.parametrize("point", ["after_reservation_confirmed", "after_payment_approved", "after_paid",
                                   "after_allocated"])
def test_replica_killed_mid_saga_is_finished_by_survivor(live, engine, point):
    r = post(live.replica_url(0), "/reservations", CART, key=str(uuid.uuid4()))
    assert r.status_code == 201
    res_id = r.json()["reservation_id"]
    checkout_key = str(uuid.uuid4())

    with pytest.raises(httpx.HTTPError):  # the replica dies mid-request (kill -9 on itself)
        post(live.replica_url(0), "/checkout", {"reservation_id": res_id}, key=checkout_key, fault=point)
    # The socket closes during process teardown, a moment before the OS can reap it.
    assert wait_for(lambda: not live.alive(0), timeout=5)

    # Replica 2's recovery worker notices the expired lease and finishes the saga.
    assert wait_for(lambda: scalar(engine, "SELECT status FROM orders") == "CONFIRMED"), \
        scalar(engine, "SELECT status FROM orders")
    assert scalar(engine, "SELECT sum(reserved) FROM inventory") == 0
    assert scalar(engine, "SELECT on_hand FROM inventory WHERE sku_id='A' AND location_id='W1'") == 8
    assert scalar(engine, "SELECT count(DISTINCT actor) FROM order_events") == 2  # both replicas took part
    approved = [p for p in live.ledger().values() if p["status"] == "APPROVED"]
    assert len(approved) == 1 and approved[0]["amount_cents"] == 2 * 1000 + 2000  # charged exactly once

    # The client retries with the same key on the surviving replica: same order, no duplicate.
    retry = post(live.replica_url(1), "/checkout", {"reservation_id": res_id}, key=checkout_key)
    assert retry.status_code == 201
    assert retry.json()["order_id"] == str(scalar(engine, "SELECT id FROM orders"))
    assert scalar(engine, "SELECT count(*) FROM orders") == 1


def test_last_unit_race_over_http_on_two_replicas(live, engine):
    """Worked example: 1 unit, two shoppers, same instant, one per replica ->
    exactly one 201 and one 409 OUT_OF_STOCK; sold = 1."""
    for round_no in range(10):
        with engine.begin() as conn:
            conn.execute(text("UPDATE inventory SET on_hand = 1, reserved = 0 WHERE sku_id='B' AND location_id='W1'"))
            conn.execute(text("DELETE FROM allocations"))
        barrier = threading.Barrier(2)

        def shopper(i):
            body = {"customer_id": f"c{i}", "ship_to": {"x": 0, "y": 0}, "lines": [{"sku_id": "B", "qty": 1}]}
            barrier.wait()
            r = post(live.replica_url(i), "/reservations", body, key=str(uuid.uuid4()))
            if r.status_code != 201:
                return r.status_code, r.json().get("error")
            c = post(live.replica_url(i), "/checkout", {"reservation_id": r.json()["reservation_id"]},
                     key=str(uuid.uuid4()))
            return c.status_code, c.json().get("status")

        with ThreadPoolExecutor(2) as pool:
            outcomes = sorted(pool.map(shopper, [0, 1]))
        assert outcomes == [(201, "CONFIRMED"), (409, "OUT_OF_STOCK")], (round_no, outcomes)
        assert scalar(engine, "SELECT coalesce(sum(qty),0) FROM allocations WHERE sku_id='B'") == 1


def test_kill9_during_checkout_burst_leaks_nothing(live, engine):
    """Kill a replica from outside at a random moment of a checkout burst with the
    real payment mix (80/15/5). Afterwards: every saga finishes, money matches
    orders, and once abandoned carts expire no unit is left reserved."""
    live.provider(approve_rate=0.80, decline_rate=0.15)
    with engine.begin() as conn:
        conn.execute(text("UPDATE inventory SET on_hand = 200"))
    initial = {r[0]: r[1] for r in engine.connect().execute(
        text("SELECT sku_id || '|' || location_id, on_hand FROM inventory"))}

    carts = []
    for i in range(60):
        r = post(live.replica_url(i % 2), "/reservations",
                 {"customer_id": f"c{i}", "ship_to": {"x": random.uniform(0, 30), "y": 0},
                  "lines": [{"sku_id": "A", "qty": 1 + i % 2}, {"sku_id": "B", "qty": 1}]},
                 key=str(uuid.uuid4()))
        assert r.status_code == 201
        carts.append(r.json()["reservation_id"])

    def go(res_id):
        try:
            return post(live.replica_url(0), "/checkout", {"reservation_id": res_id}, key=str(uuid.uuid4())).status_code
        except httpx.HTTPError:
            return "connection lost"

    with ThreadPoolExecutor(20) as pool:
        futures = [pool.submit(go, c) for c in carts[:50]]  # last 10 carts are abandoned
        time.sleep(0.25)
        live.kill9(0)
        results = [f.result() for f in futures]
    assert "connection lost" in results  # some requests really were cut off

    unfinished = "SELECT count(*) FROM orders WHERE status NOT IN ('CONFIRMED','PAYMENT_DECLINED')"
    assert wait_for(lambda: scalar(engine, unfinished) == 0, timeout=30)

    # Abandoned / never-checked-out carts: let their holds expire (time-travel the clock).
    with engine.begin() as conn:
        conn.execute(text("UPDATE reservations SET expires_at = now() - interval '1 second' WHERE status='ACTIVE'"))
    assert wait_for(lambda: scalar(engine, "SELECT sum(reserved) FROM inventory") == 0)

    with engine.connect() as conn:
        sold = {r[0]: r[1] for r in conn.execute(text(
            "SELECT sku_id || '|' || location_id, sum(qty) FROM allocations GROUP BY 1"))}
        rows = conn.execute(text("SELECT sku_id || '|' || location_id, on_hand, reserved FROM inventory")).all()
        confirmed = dict(conn.execute(text("SELECT id::text, amount_cents FROM orders WHERE status='CONFIRMED'")).all())
    for key, on_hand, reserved in rows:
        available = on_hand - reserved
        assert sold.get(key, 0) + reserved + available == initial[key]  # sold + reserved + available = initial
    approved = {k: v["amount_cents"] for k, v in live.ledger().items() if v["status"] == "APPROVED"}
    assert approved == confirmed
