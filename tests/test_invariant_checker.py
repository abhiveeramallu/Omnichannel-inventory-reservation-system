"""The invariant checker must actually catch broken states (a checker that
always says OK proves nothing)."""
from __future__ import annotations

from sqlalchemy import text

from harness.invariant_checker import check
from tests.conftest import seed
from tests.helpers import checkout, reserve

BASELINE = {"A|W1": {"on_hand": 10, "safety_stock": 2}, "A|S1": {"on_hand": 3, "safety_stock": 0}}


def _world(engine):
    seed(engine, [("W1", 0, 0), ("S1", 1, 0)], [("A", 1000)], [("A", "W1", 10, 2), ("A", "S1", 3, 0)])


def test_clean_run_passes(engine, c1, simulator):
    _world(engine)
    for _ in range(3):
        _, r = reserve(c1, [("A", 2)])
        checkout(c1, r["reservation_id"])
    reserve(c1, [("A", 1)])  # a live hold
    violations, summary = check(engine, BASELINE, simulator.ledger())
    assert violations == [] and summary["sold_units"] == 6 and summary["reserved_units"] == 1
    assert check(engine, BASELINE, simulator.ledger(), expect_quiescent=True)[0]  # live hold flagged


def test_detects_oversell_leak_and_money_mismatch(engine, c1, simulator):
    _world(engine)
    _, r = reserve(c1, [("A", 2)])
    checkout(c1, r["reservation_id"])
    with engine.begin() as conn:
        conn.execute(text("UPDATE inventory SET on_hand = on_hand - 1 WHERE location_id='S1'"))  # unit vanished
        conn.execute(text("UPDATE inventory SET reserved = 1 WHERE location_id='S1'"))  # hold with no reservation
        conn.execute(text("UPDATE allocations SET qty = qty + 7 "
                          "WHERE location_id='W1'"))  # ledger says 9 sold from W1: into safety stock
    violations, _ = check(engine, BASELINE, {"x": {"status": "APPROVED", "amount_cents": 1}})
    kinds = {v.split()[0] for v in violations}
    assert {"I1", "I2", "I3", "I6"} <= kinds, violations
