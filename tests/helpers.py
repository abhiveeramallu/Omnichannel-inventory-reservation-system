"""Call services exactly the way the HTTP routes do (through the idempotency
layer), so multi-threaded tests exercise the real write path without HTTP."""
from __future__ import annotations

import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Callable

from app.container import Container
from app.errors import DomainError


def reserve(c: Container, lines: list[tuple[str, int]], ship_to=(0.0, 0.0), key: str | None = None,
            customer: str = "cust") -> tuple[int, dict]:
    payload = {"customer_id": customer, "ship_to": {"x": ship_to[0], "y": ship_to[1]},
               "lines": [{"sku_id": s, "qty": q} for s, q in lines]}

    def op(session):
        return 201, c.reservations.reserve(session, customer, ship_to, lines)

    try:
        r = c.idempotency.run(key or str(uuid.uuid4()), "POST /reservations", payload, op, atomic=True)
        return r.status_code, r.body
    except DomainError as e:
        return e.http_status, e.to_body()


def checkout(c: Container, reservation_id: str, key: str | None = None, fault: str | None = None) -> tuple[int, dict]:
    payload = {"reservation_id": str(reservation_id)}
    try:
        r = c.idempotency.run(key or str(uuid.uuid4()), "POST /checkout", payload,
                              lambda: c.checkout.checkout(uuid.UUID(str(reservation_id)), fault=fault), atomic=False)
        return r.status_code, r.body
    except DomainError as e:
        return e.http_status, e.to_body()


def race(n: int, fn: Callable[[int], object]) -> list:
    """Run fn(i) for i in range(n) on n threads released at the same instant."""
    barrier = threading.Barrier(n)

    def go(i):
        barrier.wait()
        return fn(i)

    with ThreadPoolExecutor(max_workers=n) as pool:
        return list(pool.map(go, range(n)))
