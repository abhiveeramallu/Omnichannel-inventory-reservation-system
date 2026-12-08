"""Concurrent checkout load against both replicas.

Each of N virtual shoppers: POST /reservations (1-3 lines, hot SKUs more
popular) -> (5% abandon the cart) -> POST /checkout on a random replica.
Clients behave like real ones: if a replica dies mid-request they retry the
SAME Idempotency-Key on the other replica.

After the run, 500 random keys are replayed and every response must be
byte-identical to the original, with no new orders or reservations created.

    python -m harness.load_generator --checkouts 5000 --concurrency 200
"""
from __future__ import annotations

import argparse
import asyncio
import json
import random
import statistics
import time
import uuid
from collections import Counter
from dataclasses import dataclass, field

import httpx

SKUS = [f"SKU-{i:03d}" for i in range(1, 51)]
WEIGHTS = [1 / (rank ** 0.8) for rank in range(1, 51)]  # a few hot SKUs, long tail


@dataclass
class Record:
    path: str
    key: str
    body: dict
    status: int
    raw: bytes


@dataclass
class RunResult:
    outcomes: Counter = field(default_factory=Counter)
    records: list[Record] = field(default_factory=list)
    latencies: dict[str, list[float]] = field(default_factory=lambda: {"reserve": [], "checkout": []})
    failovers: int = 0
    elapsed: float = 0.0


def _body(raw: bytes) -> dict:
    """Parsed JSON object, or {} for anything else (a replica's plain-text 500, a proxy page)."""
    try:
        parsed = json.loads(raw)
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


async def _post(clients, path, body, key, start, result: RunResult) -> Record | None:
    for attempt in range(8):
        client = clients[(start + attempt) % len(clients)]
        try:
            r = await client.post(path, json=body, headers={"Idempotency-Key": key})
        except httpx.HTTPError:
            result.failovers += 1  # replica died / refused: same key, other replica
            await asyncio.sleep(0.3 * (attempt + 1))
            continue
        if r.status_code in (409, 503) and _body(r.content).get("error") in ("IDEMPOTENCY_IN_PROGRESS",
                                                                              "INVENTORY_CONTENDED"):
            await asyncio.sleep(0.5)
            continue
        rec = Record(path, key, body, r.status_code, r.content)
        result.records.append(rec)
        return rec
    return None


async def _shopper(i: int, clients, rng: random.Random, abandon_rate: float, sem, result: RunResult) -> None:
    async with sem:
        k = rng.choice([1, 1, 2, 2, 3])
        lines = [{"sku_id": s, "qty": rng.choice([1, 1, 1, 2])}
                 for s in set(rng.choices(SKUS, weights=WEIGHTS, k=k))]
        cart = {"customer_id": f"cust-{i}", "ship_to": {"x": round(rng.uniform(0, 1000), 1),
                                                         "y": round(rng.uniform(0, 1000), 1)}, "lines": lines}
        t0 = time.perf_counter()
        rec = await _post(clients, "/reservations", cart, f"res-{uuid.uuid4()}", i, result)
        result.latencies["reserve"].append(time.perf_counter() - t0)
        if rec is None:
            result.outcomes["RESERVE_FAILED"] += 1
            return
        body = _body(rec.raw)
        if rec.status != 201:
            result.outcomes[body.get("error") or f"HTTP_{rec.status}"] += 1
            return
        if rng.random() < abandon_rate:
            result.outcomes["ABANDONED_CART"] += 1
            return
        t0 = time.perf_counter()
        rec = await _post(clients, "/checkout", {"reservation_id": body["reservation_id"]},
                          f"chk-{uuid.uuid4()}", rng.randrange(len(clients)), result)
        result.latencies["checkout"].append(time.perf_counter() - t0)
        if rec is None:
            result.outcomes["CHECKOUT_FAILED"] += 1
            return
        out = _body(rec.raw)
        result.outcomes[out.get("status") or out.get("error") or f"HTTP_{rec.status}"] += 1


async def run(replica_urls: list[str], checkouts: int, concurrency: int, abandon_rate: float = 0.05,
              seed: int = 7) -> RunResult:
    result = RunResult()
    limits = httpx.Limits(max_connections=concurrency, max_keepalive_connections=concurrency)
    clients = [httpx.AsyncClient(base_url=u, timeout=30, limits=limits) for u in replica_urls]
    sem = asyncio.Semaphore(concurrency)
    rng = random.Random(seed)
    t0 = time.perf_counter()
    try:
        await asyncio.gather(*(_shopper(i, clients, random.Random(rng.random()), abandon_rate, sem, result)
                               for i in range(checkouts)))
    finally:
        result.elapsed = time.perf_counter() - t0
        for c in clients:
            await c.aclose()
    return result


async def replay(replica_urls: list[str], records: list[Record], n: int = 500, seed: int = 99) -> dict:
    """Re-send n random (key, body) pairs; every response must match byte for byte."""
    rng = random.Random(seed)
    sample = rng.sample(records, min(n, len(records)))
    mismatches = []
    async with httpx.AsyncClient(timeout=30) as client:
        for rec in sample:
            url = rng.choice(replica_urls) + rec.path
            r = await client.post(url, json=rec.body, headers={"Idempotency-Key": rec.key})
            if r.status_code != rec.status or r.content != rec.raw:
                mismatches.append((rec.key, rec.status, r.status_code))
    return {"replayed": len(sample), "mismatches": len(mismatches), "examples": mismatches[:5]}


def _pct(xs: list[float], p: float) -> float:
    return sorted(xs)[int(p * (len(xs) - 1))] * 1000 if xs else 0.0


def report(r: RunResult, checkouts: int) -> None:
    print(f"\n{checkouts} shoppers in {r.elapsed:.1f}s ({checkouts / r.elapsed:.0f}/s), "
          f"client failovers after connection errors: {r.failovers}")
    for k, v in r.outcomes.most_common():
        print(f"  {k:<26} {v}")
    for kind, xs in r.latencies.items():
        if xs:
            print(f"  latency {kind:<9} p50 {_pct(xs, .5):.0f} ms  p95 {_pct(xs, .95):.0f} ms  "
                  f"p99 {_pct(xs, .99):.0f} ms  (n={len(xs)})")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--replicas", default="http://localhost:8001,http://localhost:8002")
    ap.add_argument("--checkouts", type=int, default=5000)
    ap.add_argument("--concurrency", type=int, default=200)
    ap.add_argument("--replay", type=int, default=500)
    args = ap.parse_args()
    urls = args.replicas.split(",")
    result = asyncio.run(run(urls, args.checkouts, args.concurrency))
    report(result, args.checkouts)
    rep = asyncio.run(replay(urls, result.records, args.replay))
    print(f"\nidempotency replay: {rep}")


if __name__ == "__main__":
    main()
