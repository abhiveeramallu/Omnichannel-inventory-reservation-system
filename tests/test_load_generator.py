"""Audit regression: the load generator must record a non-JSON error response
(e.g. a replica's plain-text 500, or a proxy's 503 page) as an outcome. It used
to call json.loads on it, which raised inside asyncio.gather and aborted the
whole crash-simulation run."""
from __future__ import annotations

import asyncio
import json
import random

import httpx

from harness.load_generator import RunResult, _shopper


def _run_shopper(handler) -> RunResult:
    async def go():
        result = RunResult()
        client = httpx.AsyncClient(base_url="http://replica.test", transport=httpx.MockTransport(handler))
        try:
            await _shopper(0, [client], random.Random(1), 0.0, asyncio.Semaphore(1), result)
        finally:
            await client.aclose()
        return result
    return asyncio.run(go())


def test_plain_text_500_on_reserve_is_counted_not_fatal():
    result = _run_shopper(lambda req: httpx.Response(500, text="Internal Server Error"))
    assert result.outcomes == {"HTTP_500": 1}


def test_plain_text_500_on_checkout_is_counted_not_fatal():
    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/reservations":
            return httpx.Response(201, json={"reservation_id": "r1"})
        return httpx.Response(500, text="Internal Server Error")
    assert _run_shopper(handler).outcomes == {"HTTP_500": 1}


def test_non_json_503_is_recorded_instead_of_crashing():
    result = _run_shopper(lambda req: httpx.Response(503, text="<html>upstream unavailable</html>"))
    assert result.outcomes == {"HTTP_503": 1}


def test_json_errors_still_use_their_error_code():
    body = json.dumps({"error": "OUT_OF_STOCK", "message": "x"})
    result = _run_shopper(lambda req: httpx.Response(409, text=body, headers={"content-type": "application/json"}))
    assert result.outcomes == {"OUT_OF_STOCK": 1}
