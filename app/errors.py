"""Business errors. Each maps to one HTTP status and a stable error code.

Services raise these; the API layer turns them into JSON. Because they are
deterministic outcomes of the request, the idempotency layer stores them and
replays them like successful responses.
"""
from __future__ import annotations


class DomainError(Exception):
    http_status = 400
    code = "BAD_REQUEST"

    def __init__(self, message: str, **details):
        super().__init__(message)
        self.message = message
        self.details = details

    def to_body(self) -> dict:
        body = {"error": self.code, "message": self.message}
        if self.details:
            body["details"] = self.details
        return body


class NotFound(DomainError):
    http_status = 404
    code = "NOT_FOUND"


class InvalidRequest(DomainError):
    http_status = 400
    code = "INVALID_REQUEST"


class OutOfStock(DomainError):
    http_status = 409
    code = "OUT_OF_STOCK"


class InventoryContended(DomainError):
    """Stock looked available on every attempt but kept being taken by others.
    Not stored by the idempotency layer (retryable)."""

    http_status = 503
    code = "INVENTORY_CONTENDED"


class ReservationNotActive(DomainError):
    http_status = 409
    code = "RESERVATION_NOT_ACTIVE"


class ReservationExpired(DomainError):
    http_status = 409
    code = "RESERVATION_EXPIRED"


class InventoryConflict(DomainError):
    http_status = 409
    code = "INVENTORY_CONFLICT"


class IdempotencyKeyMissing(DomainError):
    http_status = 400
    code = "IDEMPOTENCY_KEY_REQUIRED"


class IdempotencyKeyReused(DomainError):
    http_status = 422
    code = "IDEMPOTENCY_KEY_REUSED"


class IdempotencyInProgress(DomainError):
    http_status = 409
    code = "IDEMPOTENCY_IN_PROGRESS"


# Errors that describe the world at request time and may succeed on retry are
# not cached by the idempotency layer.
RETRYABLE_ERRORS = (InventoryContended, IdempotencyInProgress)
