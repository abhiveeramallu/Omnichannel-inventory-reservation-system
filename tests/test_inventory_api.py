"""Phase 1: schema + inventory API."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app.main import create_app
from app.services.payments.provider import InProcessPaymentProvider
from tests.conftest import seed


@pytest.fixture()
def client(engine, settings, simulator):
    seed(engine, [("W1", 0, 0), ("S7", 5, 0)], [("A", 1000)], [("A", "W1", 10, 0), ("A", "S7", 3, 2)])
    with TestClient(create_app(settings, InProcessPaymentProvider(simulator))) as c:
        yield c


def test_inventory_shows_online_availability_excluding_safety_stock(client):
    body = client.get("/inventory/A").json()
    s7 = next(r for r in body["locations"] if r["location_id"] == "S7")
    assert s7 == {"sku_id": "A", "location_id": "S7", "on_hand": 3, "reserved": 0, "safety_stock": 2,
                  "available": 3, "available_online": 1}
    assert body["totals"]["available_online"] == 11


def test_put_inventory_requires_idempotency_key(client):
    r = client.put("/inventory/A/W1", json={"on_hand": 20, "safety_stock": 1})
    assert r.status_code == 400 and r.json()["error"] == "IDEMPOTENCY_KEY_REQUIRED"


def test_put_inventory_sets_levels_and_replays(client):
    h = {"Idempotency-Key": "stock-1"}
    r1 = client.put("/inventory/A/W1", json={"on_hand": 20, "safety_stock": 1}, headers=h)
    r2 = client.put("/inventory/A/W1", json={"on_hand": 20, "safety_stock": 1}, headers=h)
    assert r1.status_code == r2.status_code == 200
    assert r1.json() == r2.json() and r1.json()["available_online"] == 19
    assert r2.headers.get("Idempotent-Replayed") == "true"
    # Same key, different body: refused rather than silently replayed.
    r3 = client.put("/inventory/A/W1", json={"on_hand": 5, "safety_stock": 1}, headers=h)
    assert r3.status_code == 422


def test_unknown_sku_is_404(client):
    assert client.get("/inventory/NOPE").status_code == 404


def test_database_rejects_reservation_inside_safety_stock(engine, client):
    """Defence in depth: even raw SQL cannot reserve into safety stock or go negative."""
    with pytest.raises(IntegrityError):
        with engine.begin() as conn:
            conn.execute(text("UPDATE inventory SET reserved = 2 WHERE sku_id='A' AND location_id='S7'"))
    with pytest.raises(IntegrityError):
        with engine.begin() as conn:
            conn.execute(text("UPDATE inventory SET on_hand = -1 WHERE sku_id='A' AND location_id='W1'"))


def test_overlong_path_ids_are_404_not_500(engine, settings, simulator):
    """Audit regression: the idempotency scope embeds both path ids and is a
    varchar(64). An id longer than any real one (sku <= 32, location <= 16)
    used to overflow it inside the claim INSERT and surface as HTTP 500."""
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 10, 0)])
    app = create_app(settings, InProcessPaymentProvider(simulator))
    with TestClient(app, raise_server_exceptions=False) as c:
        for path in (f"/inventory/{'X' * 60}/W1", f"/inventory/A/{'L' * 60}"):
            r = c.put(path, json={"on_hand": 1}, headers={"Idempotency-Key": "long-ids"})
            assert r.status_code == 404 and r.json()["error"] == "NOT_FOUND", (path, r.status_code, r.text)
