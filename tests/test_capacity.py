"""Audit regression: request threads must not be able to take every pooled DB
connection, or the expiry and saga-recovery workers starve exactly when the
system is busiest (holds stop expiring, crashed sagas stop being recovered).

Each sync request holds at most one pooled connection at a time, so the
request thread pool must be smaller than the DB pool by the number of
background worker threads.
"""
from __future__ import annotations

import dataclasses
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, wait

from fastapi.testclient import TestClient
from sqlalchemy import text

from app.main import create_app
from app.services.payments.provider import InProcessPaymentProvider
from app.services.reservation_service import ReservationService
from tests.conftest import seed


def test_blocked_requests_cannot_starve_background_workers(engine, settings, simulator):
    seed(engine, [("W1", 0, 0)], [("A", 1000)], [("A", "W1", 100, 0)])
    cfg = dataclasses.replace(settings, db_pool_size=3, db_max_overflow=2,  # 5 connections
                              workers_enabled=True, worker_interval_seconds=60)
    app = create_app(cfg, InProcessPaymentProvider(simulator))
    body = {"customer_id": "c", "ship_to": {"x": 0, "y": 0}, "lines": [{"sku_id": "A", "qty": 1}]}

    with TestClient(app) as client, ThreadPoolExecutor(max_workers=12) as pool:
        container = app.state.container
        time.sleep(0.5)  # let the workers finish their first tick, then they sleep 60s

        # Hold the stock row: every reservation request blocks inside its
        # transaction, holding its pooled connection.
        blocker = engine.connect()
        tx = blocker.begin()
        blocker.execute(text("SELECT 1 FROM inventory WHERE sku_id='A' FOR UPDATE"))
        try:
            futures = [pool.submit(client.post, "/reservations", json=body,
                                   headers={"Idempotency-Key": str(uuid.uuid4())}) for _ in range(12)]
            time.sleep(1.0)  # all request threads are now parked on the row lock

            # What the background workers do on their next tick. With every
            # connection taken, this would block for the pool timeout (30 s).
            workers = ThreadPoolExecutor(max_workers=2)
            ticks = [workers.submit(ReservationService.expire_due, container.session_factory),
                     workers.submit(container.checkout.recover_once)]
            done, _ = wait(ticks, timeout=3)
            workers.shutdown(wait=False)
            assert len(done) == 2, (
                f"workers starved: {container.engine.pool.checkedout()} of 5 connections held by requests")
        finally:
            tx.rollback()
            blocker.close()
        assert all(f.result(timeout=30).status_code == 201 for f in futures)
