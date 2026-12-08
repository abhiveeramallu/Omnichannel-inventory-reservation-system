"""Fulfilment-node selection.

Problem: given an order {sku: qty}, per-node online availability and the
distance from each node to the customer, choose a set of nodes and quantities
that covers the order, minimising lexicographically

    (number of shipments, total shipping distance)

where one shipment = one node used, and total distance = sum of node->customer
distances of the nodes used. This is a weighted, multi-unit set-cover variant
(NP-hard in general), so we use a bounded branch-and-bound:

1. Incumbent. Run two greedy heuristics (nearest-node-per-line, which is the
   naive baseline, and greedy set cover) and keep the better one. The search
   can only ever return something at least as good as this.
2. Branch. Pick the uncovered SKU with the fewest candidate nodes (the most
   constrained one). Every valid cover must include at least one node that
   holds it, so we branch on which of those nodes to add. Candidates are tried
   in order of "units of remaining demand covered", then distance, so good
   solutions turn up early and tighten the bound.
3. Bound. For a partial choice, any completion needs at least k_min more
   nodes, where k_min is the fewest nodes whose largest capacities could cover
   every SKU's remaining demand (prefix sums of top capacities), and adds at
   least the distance of the k_min nearest unused nodes. Prune when
     (shipments so far + k_min, distance so far + those k_min distances) >= incumbent.
   This prunes uniform networks (e.g. 200 nodes x 1 unit) at the root instead
   of enumerating node subsets. Visited node-sets are memoised, so
   permutations are not re-explored.
4. Limit. At most `max_expansions` search nodes (default 20,000) and at most
   `max_seconds` of wall-clock time (default 50 ms) are spent. If either runs
   out we return the best plan found so far (never worse than greedy), and
   `search_complete=False` says it is not proven optimal.

Complexity: worst case O(b^k) expansions, where b = candidate nodes for the
branching SKU (<= N nodes) and k = incumbent shipment count; each expansion
costs O(N * L) for N candidate nodes and L order lines. The expansion budget
caps the search at O(max_expansions * N * L), and `max_seconds` caps its
wall-clock time regardless of N and L (one expansion of overshoot at most).
The greedy incumbents are polynomial: O(k * N * L) for greedy set cover.
"""
from __future__ import annotations

import math
import time
from bisect import bisect_left
from dataclasses import dataclass, field


@dataclass(frozen=True)
class AllocationPlan:
    assignments: dict[str, dict[str, int]]  # location_id -> sku_id -> qty
    distances: dict[str, float]  # location_id -> km to customer (used nodes only)
    strategy: str
    expansions: int = 0
    search_complete: bool = True

    @property
    def shipments(self) -> int:
        return len(self.assignments)

    @property
    def total_distance(self) -> float:
        return round(sum(self.distances.values()), 3)

    @property
    def key(self) -> tuple[int, float]:
        return (self.shipments, self.total_distance)


def distance_km(a: tuple[float, float], b: tuple[float, float]) -> float:
    return math.hypot(a[0] - b[0], a[1] - b[1])


Stock = dict[str, dict[str, int]]  # location_id -> sku_id -> available units


def _feasible(need: dict[str, int], stock: Stock) -> bool:
    return all(sum(s.get(sku, 0) for s in stock.values()) >= q for sku, q in need.items())


def _assign(need: dict[str, int], nodes: list[str], stock: Stock, dist: dict[str, float], strategy: str,
            expansions: int = 0, complete: bool = True) -> AllocationPlan:
    """Fill each SKU from the chosen nodes, nearest first; drop nodes that end up unused."""
    assignments: dict[str, dict[str, int]] = {}
    ordered = sorted(nodes, key=lambda l: (dist[l], l))
    for sku in sorted(need):
        remaining = need[sku]
        for loc in ordered:
            if remaining == 0:
                break
            take = min(stock[loc].get(sku, 0), remaining)
            if take > 0:
                assignments.setdefault(loc, {})[sku] = take
                remaining -= take
        assert remaining == 0, "assign called with an infeasible node set"
    return AllocationPlan(
        assignments=assignments,
        distances={l: round(dist[l], 3) for l in assignments},
        strategy=strategy,
        expansions=expansions,
        search_complete=complete,
    )


def greedy_nearest_per_line(need: dict[str, int], stock: Stock, dist: dict[str, float]) -> AllocationPlan | None:
    """Naive baseline: for each line independently, take units from the nearest node(s)."""
    if not _feasible(need, stock):
        return None
    assignments: dict[str, dict[str, int]] = {}
    by_distance = sorted(stock, key=lambda l: (dist[l], l))
    for sku in sorted(need):
        remaining = need[sku]
        for loc in by_distance:
            if remaining == 0:
                break
            take = min(stock[loc].get(sku, 0), remaining)
            if take > 0:
                assignments.setdefault(loc, {})[sku] = take
                remaining -= take
    return AllocationPlan(assignments, {l: round(dist[l], 3) for l in assignments}, "greedy_nearest_per_line")


