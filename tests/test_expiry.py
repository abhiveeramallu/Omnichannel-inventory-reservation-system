"""Phase 3: reservation expiry releases stock with no API call."""
from __future__ import annotations

import dataclasses
import time
from datetime import datetime

from sqlalchemy import text

from app.container import Container
from app.services.reservation_service import ReservationService
from app.workers import BackgroundWorkers
from tests.conftest import inventory, scalar, seed
from tests.helpers import checkout, race, reserve


def _age(engine, seconds: float) -> None:
    """Move every ACTIVE reservation's expiry into the past (simulates time passing)."""
    with engine.begin() as conn:
        conn.execute(text("UPDATE reservations SET expires_at = now() - make_interval(secs => :s) "
                          "WHERE status = 'ACTIVE'"), {"s": seconds})


def _wait_until(predicate, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


def test_reservation_expires_after_five_minutes_without_api_call(engine, c1):
    """Worked example: 10 available, reserve 3 -> 7/3. After 5 minutes -> 10/0,
    released by the background worker, not by any request."""
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 10, 0)])
    code, body = reserve(c1, [("A", 3)])
    assert code == 201
    created = scalar(engine, "SELECT created_at FROM reservations")
    expires = datetime.fromisoformat(body["expires_at"])
    assert abs((expires - created).total_seconds() - 300) < 1  # five-minute hold
    assert inventory(engine, "A", "W1")["reserved"] == 3

    workers = BackgroundWorkers(c1)
    workers.start()
    try:
        time.sleep(0.5)
        assert inventory(engine, "A", "W1")["reserved"] == 3  # not expired yet: still held
        _age(engine, 1)  # five minutes have now passed
        assert _wait_until(lambda: inventory(engine, "A", "W1")["reserved"] == 0)
    finally:
        workers.stop()
    assert scalar(engine, "SELECT status FROM reservations") == "EXPIRED"


def test_real_clock_expiry_with_short_ttl(engine, settings, simulator):
    """Same, end to end on the real clock (TTL shortened to 1s)."""
    from app.services.payments.provider import InProcessPaymentProvider
    c = Container.build(dataclasses.replace(settings, reservation_ttl_seconds=1, worker_interval_seconds=0.2),
                        InProcessPaymentProvider(simulator))
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 10, 0)])
    workers = BackgroundWorkers(c)
    workers.start()
    try:
        assert reserve(c, [("A", 3)])[0] == 201
        assert _wait_until(lambda: inventory(engine, "A", "W1")["reserved"] == 0, timeout=5)
    finally:
        workers.stop()
        c.engine.dispose()


def test_two_replica_sweepers_release_each_hold_exactly_once(engine, replicas):
    locs = [(f"W{i}", i, 0) for i in range(1, 6)]
    seed(engine, locs, [("A", 1), ("B", 1)], [(s, l, 50, 0) for s in "AB" for l, _, _ in locs])
    for i in range(60):
        assert reserve(replicas[i % 2], [("A", 1 + i % 3), ("B", 1)], ship_to=(i % 6, 0))[0] == 201
    _age(engine, 1)
    # Both replicas sweep at once, repeatedly. A double release would underflow
    # `reserved` (raises) or break the CHECK constraint.
    race(8, lambda i: ReservationService.expire_due(replicas[i % 2].session_factory, limit=7))
    while ReservationService.expire_due(replicas[0].session_factory):
        pass
    assert scalar(engine, "SELECT sum(reserved) FROM inventory") == 0
    assert scalar(engine, "SELECT count(*) FROM reservations WHERE status <> 'EXPIRED'") == 0


def test_checkout_after_expiry_is_rejected_and_releases_stock(engine, c1):
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 10, 0)])
    _, body = reserve(c1, [("A", 3)])
    _age(engine, 1)  # expired, but sweeper hasn't run
    code, err = checkout(c1, body["reservation_id"])
    assert code == 409 and err["error"] == "RESERVATION_EXPIRED"
    assert inventory(engine, "A", "W1")["reserved"] == 0
    assert scalar(engine, "SELECT count(*) FROM orders") == 0


def test_confirmed_reservation_is_not_expired_by_sweeper(engine, c1, simulator):
    """Once checkout confirms the reservation, the holds belong to the saga:
    an unknown payment must not lose its stock to the sweeper."""
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 10, 0)])
    _, body = reserve(c1, [("A", 3)])
    simulator.force("TIMEOUT_LOST")
    code, order = checkout(c1, body["reservation_id"])
    assert code == 202 and order["status"] == "PAYMENT_UNKNOWN"
    with engine.begin() as conn:
        conn.execute(text("UPDATE reservations SET expires_at = now() - interval '1 hour'"))
    assert ReservationService.expire_due(c1.session_factory) == 0
    assert inventory(engine, "A", "W1")["reserved"] == 3


# ---------------------------------------------------------------- audit regressions

def test_checkout_after_sweeper_expiry_reports_expired_not_inactive(engine, c1):
    """Same situation as above, except the sweeper got there first. The client
    must see the same error code either way (it used to get
    RESERVATION_NOT_ACTIVE here, RESERVATION_EXPIRED above)."""
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 10, 0)])
    _, body = reserve(c1, [("A", 3)])
    _age(engine, 1)
    assert ReservationService.expire_due(c1.session_factory) == 1
    code, err = checkout(c1, body["reservation_id"])
    assert code == 409 and err["error"] == "RESERVATION_EXPIRED"
    assert inventory(engine, "A", "W1")["reserved"] == 0
    assert scalar(engine, "SELECT count(*) FROM orders") == 0


def test_checkout_vs_sweeper_race_releases_or_sells_each_hold_exactly_once(engine, replicas):
    """20 carts, half of them past expiry. 20 checkouts and 20 sweeper ticks on
    two replicas start at the same instant. Every expired cart must be
    rejected and released once; every live cart must be sold once."""
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 100, 0)])
    ids = [reserve(replicas[i % 2], [("A", 2)])[1]["reservation_id"] for i in range(20)]
    expired = set(ids[1::2])
    with engine.begin() as conn:
        conn.execute(text("UPDATE reservations SET expires_at = now() - interval '1 second' "
                          "WHERE id = ANY(CAST(:ids AS uuid[]))"), {"ids": list(expired)})

    def go(i):
        c = replicas[i % 2]
        if i < 20:
            return ids[i], checkout(c, ids[i])
        return None, ReservationService.expire_due(c.session_factory, limit=1)

    results = [r for r in race(40, go) if r[0] is not None]
    for rid, (code, body) in results:
        if rid in expired:
            assert code == 409 and body["error"] == "RESERVATION_EXPIRED", body
        else:
            assert code == 201 and body["status"] == "CONFIRMED", body
    assert inventory(engine, "A", "W1") == {"on_hand": 100 - 2 * 10, "reserved": 0, "safety_stock": 0}
    assert scalar(engine, "SELECT count(*) FROM reservations WHERE status = 'EXPIRED'") == 10
    assert scalar(engine, "SELECT count(*) FROM reservations WHERE status = 'CONSUMED'") == 10
    assert scalar(engine, "SELECT count(*) FROM orders") == 10
