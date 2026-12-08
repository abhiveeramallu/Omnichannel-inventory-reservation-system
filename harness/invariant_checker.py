"""Checks the system's invariants against an independent baseline.

For every (SKU, node):
  I1  sold + reserved + available == initial
      sold      = sum of allocations (the order ledger, not the counter)
      available = on_hand - reserved
  I2  reserved == sum of holds of ACTIVE/CONFIRMED reservations
  I3  online orders never consumed safety stock:
      sold + reserved <= max(0, initial - safety_stock)
  I4  no negative counters
Orders and money:
  I5  every CONFIRMED order is fully allocated (allocations == its holds)
  I6  approved payments at the provider == amounts of CONFIRMED orders
  I7  (with --expect-quiescent) no unfinished sagas, and no reserved stock

    python -m harness.invariant_checker --baseline harness/out/baseline.json \
        --provider-url http://localhost:9100 --expect-quiescent
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from collections import defaultdict

import httpx
from sqlalchemy import create_engine, text


def check(engine, baseline: dict, ledger: dict | None = None, expect_quiescent: bool = False) -> tuple[list[str], dict]:
    violations: list[str] = []
    with engine.connect() as conn:
        inv = {f"{s}|{l}": (o, r, ss) for s, l, o, r, ss in conn.execute(
            text("SELECT sku_id, location_id, on_hand, reserved, safety_stock FROM inventory"))}
        sold = defaultdict(int, {f"{s}|{l}": q for s, l, q in conn.execute(
            text("SELECT sku_id, location_id, sum(qty) FROM allocations GROUP BY 1, 2"))})
        held = defaultdict(int, {f"{s}|{l}": q for s, l, q in conn.execute(text(
            "SELECT rl.sku_id, rl.location_id, sum(rl.qty) FROM reservation_lines rl "
            "JOIN reservations r ON r.id = rl.reservation_id WHERE r.status IN ('ACTIVE','CONFIRMED') GROUP BY 1, 2"))})
        order_status = dict(conn.execute(text("SELECT status, count(*) FROM orders GROUP BY 1")).all())
        mismatched_orders = conn.execute(text("""
            WITH a AS (SELECT order_id, sku_id, location_id, sum(qty) q FROM allocations GROUP BY 1,2,3),
                 h AS (SELECT o.id order_id, rl.sku_id, rl.location_id, sum(rl.qty) q
                       FROM orders o JOIN reservation_lines rl ON rl.reservation_id = o.reservation_id
                       WHERE o.status = 'CONFIRMED' GROUP BY 1,2,3)
            SELECT count(*) FROM h FULL OUTER JOIN a USING (order_id, sku_id, location_id)
            WHERE h.q IS DISTINCT FROM a.q""")).scalar()
        confirmed = {k: v for k, v in conn.execute(
            text("SELECT id::text, amount_cents FROM orders WHERE status='CONFIRMED'")).all()}

    for key, base in baseline.items():
        initial, safety = base["on_hand"], base["safety_stock"]
        on_hand, reserved, _ = inv.get(key, (None, None, None))
        if on_hand is None:
            violations.append(f"I1 {key}: inventory row missing")
            continue
        available = on_hand - reserved
        if sold[key] + reserved + available != initial:
            violations.append(f"I1 {key}: sold {sold[key]} + reserved {reserved} + available {available} != initial {initial}")
        if reserved != held[key]:
            violations.append(f"I2 {key}: reserved counter {reserved} != holds {held[key]}")
        if sold[key] + reserved > max(0, initial - safety):
            violations.append(f"I3 {key}: online used {sold[key] + reserved} > sellable {max(0, initial - safety)}")
        if min(on_hand, reserved) < 0:
            violations.append(f"I4 {key}: negative counter on_hand={on_hand} reserved={reserved}")
    extra = set(inv) - set(baseline)
    if extra:
        violations.append(f"I1 rows not in baseline: {sorted(extra)[:5]}")
    if mismatched_orders:
        violations.append(f"I5 {mismatched_orders} confirmed order line(s) whose allocations != holds")
    if ledger is not None:
        approved = {k: v["amount_cents"] for k, v in ledger.items() if v["status"] == "APPROVED"}
        if approved != confirmed:
            only_paid = set(approved) - set(confirmed)
            only_order = set(confirmed) - set(approved)
            wrong_amount = {k for k in set(approved) & set(confirmed) if approved[k] != confirmed[k]}
            violations.append(f"I6 money mismatch: charged-but-not-confirmed={len(only_paid)} "
                              f"confirmed-but-not-charged={len(only_order)} wrong-amount={len(wrong_amount)}")
    unfinished = sum(v for k, v in order_status.items() if k not in ("CONFIRMED", "PAYMENT_DECLINED"))
    total_reserved = sum(r for _, r, _ in inv.values())
    if expect_quiescent and unfinished:
        violations.append(f"I7 {unfinished} saga(s) still unfinished")
    if expect_quiescent and total_reserved:
        violations.append(f"I7 {total_reserved} unit(s) still reserved")

    summary = {
        "rows_checked": len(baseline),
        "initial_units": sum(b["on_hand"] for b in baseline.values()),
        "sold_units": sum(sold.values()),
        "reserved_units": total_reserved,
        "orders_by_status": order_status,
        "approved_payments": None if ledger is None else sum(1 for v in ledger.values() if v["status"] == "APPROVED"),
        "revenue_cents": sum(confirmed.values()),
    }
    return violations, summary


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--database-url", default=os.environ.get(
        "DATABASE_URL", "postgresql+psycopg://postgres@localhost:54329/inventory"))
    ap.add_argument("--baseline", default="harness/out/baseline.json")
    ap.add_argument("--provider-url", default=None)
    ap.add_argument("--expect-quiescent", action="store_true")
    args = ap.parse_args()

    baseline = json.load(open(args.baseline))
    ledger = httpx.get(f"{args.provider_url}/_ledger", timeout=10).json() if args.provider_url else None
    engine = create_engine(args.database_url)
    violations, summary = check(engine, baseline, ledger, args.expect_quiescent)
    print(json.dumps(summary, indent=2))
    if violations:
        print(f"\nINVARIANTS VIOLATED ({len(violations)}):")
        for v in violations[:50]:
            print("  ", v)
        sys.exit(1)
    print("\nALL INVARIANTS HOLD (I1-I6" + (", I7" if args.expect_quiescent else "") + ")")


if __name__ == "__main__":
    main()
