"""Split-shipment test set: branch-and-bound vs the naive greedy baseline.

Network: 5 warehouses carrying ~70% of SKUs in depth, 200 stores each
carrying a thin slice of SKUs (some of it safety stock). Orders have 2-4
lines. Greedy "nearest node per line" happily picks a different nearby store
for each line; the optimizer looks for fewer shipments first.

    python -m harness.allocation_benchmark --orders 1000
"""
from __future__ import annotations

import argparse
import random
import statistics
import time

from app.services import allocation_engine as ae


def split_shipment_set(seed: int = 2026, n_orders: int = 500, n_skus: int = 50, n_stores: int = 200):
    rng = random.Random(seed)
    coords = {f"W{i}": xy for i, xy in enumerate([(150, 150), (850, 150), (500, 500), (150, 850), (850, 850)], 1)}
    coords.update({f"S{i:03d}": (rng.uniform(0, 1000), rng.uniform(0, 1000)) for i in range(1, n_stores + 1)})
    skus = [f"SKU-{i:03d}" for i in range(1, n_skus + 1)]

    stock: dict[str, dict[str, int]] = {}
    for loc in coords:
        if loc.startswith("W"):
            carried = [s for s in skus if rng.random() < 0.7]
            stock[loc] = {s: rng.randint(5, 20) for s in carried}
        else:
            carried = rng.sample(skus, k=rng.randint(2, 8))
            # online-sellable = on_hand - safety; stores often have little left
            stock[loc] = {s: v for s in carried if (v := rng.randint(1, 3) - rng.choice([0, 0, 1])) > 0}

    cases = []
    for _ in range(n_orders):
        need = {s: rng.randint(1, 2) for s in rng.sample(skus, k=rng.randint(2, 4))}
        ship_to = (rng.uniform(0, 1000), rng.uniform(0, 1000))
        dist = {l: ae.distance_km(ship_to, xy) for l, xy in coords.items()}
        cases.append((need, stock, dist))
    return cases


def evaluate(cases, max_expansions: int = 20_000) -> dict:
    greedy_ship, opt_ship, greedy_dist, opt_dist, times = [], [], [], [], []
    complete = worse = 0
    for need, stock, dist in cases:
        g = ae.greedy_nearest_per_line(need, stock, dist)
        t0 = time.perf_counter()
        p = ae.plan(need, stock, dist, max_expansions)
        times.append((time.perf_counter() - t0) * 1000)
        if g is None or p is None:
            continue
        greedy_ship.append(g.shipments)
        opt_ship.append(p.shipments)
        greedy_dist.append(g.total_distance)
        opt_dist.append(p.total_distance)
        complete += p.search_complete
        worse += p.key > g.key
    n = len(opt_ship)
    return {
        "orders": n,
        "greedy_split_rate": sum(s > 1 for s in greedy_ship) / n,
        "optimizer_split_rate": sum(s > 1 for s in opt_ship) / n,
        "greedy_avg_shipments": statistics.mean(greedy_ship),
        "optimizer_avg_shipments": statistics.mean(opt_ship),
        "greedy_avg_distance_km": statistics.mean(greedy_dist),
        "optimizer_avg_distance_km": statistics.mean(opt_dist),
        "search_complete_rate": complete / n,
        "optimizer_worse_than_greedy": worse,
        "p50_ms": statistics.median(times),
        "p99_ms": sorted(times)[int(0.99 * (len(times) - 1))],
        "max_ms": max(times),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--orders", type=int, default=1000)
    ap.add_argument("--seed", type=int, default=2026)
    ap.add_argument("--max-expansions", type=int, default=20_000)
    args = ap.parse_args()
    r = evaluate(split_shipment_set(args.seed, args.orders), args.max_expansions)
    print(f"orders evaluated            {r['orders']}")
    print(f"GREEDY BASELINE split rate  {r['greedy_split_rate']:.1%}   avg shipments {r['greedy_avg_shipments']:.2f}"
          f"   avg distance {r['greedy_avg_distance_km']:.0f} km")
    print(f"OPTIMIZER split rate        {r['optimizer_split_rate']:.1%}   avg shipments {r['optimizer_avg_shipments']:.2f}"
          f"   avg distance {r['optimizer_avg_distance_km']:.0f} km")
    print(f"optimizer worse than greedy {r['optimizer_worse_than_greedy']} orders")
    print(f"search proven optimal       {r['search_complete_rate']:.1%} (budget {args.max_expansions} expansions)")
    print(f"latency per order           p50 {r['p50_ms']:.2f} ms   p99 {r['p99_ms']:.2f} ms   max {r['max_ms']:.2f} ms")


if __name__ == "__main__":
    main()
