"""Seed the database: 5 warehouses, 200 stores, 50 scarce SKUs (~1,200 sellable units).

Writes a baseline snapshot (initial on_hand + safety stock for every row) that
the invariant checker compares against after a load run.

    python -m harness.data_generator --database-url ... --baseline harness/out/baseline.json
"""
from __future__ import annotations

import argparse
import json
import os
import random
from pathlib import Path

from sqlalchemy import create_engine, text

TABLES = ("idempotency_keys", "allocations", "order_events", "orders", "reservation_lines",
          "reservations", "inventory", "skus", "locations")


def reset(conn) -> None:
    conn.execute(text(f"TRUNCATE {', '.join(TABLES)} RESTART IDENTITY CASCADE"))


def generate(seed: int = 42, n_skus: int = 50, n_stores: int = 200, target_units: int = 1200) -> dict:
    rng = random.Random(seed)
    locations = [
        {"id": f"W{i}", "kind": "WAREHOUSE", "name": f"Warehouse {i}", "x_km": x, "y_km": y}
        for i, (x, y) in enumerate([(150, 150), (850, 150), (500, 500), (150, 850), (850, 850)], start=1)
    ]
    locations += [
        {"id": f"S{i:03d}", "kind": "STORE", "name": f"Store {i}",
         "x_km": round(rng.uniform(0, 1000), 1), "y_km": round(rng.uniform(0, 1000), 1)}
        for i in range(1, n_stores + 1)
    ]
    stores = [l["id"] for l in locations if l["kind"] == "STORE"]
    skus = [{"id": f"SKU-{i:03d}", "name": f"Item {i}", "price_cents": rng.randrange(1000, 9000, 50)}
            for i in range(1, n_skus + 1)]

    per_sku = target_units // n_skus
    inventory = []
    for sku in skus:
        sellable = 0
        # A few warehouses carry the bulk; a handful of stores carry a little.
        for w in rng.sample(["W1", "W2", "W3", "W4", "W5"], k=rng.randint(1, 3)):
            on_hand = rng.randint(5, 12)
            safety = rng.choice([0, 0, 1])
            inventory.append({"sku_id": sku["id"], "location_id": w, "on_hand": on_hand, "safety_stock": safety})
            sellable += on_hand - safety
        for s in rng.sample(stores, k=rng.randint(4, 10)):
            if sellable >= per_sku:
                break
            on_hand = rng.randint(1, 4)
            safety = rng.choice([0, 1, 2])  # some stores' stock is entirely safety stock
            inventory.append({"sku_id": sku["id"], "location_id": s, "on_hand": on_hand, "safety_stock": safety})
            sellable += max(0, on_hand - safety)
    return {"locations": locations, "skus": skus, "inventory": inventory}


def load(database_url: str, data: dict) -> None:
    engine = create_engine(database_url)
    with engine.begin() as conn:
        reset(conn)
        conn.execute(text("INSERT INTO locations (id, kind, name, x_km, y_km) VALUES (:id, :kind, :name, :x_km, :y_km)"),
                     data["locations"])
        conn.execute(text("INSERT INTO skus (id, name, price_cents) VALUES (:id, :name, :price_cents)"), data["skus"])
        conn.execute(text("INSERT INTO inventory (sku_id, location_id, on_hand, reserved, safety_stock) "
                          "VALUES (:sku_id, :location_id, :on_hand, 0, :safety_stock)"), data["inventory"])
    engine.dispose()


def baseline(data: dict) -> dict:
    return {f"{r['sku_id']}|{r['location_id']}": {"on_hand": r["on_hand"], "safety_stock": r["safety_stock"]}
            for r in data["inventory"]}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--database-url", default=os.environ.get(
        "DATABASE_URL", "postgresql+psycopg://postgres@localhost:54329/inventory"))
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--target-units", type=int, default=1200)
    ap.add_argument("--baseline", default="harness/out/baseline.json")
    ap.add_argument("--if-empty", action="store_true", help="do nothing if locations already exist")
    args = ap.parse_args()

    data = generate(seed=args.seed, target_units=args.target_units)  # deterministic for a given seed
    Path(args.baseline).parent.mkdir(parents=True, exist_ok=True)
    Path(args.baseline).write_text(json.dumps(baseline(data), indent=1))

    if args.if_empty:
        engine = create_engine(args.database_url)
        with engine.connect() as conn:
            populated = conn.execute(text("SELECT EXISTS (SELECT 1 FROM locations)")).scalar()
        engine.dispose()
        if populated:
            print(f"database already seeded; skipping (drop --if-empty to reset). baseline written to {args.baseline}")
            return

    load(args.database_url, data)
    sellable = sum(max(0, r["on_hand"] - r["safety_stock"]) for r in data["inventory"])
    total = sum(r["on_hand"] for r in data["inventory"])
    print(f"seeded {len(data['locations'])} locations, {len(data['skus'])} skus, "
          f"{len(data['inventory'])} inventory rows: {total} units on hand, {sellable} sellable online")
    print(f"baseline written to {args.baseline}")


if __name__ == "__main__":
    main()
