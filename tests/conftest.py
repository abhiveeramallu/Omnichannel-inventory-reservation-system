"""Shared fixtures. Tests run against a real Postgres (row locks, SKIP LOCKED
and CHECK constraints are the thing under test, so no SQLite / mocks).

    TEST_DATABASE_URL=postgresql+psycopg://postgres@localhost:54329/inventory_test pytest
"""
from __future__ import annotations

import os
import dataclasses
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text

from app.config import Settings
from app.container import Container
from app.services.payments.provider import InProcessPaymentProvider
from app.services.payments.simulator import PaymentSimulator
from harness.data_generator import TABLES

ROOT = Path(__file__).resolve().parent.parent
TEST_DATABASE_URL = os.environ.get(
    "TEST_DATABASE_URL", "postgresql+psycopg://postgres@localhost:54329/inventory_test"
)


@pytest.fixture(scope="session", autouse=True)
def migrated_db():
    cfg = Config(str(ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(ROOT / "alembic"))
    cfg.set_main_option("sqlalchemy.url", TEST_DATABASE_URL)
    command.downgrade(cfg, "base")
    command.upgrade(cfg, "head")
    yield


@pytest.fixture()
def settings() -> Settings:
    return Settings(
        database_url=TEST_DATABASE_URL,
        replica_id="r1",
        workers_enabled=False,
        saga_lease_seconds=2,
        reconcile_delay_seconds=0.2,
        idempotency_lease_seconds=5,
        idempotency_wait_seconds=10,
        db_pool_size=30,
        db_max_overflow=10,
    )


@pytest.fixture()
def engine():
    eng = create_engine(TEST_DATABASE_URL)
    with eng.begin() as conn:
        conn.execute(text(f"TRUNCATE {', '.join(TABLES)} RESTART IDENTITY CASCADE"))
    yield eng
    eng.dispose()


@pytest.fixture()
def simulator() -> PaymentSimulator:
    return PaymentSimulator(approve_rate=1.0, decline_rate=0.0, seed=1)  # approve unless forced


@pytest.fixture()
def replicas(engine, settings, simulator):
    """Two independent 'replicas': separate engines/pools and replica ids, one shared DB
    and one shared payment provider (as in production)."""
    provider = InProcessPaymentProvider(simulator)
    built = [Container.build(dataclasses.replace(settings, replica_id=f"r{i}"), provider) for i in (1, 2)]
    yield built
    for c in built:
        c.engine.dispose()


@pytest.fixture()
def c1(replicas) -> Container:
    return replicas[0]


def seed(engine, locations, skus, stock) -> None:
    """locations: [(id, x, y)]  skus: [(id, price_cents)]  stock: [(sku, loc, on_hand, safety)]"""
    with engine.begin() as conn:
        conn.execute(
            text("INSERT INTO locations (id, kind, name, x_km, y_km) VALUES (:id, :kind, :id, :x, :y)"),
            [{"id": l, "kind": "WAREHOUSE" if l.startswith("W") else "STORE", "x": x, "y": y} for l, x, y in locations],
        )
        conn.execute(text("INSERT INTO skus (id, name, price_cents) VALUES (:id, :id, :p)"),
                     [{"id": s, "p": p} for s, p in skus])
        conn.execute(
            text("INSERT INTO inventory (sku_id, location_id, on_hand, reserved, safety_stock) "
                 "VALUES (:s, :l, :o, 0, :ss)"),
            [{"s": s, "l": l, "o": o, "ss": ss} for s, l, o, ss in stock],
        )


def inventory(engine, sku: str, loc: str) -> dict:
    with engine.connect() as conn:
        row = conn.execute(
            text("SELECT on_hand, reserved, safety_stock FROM inventory WHERE sku_id=:s AND location_id=:l"),
            {"s": sku, "l": loc},
        ).one()
    return {"on_hand": row.on_hand, "reserved": row.reserved, "safety_stock": row.safety_stock}


def scalar(engine, sql: str, **params):
    with engine.connect() as conn:
        return conn.execute(text(sql), params).scalar()
