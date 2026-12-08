"""Builds the object graph once per process (one per replica)."""
from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.engine import Engine
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.db.session import make_engine, make_session_factory
from app.services.checkout_orchestrator import CheckoutOrchestrator
from app.services.idempotency_service import IdempotencyService
from app.services.payments.provider import HttpPaymentProvider, PaymentProvider
from app.services.reservation_service import ReservationService


@dataclass
class Container:
    settings: Settings
    engine: Engine
    session_factory: sessionmaker
    payments: PaymentProvider
    idempotency: IdempotencyService
    reservations: ReservationService
    checkout: CheckoutOrchestrator

    @classmethod
    def build(cls, settings: Settings, payments: PaymentProvider | None = None) -> "Container":
        engine = make_engine(settings)
        sf = make_session_factory(engine)
        payments = payments or HttpPaymentProvider(settings.payment_provider_url, settings.payment_timeout_seconds)
        return cls(
            settings=settings,
            engine=engine,
            session_factory=sf,
            payments=payments,
            idempotency=IdempotencyService(
                sf, settings.replica_id[:40], settings.idempotency_lease_seconds, settings.idempotency_wait_seconds
            ),
            reservations=ReservationService(settings),
            checkout=CheckoutOrchestrator(sf, payments, settings),
        )
