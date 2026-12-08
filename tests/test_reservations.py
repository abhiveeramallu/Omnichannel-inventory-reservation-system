"""Phase 2: reservations with zero oversell under concurrency, across two replicas.

These tests try to break the no-oversell guarantee: many threads, two
independent connection pools ("replicas"), all released at the same instant.
"""
from __future__ import annotations

import random

from tests.conftest import inventory, scalar, seed
from tests.helpers import race, reserve


def test_hold_moves_units_from_available_to_reserved(engine, c1):
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 10, 0)])
    code, body = reserve(c1, [("A", 3)])
    assert code == 201 and body["status"] == "ACTIVE"
    assert body["holds"] == [{"sku_id": "A", "location_id": "W1", "qty": 3}]
    assert inventory(engine, "A", "W1") == {"on_hand": 10, "reserved": 3, "safety_stock": 0}


def test_last_unit_race_across_two_replicas(engine, replicas):
    """1 unit left; 40 shoppers on 2 replicas press 'reserve' in the same instant."""
    seed(engine, [("W1", 0, 0)], [("B", 1000)], [("B", "W1", 1, 0)])
    results = race(40, lambda i: reserve(replicas[i % 2], [("B", 1)]))
    codes = sorted(code for code, _ in results)
    assert codes.count(201) == 1
    assert codes.count(409) == 39
    assert all(body["error"] == "OUT_OF_STOCK" for code, body in results if code == 409)
    assert inventory(engine, "B", "W1")["reserved"] == 1


def test_hot_sku_hammer_never_oversells(engine, replicas):
    """60 sellable units over 6 nodes, 150 concurrent carts of 1-3 units."""
    locs = [(f"W{i}", i * 10.0, 0.0) for i in range(1, 7)]
    seed(engine, locs, [("H", 500)], [("H", l, 12, 2) for l, _, _ in locs])  # 10 sellable each
    rng = random.Random(7)
    qtys = [rng.randint(1, 3) for _ in range(150)]
    ships = [(rng.uniform(0, 70), 0.0) for _ in range(150)]
    results = race(150, lambda i: reserve(replicas[i % 2], [("H", qtys[i])], ship_to=ships[i]))

    granted = sum(q for q, (code, _) in zip(qtys, results) if code == 201)
    assert all(code in (201, 409) for code, _ in results), {code for code, _ in results}
    reserved = scalar(engine, "SELECT sum(reserved) FROM inventory WHERE sku_id='H'")
    holds = scalar(engine, "SELECT sum(qty) FROM reservation_lines")
    assert granted == reserved == holds
    assert reserved <= 60
    # A request is refused only when it truly no longer fits.
    assert 60 - reserved < min(q for q, (code, _) in zip(qtys, results) if code == 409)
    # Safety stock untouched at every node.
    assert scalar(engine, "SELECT count(*) FROM inventory WHERE on_hand - reserved < safety_stock") == 0


def test_multi_line_cart_is_all_or_nothing(engine, replicas):
    """If any line can't be held, no line is held (savepoint rollback)."""
    seed(engine, [("W1", 0, 0)], [("A", 1), ("B", 1)], [("A", "W1", 5, 0), ("B", "W1", 1, 0)])
    code, _ = reserve(replicas[0], [("A", 2), ("B", 2)])
    assert code == 409
    assert inventory(engine, "A", "W1")["reserved"] == 0


def test_safety_stock_forces_other_node(engine, c1):
    """Worked example: S7 has 3 of A with safety 2 -> only 1 sellable. A 2-unit
    request must ship from W2 even though S7 is nearer."""
    seed(engine, [("S7", 5, 0), ("W2", 40, 0)], [("A", 1000)], [("A", "S7", 3, 2), ("A", "W2", 5, 0)])
    code, body = reserve(c1, [("A", 2)])
    assert code == 201
    assert body["holds"] == [{"sku_id": "A", "location_id": "W2", "qty": 2}]
    code, body = reserve(c1, [("A", 1)])
    assert body["holds"] == [{"sku_id": "A", "location_id": "S7", "qty": 1}]
    code, body = reserve(c1, [("A", 4)])  # W2 has 3 left, S7 none sellable
    assert code == 409
    assert inventory(engine, "A", "S7") == {"on_hand": 3, "reserved": 1, "safety_stock": 2}


def test_safety_stock_never_consumed_under_concurrency(engine, replicas):
    seed(engine, [("S1", 1, 0), ("S2", 2, 0)], [("A", 1)], [("A", "S1", 4, 3), ("A", "S2", 2, 2)])
    results = race(30, lambda i: reserve(replicas[i % 2], [("A", 1)]))
    assert sum(1 for code, _ in results if code == 201) == 1  # only S1 has 1 sellable unit
    assert inventory(engine, "A", "S2")["reserved"] == 0


def test_unknown_sku_rejected(engine, c1):
    seed(engine, [("W1", 0, 0)], [("A", 1)], [("A", "W1", 5, 0)])
    code, body = reserve(c1, [("ZZZ", 1)])
    assert code == 400 and body["details"]["skus"] == ["ZZZ"]


def test_no_avoidable_round_trips_while_stock_rows_are_locked(engine, c1):
    """Audit regression. From the first conditional UPDATE until commit, other
    shoppers of the same SKU queue on those row locks, so that window must only
    contain the stock UPDATEs and the writes that record the reservation. It
    used to include a `SELECT now()` round trip (and the baseline greedy run)."""
    from sqlalchemy import event

    seed(engine, [("W1", 0, 0), ("W2", 5, 0)], [("A", 1), ("B", 1)],
         [("A", "W1", 5, 0), ("B", "W2", 5, 0)])
    statements: list[str] = []

    def record(conn, cursor, statement, *args):
        statements.append(" ".join(statement.split()).upper())

    event.listen(c1.engine, "before_cursor_execute", record)
    try:
        assert reserve(c1, [("A", 1), ("B", 1)])[0] == 201
    finally:
        event.remove(c1.engine, "before_cursor_execute", record)

    first_lock = next(i for i, s in enumerate(statements) if s.startswith("UPDATE INVENTORY"))
    while_locked = statements[first_lock:]
    allowed = ("UPDATE INVENTORY", "INSERT INTO RESERVATIONS", "INSERT INTO RESERVATION_LINES",
               "UPDATE IDEMPOTENCY_KEYS", "RELEASE SAVEPOINT")
    assert all(s.startswith(allowed) for s in while_locked), [s[:40] for s in while_locked]