def greedy_set_cover(need: dict[str, int], stock: Stock, dist: dict[str, float]) -> AllocationPlan | None:
    """Repeatedly add the node covering the most remaining units (ties: nearest)."""
    if not _feasible(need, stock):
        return None
    remaining = dict(need)
    chosen: list[str] = []
    while any(remaining.values()):
        best = max(
            (l for l in stock if l not in chosen),
            key=lambda l: (sum(min(stock[l].get(s, 0), q) for s, q in remaining.items()), -dist[l], l),
        )
        for s in remaining:
            remaining[s] = max(0, remaining[s] - stock[best].get(s, 0))
        chosen.append(best)
    return _assign(need, chosen, stock, dist, "greedy_set_cover")


def plan(need: dict[str, int], stock: Stock, dist: dict[str, float], max_expansions: int = 20_000,
         max_seconds: float = 0.05) -> AllocationPlan | None:
    """Best plan by (shipments, distance), or None if total stock cannot cover the order."""
    need = {s: q for s, q in need.items() if q > 0}
    if not need or not _feasible(need, stock):
        return None
    # Plans report per-node distances rounded to metres; search on the same
    # numbers so bounds and incumbent keys are directly comparable.
    dist = {l: round(d, 3) for l, d in dist.items()}

    # Capacity of each node per SKU, capped at the demand (extra units never help).
    cap: dict[str, dict[str, int]] = {}
    for loc, skus in stock.items():
        c = {s: min(skus.get(s, 0), q) for s, q in need.items() if skus.get(s, 0) > 0}
        if c:
            cap[loc] = c

    incumbents = [p for p in (greedy_nearest_per_line(need, stock, dist), greedy_set_cover(need, stock, dist)) if p]
    best_plan = min(incumbents, key=lambda p: (p.key, p.strategy))
    best_key = best_plan.key
    best_nodes: list[str] | None = None

    # For the capacity bound: prefix sums of each SKU's capacities, largest first.
    top_caps: dict[str, list[int]] = {}
    for s in need:
        caps = sorted((c.get(s, 0) for c in cap.values()), reverse=True)
        prefix = [0]
        for v in caps:
            prefix.append(prefix[-1] + v)
        top_caps[s] = prefix
    by_dist = sorted(cap, key=lambda l: (dist[l], l))  # for the distance lower bound

    deadline = time.perf_counter() + max_seconds
    expansions = 0
    exhausted = False
    visited: set[frozenset[str]] = set()

    def dfs(chosen: list[str], chosen_set: frozenset[str], remaining: dict[str, int], cost: float) -> None:
        nonlocal expansions, exhausted, best_key, best_nodes
        if expansions >= max_expansions or time.perf_counter() > deadline:
            exhausted = True
            return
        expansions += 1

        uncovered = [s for s, q in remaining.items() if q > 0]
        if not uncovered:
            key = (len(chosen), round(cost, 3))
            if key < best_key:
                best_key, best_nodes = key, list(chosen)
            return

        # Lower bound for every completion of `chosen` (see module docstring, step 3).
        k_min = max(bisect_left(top_caps[s], remaining[s]) for s in uncovered)
        if len(chosen) + k_min > best_key[0]:
            return
        if len(chosen) + k_min == best_key[0]:
            extra, n = 0.0, 0
            for l in by_dist:
                if n == k_min:
                    break
                if l not in chosen_set:
                    extra, n = extra + dist[l], n + 1
            if round(cost + extra, 3) >= best_key[1]:
                return

        def options(sku: str) -> list[str]:
            return [l for l, c in cap.items() if l not in chosen_set and c.get(sku, 0) > 0]

        pivot = min(uncovered, key=lambda s: (len(options(s)), s))
        opts = options(pivot)
        opts.sort(key=lambda l: (-sum(min(cap[l].get(s, 0), remaining[s]) for s in uncovered), dist[l], l))

        for loc in opts:
            new_cost = cost + dist[loc]
            new_remaining = {s: max(0, q - cap[loc].get(s, 0)) for s, q in remaining.items()}
            done = not any(new_remaining.values())
            lower_bound = (len(chosen) + (1 if done else 2), round(new_cost, 3))
            if lower_bound >= best_key:
                continue
            new_set = chosen_set | {loc}
            if new_set in visited:
                continue
            visited.add(new_set)
            dfs(chosen + [loc], new_set, new_remaining, new_cost)
            if exhausted:
                return

    dfs([], frozenset(), dict(need), 0.0)

    if best_nodes is None:
        # Search proved (or ran out of budget before beating) the greedy incumbent.
        return AllocationPlan(
            best_plan.assignments, best_plan.distances, f"branch_and_bound(incumbent={best_plan.strategy})",
            expansions, not exhausted,
        )
    return _assign(need, best_nodes, stock, dist, "branch_and_bound", expansions, not exhausted)


def explain(chosen: AllocationPlan, baseline: AllocationPlan | None) -> dict:
    """Human-readable 'why these nodes' record stored with the reservation."""
    return {
        "strategy": chosen.strategy,
        "shipments": chosen.shipments,
        "total_distance_km": chosen.total_distance,
        "search_complete": chosen.search_complete,
        "expansions": chosen.expansions,
        "nodes": [
            {"location_id": loc, "distance_km": chosen.distances[loc], "skus": dict(sorted(skus.items()))}
            for loc, skus in sorted(chosen.assignments.items(), key=lambda kv: (chosen.distances[kv[0]], kv[0]))
        ],
        "greedy_baseline": None if baseline is None else {
            "shipments": baseline.shipments,
            "total_distance_km": baseline.total_distance,
            "nodes": sorted(baseline.assignments),
        },
    }
