"""Full Definition-of-Done run: seed -> 5,000 concurrent checkouts on two
replicas -> kill -9 one replica mid-run -> replay 500 idempotency keys ->
wait for abandoned holds to expire -> check every invariant.

Against docker compose (after `docker compose up -d`):
    python -m harness.crash_simulation \
        --kill-cmd "docker compose kill -s SIGKILL api1" --restart-cmd "docker compose start api1"

Fully local (spawns provider + 2 replicas as processes, kills replica-1 with SIGKILL):
    python -m harness.crash_simulation --local
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import httpx
from sqlalchemy import create_engine, text

from harness import data_generator, invariant_checker, load_generator


def _scalar(engine, sql: str):
    with engine.connect() as conn:
        return conn.execute(text(sql)).scalar()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--database-url", default=os.environ.get(
        "DATABASE_URL", "postgresql+psycopg://postgres@localhost:54329/inventory"))
    ap.add_argument("--replicas", default="http://localhost:8001,http://localhost:8002")
    ap.add_argument("--provider-url", default="http://localhost:9100")
    ap.add_argument("--checkouts", type=int, default=5000)
    ap.add_argument("--concurrency", type=int, default=200)
    ap.add_argument("--kill-after", type=float, default=4.0, help="seconds into the run")
    ap.add_argument("--kill-cmd", default=None)
    ap.add_argument("--restart-cmd", default=None)
    ap.add_argument("--restart-after", type=float, default=10.0, help="seconds after the kill")
    ap.add_argument("--no-kill", action="store_true")
    ap.add_argument("--settle-timeout", type=float, default=420, help="wait for holds to expire (TTL is 300s)")
    ap.add_argument("--baseline", default="harness/out/baseline.json")
    ap.add_argument("--local", action="store_true", help="spawn provider + replicas locally")
    ap.add_argument("--ttl", type=int, default=300, help="(--local) reservation TTL for the spawned replicas")
    args = ap.parse_args()

    data = data_generator.generate()
    data_generator.load(args.database_url, data)
    baseline = data_generator.baseline(data)
    Path(args.baseline).parent.mkdir(parents=True, exist_ok=True)
    Path(args.baseline).write_text(json.dumps(baseline))
    print(f"seeded; {sum(max(0, r['on_hand'] - r['safety_stock']) for r in data['inventory'])} units sellable online")

    cluster = None
    urls = args.replicas.split(",")
    if args.local:
        from harness.cluster import Cluster
        cluster = Cluster(args.database_url, Path(tempfile.mkdtemp(prefix="harness-logs-")),
                          replica_ports=(8001, 8002), provider_port=9100,
                          extra_env={"RESERVATION_TTL_SECONDS": str(args.ttl), "SAGA_LEASE_SECONDS": "10",
                                     "IDEMPOTENCY_LEASE_SECONDS": "10", "WORKER_INTERVAL_SECONDS": "0.5",
                                     "FAULT_INJECTION_ENABLED": "false", "DB_POOL_SIZE": "20",
                                     "DB_MAX_OVERFLOW": "20"}).start()
        urls = [cluster.replica_url(0), cluster.replica_url(1)]
        args.provider_url = cluster.provider_url
        print(f"local cluster up, logs in {cluster.log_dir}")
    httpx.post(f"{args.provider_url}/_control", json={"reset": True, "approve_rate": 0.80, "decline_rate": 0.15})

    def chaos():
        time.sleep(args.kill_after)
        print(f"\n*** t+{args.kill_after:.0f}s: kill -9 replica 1 ***")
        if cluster:
            cluster.kill9(0)
        else:
            subprocess.run(args.kill_cmd, shell=True, check=False)
        time.sleep(args.restart_after)
        print(f"*** restarting replica 1 ***")
        if cluster:
            cluster.start_replica(0)
        elif args.restart_cmd:
            subprocess.run(args.restart_cmd, shell=True, check=False)

    if not args.no_kill and (cluster or args.kill_cmd):
        threading.Thread(target=chaos, daemon=True).start()

    try:
        result = asyncio.run(load_generator.run(urls, args.checkouts, args.concurrency))
        load_generator.report(result, args.checkouts)

        engine = create_engine(args.database_url)
        orders_before = _scalar(engine, "SELECT count(*) FROM orders")
        res_before = _scalar(engine, "SELECT count(*) FROM reservations")
        time.sleep(max(0.0, args.kill_after + args.restart_after + 3 - result.elapsed))  # replica back up
        rep = asyncio.run(load_generator.replay(urls, result.records, 500))
        new_orders = _scalar(engine, "SELECT count(*) FROM orders") - orders_before
        new_res = _scalar(engine, "SELECT count(*) FROM reservations") - res_before
        print(f"\nidempotency replay: {rep['replayed']} keys, {rep['mismatches']} mismatching responses, "
              f"{new_orders} new orders, {new_res} new reservations")

        violations, _ = invariant_checker.check(engine, baseline, httpx.get(f"{args.provider_url}/_ledger").json())
        print(f"invariants right after load (holds still live): {'OK' if not violations else violations[:5]}")

        print(f"\nwaiting for sagas to finish and abandoned holds to expire (up to {args.settle_timeout:.0f}s)...")
        t0 = time.monotonic()
        while time.monotonic() - t0 < args.settle_timeout:
            reserved = _scalar(engine, "SELECT sum(reserved) FROM inventory")
            unfinished = _scalar(engine, "SELECT count(*) FROM orders WHERE status NOT IN ('CONFIRMED','PAYMENT_DECLINED')")
            if reserved == 0 and unfinished == 0:
                break
            time.sleep(5)
        print(f"settled after {time.monotonic() - t0:.0f}s: reserved={reserved} unfinished_sagas={unfinished}")

        violations, summary = invariant_checker.check(
            engine, baseline, httpx.get(f"{args.provider_url}/_ledger").json(), expect_quiescent=True)
        print(json.dumps(summary, indent=2))
        ok = not violations and rep["mismatches"] == 0 and new_orders == 0 and new_res == 0
        for v in violations:
            print("  VIOLATION", v)
        print("\nRESULT:", "PASS - all invariants hold" if ok else "FAIL")
        raise SystemExit(0 if ok else 1)
    finally:
        if cluster:
            cluster.stop()


if __name__ == "__main__":
    main()
