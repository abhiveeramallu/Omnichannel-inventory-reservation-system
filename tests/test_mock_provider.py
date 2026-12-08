"""Mock payment provider control surface used by the UI's payment page."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from harness import mock_payment_provider as mp


@pytest.fixture()
def client():
    mp.sim.reset()
    mp.sim.configure(0.8, 0.15)
    with TestClient(mp.app) as c:
        yield c
    mp.sim.reset()
    mp.sim.configure(0.8, 0.15)


def test_control_reports_rates_and_forced_queue(client):
    assert client.get("/_control").json()["forced"] == []
    state = client.post("/_control", json={"force": ["DECLINE", "TIMEOUT_LOST"]}).json()
    assert state["forced"] == ["DECLINE", "TIMEOUT_LOST"]
    assert client.post("/payments", json={"payment_id": "p1", "amount_cents": 100}).json()["status"] == "DECLINED"
    assert client.get("/_control").json()["forced"] == ["TIMEOUT_LOST"]
    assert client.get("/_ledger").json() == {"p1": {"status": "DECLINED", "amount_cents": 100}}


def test_control_rejects_bad_input(client):
    assert client.post("/_control", json={"force": ["EXPLODE"]}).status_code == 422
    assert client.post("/_control", json={"approve_rate": 0.9, "decline_rate": 0.5}).status_code == 422
    assert client.post("/_control", json={"approve_rate": 0.5, "decline_rate": 0.5}).json()["approve_rate"] == 0.5
