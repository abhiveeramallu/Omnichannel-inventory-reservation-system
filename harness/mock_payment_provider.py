"""Mock payment provider as a separate HTTP service (its own process/container).

It must outlive app replicas: it is the source of truth that reconciliation
queries after a crash or timeout.

    POST /payments            {payment_id, amount_cents} -> {status}
                              On a TIMEOUT outcome it hangs for TIMEOUT_DELAY
                              seconds (longer than the client's timeout), so the
                              caller genuinely never gets the answer.
    GET  /payments/{id}       -> {status} | 404 (never recorded)
    POST /payments/{id}/void  -> {status}: existing outcome, or VOIDED tombstone
    GET  /_control            current rates and the queue of forced outcomes
    POST /_control            {approve_rate, decline_rate} or {force: [...]} or {reset: true}
    GET  /_ledger             every recorded payment (for the invariant checker)

Run:  uvicorn harness.mock_payment_provider:app --port 9100
"""
from __future__ import annotations

import asyncio
import os

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from app.services.payments.simulator import PaymentSimulator

TIMEOUT_DELAY = float(os.environ.get("PAYMENT_TIMEOUT_DELAY", "3.0"))

sim = PaymentSimulator(
    approve_rate=float(os.environ.get("APPROVE_RATE", "0.80")),
    decline_rate=float(os.environ.get("DECLINE_RATE", "0.15")),
    seed=int(os.environ["PAYMENT_SEED"]) if "PAYMENT_SEED" in os.environ else None,
)
app = FastAPI(title="Mock payment provider")


class ChargeIn(BaseModel):
    payment_id: str
    amount_cents: int


class ControlIn(BaseModel):
    approve_rate: float | None = None
    decline_rate: float | None = None
    force: list[str] | None = None
    reset: bool = False


@app.post("/payments")
async def charge(body: ChargeIn):
    result = sim.charge(body.payment_id, body.amount_cents)
    if result.timed_out:
        await asyncio.sleep(TIMEOUT_DELAY)  # caller times out first
        if result.status is None:
            raise HTTPException(504, "lost")
    return {"payment_id": body.payment_id, "status": result.status}


@app.get("/payments/{payment_id}")
def status(payment_id: str):
    st = sim.status(payment_id)
    if st is None:
        raise HTTPException(404, "unknown payment")
    return {"payment_id": payment_id, "status": st}


@app.post("/payments/{payment_id}/void")
def void(payment_id: str):
    return {"payment_id": payment_id, "status": sim.void(payment_id)}


def _settings() -> dict:
    return {"approve_rate": sim.approve_rate, "decline_rate": sim.decline_rate, "forced": sim.forced(),
            "timeout_delay_seconds": TIMEOUT_DELAY}


@app.get("/_control")
def control_state():
    return _settings()


@app.post("/_control")
def control(body: ControlIn):
    if body.reset:
        sim.reset()
    if body.approve_rate is not None and body.decline_rate is not None:
        if not (0 <= body.approve_rate and 0 <= body.decline_rate and body.approve_rate + body.decline_rate <= 1):
            raise HTTPException(422, "rates must be >= 0 and sum to <= 1")
        sim.configure(body.approve_rate, body.decline_rate)
    if body.force:
        try:
            sim.force(*body.force)
        except ValueError as exc:
            raise HTTPException(422, f"unknown outcome {exc}") from exc
    return _settings()


@app.get("/_ledger")
def ledger():
    return sim.ledger()


@app.get("/health")
def health():
    return {"status": "ok"}
