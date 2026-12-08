"""Phase 6: allocation optimisation vs greedy."""
from __future__ import annotations

import itertools
import random

from app.services import allocation_engine as ae
from harness.allocation_benchmark import evaluate, split_shipment_set
from tests.conftest import seed
from tests.helpers import reserve


def _valid(plan: ae.AllocationPlan, need, stock) -> bool:
    totals: dict[str, int] = {}
    for loc, skus in plan.assignments.items():
        for s, q in skus.items():
            if q <= 0 or q > stock[loc].get(s, 0):
                return False
            totals[s] = totals.get(s, 0) + q
    return totals == need


def _brute_force(need, stock, dist):
    """Exhaustive optimum by (shipments, distance) for small instances."""
    nodes = [l for l in stock if any(stock[l].get(s, 0) for s in need)]
    for k in range(1, len(nodes) + 1):
        costs = [round(sum(dist[l] for l in combo), 3) for combo in itertools.combinations(nodes, k)
                 if all(sum(stock[l].get(s, 0) for l in combo) >= q for s, q in need.items())]
        if costs:
            return (k, min(costs))
    return None


def test_worked_example_fewest_shipments_beats_nearest():
    """1xA, 1xB, 1xC. W1 (10km) has A,B; S7 (5km) has C; W2 (40km) has all three.
    Greedy ships W1+S7 (2 parcels); correct answer is W2 alone."""
    need = {"A": 1, "B": 1, "C": 1}
    stock = {"W1": {"A": 5, "B": 5}, "S7": {"C": 5}, "W2": {"A": 5, "B": 5, "C": 5}}
    dist = {"W1": 10.0, "S7": 5.0, "W2": 40.0}
    greedy = ae.greedy_nearest_per_line(need, stock, dist)
    best = ae.plan(need, stock, dist)
    assert sorted(greedy.assignments) == ["S7", "W1"]
    assert best.assignments == {"W2": {"A": 1, "B": 1, "C": 1}}
    assert best.search_complete


def test_same_shipment_count_prefers_shorter_distance():
    need = {"A": 1, "B": 1}
    stock = {"FAR": {"A": 1, "B": 1}, "NEAR": {"A": 1, "B": 1}, "N1": {"A": 1}, "N2": {"B": 1}}
    dist = {"FAR": 90.0, "NEAR": 30.0, "N1": 1.0, "N2": 1.0}
    assert list(ae.plan(need, stock, dist).assignments) == ["NEAR"]


def test_quantity_split_when_no_single_node_has_enough():
    need = {"A": 7}
    stock = {"X": {"A": 4}, "Y": {"A": 4}, "Z": {"A": 6}, "Q": {"A": 1}}
    dist = {"X": 5.0, "Y": 50.0, "Z": 20.0, "Q": 1.0}
    p = ae.plan(need, stock, dist)
    # Q (1km, 1 unit) + Z (20km, 6) = 21km beats X + Z = 25km.
    assert p.shipments == 2 and set(p.assignments) == {"Q", "Z"} and _valid(p, need, stock)


def test_infeasible_returns_none():
    assert ae.plan({"A": 5}, {"X": {"A": 4}}, {"X": 1.0}) is None


def test_matches_brute_force_optimum_on_random_small_instances():
    rng = random.Random(11)
    for _ in range(300):
        skus = [f"s{i}" for i in range(rng.randint(1, 4))]
        stock = {f"n{j}": {s: rng.randint(1, 3) for s in skus if rng.random() < 0.5} for j in range(rng.randint(2, 8))}
        dist = {l: round(rng.uniform(1, 100), 1) for l in stock}
        need = {s: rng.randint(1, 3) for s in skus}
        expected = _brute_force(need, stock, dist)
        got = ae.plan(need, stock, dist)
        if expected is None:
            assert got is None
            continue
        assert got.search_complete and _valid(got, need, stock)
        assert got.key == expected, (need, stock, dist)


def test_never_worse_than_greedy_and_strictly_fewer_splits_on_harness_set():
    result = evaluate(split_shipment_set(seed=2026, n_orders=300))
    assert result["optimizer_worse_than_greedy"] == 0
    assert result["optimizer_split_rate"] < result["greedy_split_rate"]  # Level 2: strictly below
    assert result["optimizer_avg_shipments"] < result["greedy_avg_shipments"]


def test_search_budget_is_respected_and_still_returns_a_valid_plan():
    need, stock, dist = split_shipment_set(seed=5, n_orders=1)[0]
    p = ae.plan(need, stock, dist, max_expansions=3)
    g = ae.greedy_nearest_per_line(need, stock, dist)
    assert p.expansions <= 3 and _valid(p, need, stock) and p.key <= g.key


def test_reservation_uses_optimizer_and_explains_choice(engine, c1):
    """End to end through the reservation service, with the 'why this node' record."""
    seed(engine, [("W1", 10, 0), ("S7", 5, 0), ("W2", 40, 0)], [("A", 1), ("B", 1), ("C", 1)],
         [("A", "W1", 5, 0), ("B", "W1", 5, 0), ("C", "S7", 5, 0),
          ("A", "W2", 5, 0), ("B", "W2", 5, 0), ("C", "W2", 5, 0)])
    code, body = reserve(c1, [("A", 1), ("B", 1), ("C", 1)], ship_to=(0, 0))
    assert code == 201
    assert {h["location_id"] for h in body["holds"]} == {"W2"}
    why = body["allocation"]
    assert why["shipments"] == 1 and why["greedy_baseline"]["shipments"] == 2
    assert why["nodes"] == [{"location_id": "W2", "distance_km": 40.0, "skus": {"A": 1, "B": 1, "C": 1}}]
