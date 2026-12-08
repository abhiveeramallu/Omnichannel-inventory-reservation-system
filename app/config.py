"""Runtime settings, read once from environment variables.

Every timing knob lives here so tests and the harness can shrink them
(e.g. a 2-second saga lease) without touching business code.
"""
from __future__ import annotations

import os
import socket
from dataclasses import dataclass, field


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default)


@dataclass(frozen=True)
class Settings:
    database_url: str = field(
        default_factory=lambda: _env(
            "DATABASE_URL", "postgresql+psycopg://postgres@localhost:54329/inventory"
        )
    )
    replica_id: str = field(default_factory=lambda: _env("REPLICA_ID", socket.gethostname()))

    # Reservations
    reservation_ttl_seconds: int = field(
        default_factory=lambda: int(_env("RESERVATION_TTL_SECONDS", "300"))
    )
    reserve_max_attempts: int = 10

    # Payments
    payment_provider_url: str = field(
        default_factory=lambda: _env("PAYMENT_PROVIDER_URL", "http://localhost:9100")
    )
    payment_timeout_seconds: float = field(
        default_factory=lambda: float(_env("PAYMENT_TIMEOUT_SECONDS", "1.0"))
    )

    # Saga / recovery
    saga_lease_seconds: float = field(
        default_factory=lambda: float(_env("SAGA_LEASE_SECONDS", "15"))
    )
    reconcile_delay_seconds: float = field(
        default_factory=lambda: float(_env("RECONCILE_DELAY_SECONDS", "2"))
    )

    # Idempotency
    idempotency_lease_seconds: float = field(
        default_factory=lambda: float(_env("IDEMPOTENCY_LEASE_SECONDS", "30"))
    )
    idempotency_wait_seconds: float = field(
        default_factory=lambda: float(_env("IDEMPOTENCY_WAIT_SECONDS", "10"))
    )

    # Allocation search bound
    allocation_max_expansions: int = field(
        default_factory=lambda: int(_env("ALLOCATION_MAX_EXPANSIONS", "20000"))
    )

    # Background workers
    workers_enabled: bool = field(
        default_factory=lambda: _env("WORKERS_ENABLED", "true").lower() == "true"
    )
    worker_interval_seconds: float = field(
        default_factory=lambda: float(_env("WORKER_INTERVAL_SECONDS", "1.0"))
    )

    # Fault injection (kill -9 self at a named saga step). Never enable in production.
    fault_injection_enabled: bool = field(
        default_factory=lambda: _env("FAULT_INJECTION_ENABLED", "false").lower() == "true"
    )

    db_pool_size: int = field(default_factory=lambda: int(_env("DB_POOL_SIZE", "20")))
    db_max_overflow: int = field(default_factory=lambda: int(_env("DB_MAX_OVERFLOW", "20")))
