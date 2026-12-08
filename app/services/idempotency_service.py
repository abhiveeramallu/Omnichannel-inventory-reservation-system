"""Idempotency-Key handling for every write endpoint.

One row per (scope, key) in `idempotency_keys`:

  IN_PROGRESS  owner = replica executing it, locked_until = its lease
  COMPLETED    response_code + response_body stored; replays return them

Claiming is an INSERT ... ON CONFLICT DO NOTHING, so of N concurrent
requests with the same key (on any replica) exactly one becomes the owner.
The others poll until the row is COMPLETED and return the stored response,
or give up with 409 IDEMPOTENCY_IN_PROGRESS after `wait_seconds`.

If the owner crashes, its lease runs out and the next retry *steals* the key
and executes again. That is safe because:

* atomic operations (reservations, stock updates) write their result and the
  COMPLETED record in ONE transaction. Completion is
  `UPDATE ... WHERE owner = me`; if the key was stolen the update matches 0
  rows, we raise, and our whole transaction (including the reservation) rolls
  back. The owner column works as a fencing token.
* checkout is not one transaction, but it is idempotent by design (one order
  per reservation, payment keyed by order id), so a second execution resumes
  the same saga instead of creating a new one.
"""
from __future__ import annotations

import hashlib
import json
import logging
import time
import uuid
from dataclasses import dataclass
from typing import Any, Callable

from sqlalchemy import delete, select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session, sessionmaker

from app.db.models import IdempotencyKey
from app.errors import RETRYABLE_ERRORS, DomainError, IdempotencyInProgress, IdempotencyKeyReused

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class IdempotentResult:
    status_code: int
    body: Any
    replayed: bool


class _LeaseLost(Exception):
    pass


def request_hash(payload: Any) -> str:
    return hashlib.sha256(json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()


class IdempotencyService:
    def __init__(self, session_factory: sessionmaker, owner: str, lease_seconds: float, wait_seconds: float):
        self._sf = session_factory
        self._owner = owner
        self._lease = float(lease_seconds)
        self._wait = wait_seconds

    def run(self, key: str, scope: str, payload: Any, operation: Callable, atomic: bool) -> IdempotentResult:
        """atomic=True:  operation(session) -> (code, body), committed with the record.
        atomic=False: operation() -> (code, body), must itself be idempotent."""
        req_hash = request_hash(payload)
        # Unique per request (not per replica): two requests on one replica must not share a fence.
        token = f"{self._owner}:{uuid.uuid4().hex[:12]}"
        while True:
            stored = self._acquire(scope, key, req_hash, token)
            if stored is not None:
                return IdempotentResult(stored[0], stored[1], replayed=True)
            try:
                code, body = self._execute(scope, key, operation, atomic, token)
                return IdempotentResult(code, body, replayed=False)
            except _LeaseLost:
                log.warning("idempotency key %s/%s was taken over; waiting for new owner", scope, key)
                continue  # back to waiting for whoever owns it now

    # ------------------------------------------------------------------ internals

    def _execute(self, scope: str, key: str, operation: Callable, atomic: bool, token: str) -> tuple[int, Any]:
        try:
            if atomic:
                with self._sf() as s, s.begin():
                    code, body = operation(s)
                    self._complete(s, scope, key, code, body, token)
            else:
                code, body = operation()
                with self._sf() as s, s.begin():
                    self._complete(s, scope, key, code, body, token)
            return code, body
        except RETRYABLE_ERRORS:
            self._abandon(scope, key, token)
            raise
        except DomainError as err:
            # A business outcome (409 OUT_OF_STOCK, 404...) is the answer: store it.
            code, body = err.http_status, err.to_body()
            with self._sf() as s, s.begin():
                self._complete(s, scope, key, code, body, token)
            return code, body
        except _LeaseLost:
            raise
        except Exception:
            self._abandon(scope, key, token)  # unexpected failure: let a retry run it again
            raise

    def _acquire(self, scope: str, key: str, req_hash: str, token: str) -> tuple[int, Any] | None:
        """Returns None once we own the key, or the stored (code, body)."""
        deadline = time.monotonic() + self._wait
        delay = 0.01
        while True:
            with self._sf() as s, s.begin():
                inserted = s.execute(
                    insert(IdempotencyKey)
                    .values(scope=scope, key=key, request_hash=req_hash, status="IN_PROGRESS",
                            owner=token, locked_until=self._lease_expr())
                    .on_conflict_do_nothing()
                    .returning(IdempotencyKey.key)
                ).first()
                if inserted:
                    return None
                row = s.execute(
                    select(IdempotencyKey, (IdempotencyKey.locked_until <= text("now()")).label("stale"))
                    .where(IdempotencyKey.scope == scope, IdempotencyKey.key == key)
                ).first()
                if row is not None:
                    rec, stale = row
                    if rec.request_hash != req_hash:
                        raise IdempotencyKeyReused("Idempotency-Key was already used with a different request")
                    if rec.status == "COMPLETED":
                        return rec.response_code, rec.response_body
                    if stale and self._steal(s, scope, key, token):
                        return None
            if time.monotonic() > deadline:
                raise IdempotencyInProgress("original request with this key is still running; retry later")
            time.sleep(delay)
            delay = min(delay * 2, 0.2)

    def _steal(self, s: Session, scope: str, key: str, token: str) -> bool:
        return bool(
            s.execute(
                update(IdempotencyKey)
                .where(IdempotencyKey.scope == scope, IdempotencyKey.key == key,
                       IdempotencyKey.status == "IN_PROGRESS", IdempotencyKey.locked_until <= text("now()"))
                .values(owner=token, locked_until=self._lease_expr())
            ).rowcount
        )

    def _complete(self, s: Session, scope: str, key: str, code: int, body: Any, token: str) -> None:
        done = s.execute(
            update(IdempotencyKey)
            .where(IdempotencyKey.scope == scope, IdempotencyKey.key == key,
                   IdempotencyKey.status == "IN_PROGRESS", IdempotencyKey.owner == token)
            .values(status="COMPLETED", response_code=code, response_body=body)
        ).rowcount
        if not done:
            raise _LeaseLost()  # fenced off: roll back whatever this transaction did

    def _abandon(self, scope: str, key: str, token: str) -> None:
        with self._sf() as s, s.begin():
            s.execute(
                delete(IdempotencyKey).where(
                    IdempotencyKey.scope == scope, IdempotencyKey.key == key,
                    IdempotencyKey.status == "IN_PROGRESS", IdempotencyKey.owner == token)
            )

    def _lease_expr(self):
        return text(f"now() + interval '{self._lease} seconds'")
