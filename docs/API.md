# REST API reference

Source of truth: `app/api/routes.py` and `app/api/schemas.py`. FastAPI also
serves the generated OpenAPI document at `/openapi.json` and interactive docs
at `/docs` on every replica (e.g. http://localhost:8001/docs).

* Base URLs: api1 `http://localhost:8001`, api2 `http://localhost:8002`
  (Docker). Both replicas serve the identical API over one shared database; a
  request may go to either. Through the web container the same API is reachable
  at `/api/api1/...` and `/api/api2/...`.
* Every response carries **`X-Replica-Id`** (which replica answered).
* JSON everywhere. Money is integer cents. Distances are km on a synthetic
  0–10,000 grid. Timestamps are ISO-8601 strings with a UTC offset, taken from
  the database clock.
* There is **no authentication**: every endpoint, including the operator
  stock update, is open to whoever can reach the replica.

## Conventions

### Errors

Every non-2xx response has one shape:

```json
{"error": "OUT_OF_STOCK", "message": "not enough sellable stock",
 "details": {"shortfall": {"SKU-007": {"requested": 3, "available": 1}}}}
```

| HTTP | `error` | Meaning | Cached by idempotency layer |
|---|---|---|---|
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | Write without an `Idempotency-Key` (or longer than 128) | no (rejected before) |
| 404 | `NOT_FOUND` | Unknown SKU, location, reservation or order | yes, on writes |
| 409 | `OUT_OF_STOCK` | A cart line cannot be met; `details.shortfall` per SKU | yes |
| 409 | `INVENTORY_CONFLICT` | New stock level would undercut reserved units | yes |
| 409 | `RESERVATION_NOT_ACTIVE` | Checkout of a reservation that is EXPIRED / RELEASED / … and has no order | yes |
| 409 | `RESERVATION_EXPIRED` | Checkout after the reservation's expiry time | yes |
| 409 | `IDEMPOTENCY_IN_PROGRESS` | Same key still executing elsewhere; `Retry-After: 1` | **no** – retry with the same key |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Same key, different request body | yes |
| 422 | `VALIDATION_ERROR` | Body, path or query failed validation; `details.errors[]` lists `{loc, msg, type}` | no (rejected before) |
| 503 | `INVENTORY_CONTENDED` | Stock kept changing under the reservation's retries | **no** – retry with the same key |

### Idempotency (all writes)

Header: `Idempotency-Key: <1–128 chars>` — required on `POST /reservations`,
`POST /checkout` and `PUT /inventory/{sku}/{location}`.

* Keys are scoped per endpoint (`POST /reservations`, `POST /checkout`,
  `PUT /inventory/{sku}/{loc}`).
* First request with a key executes. Any later request with the same key and
  the **same body** gets the stored status and body back, byte-for-byte, with
  `Idempotent-Replayed: true` — from either replica.
* Same key, **different body** → `422 IDEMPOTENCY_KEY_REUSED`.
* Two requests with the same key at the same time: one executes, the other
  waits for it (up to `IDEMPOTENCY_WAIT_SECONDS`), then replays its answer or
  gets `409 IDEMPOTENCY_IN_PROGRESS`.
* Business errors (`OUT_OF_STOCK`, `NOT_FOUND`, …) are answers and are stored;
  only the "try again" errors in the table above are not.
* A client that timed out or lost its connection must retry with the **same**
  key (on either replica). A new key is a new request.

---

## System

### `GET /health`
Liveness. **200** `{"status": "ok", "replica": "api1"}`.

## Catalogue

### `GET /skus`
Catalogue with stock totals over all nodes.

**200** `SkuSummary[]`
```json
[{"sku_id": "SKU-001", "name": "Item 1", "price_cents": 4250, "on_hand": 31, "reserved": 2,
  "available_online": 24, "nodes_with_stock": 6}]
```
`available_online` = Σ max(0, on_hand − reserved − safety_stock).

### `GET /locations`
Fulfilment nodes. **200** `[{"id": "W1", "kind": "WAREHOUSE", "name": "...", "x_km": 120.0, "y_km": 860.5}]`
(`kind` is `WAREHOUSE` or `STORE`).

## Inventory

### `GET /inventory/{sku_id}`
Per-node stock for one SKU.

**200** `SkuInventory`
```json
{"sku_id": "SKU-001", "price_cents": 4250,
 "totals": {"on_hand": 31, "reserved": 2, "available": 29, "available_online": 24},
 "locations": [{"sku_id": "SKU-001", "location_id": "S017", "on_hand": 4, "reserved": 1,
                "safety_stock": 1, "available": 3, "available_online": 2}]}
```
**404** `NOT_FOUND`.

### `PUT /inventory/{sku_id}/{location_id}` · idempotent write
Operator stock update: set the **absolute** on-hand and safety stock of one
SKU at one node (receiving, cycle count). Creates the row if missing.

Headers: `Idempotency-Key` (required).
Body: `{"on_hand": 12, "safety_stock": 1}` — both integers ≥ 0, `safety_stock` defaults to 0.

| Status | Body |
|---|---|
| 200 | `InventoryRow` (as in `GET /inventory`) |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` |
| 404 | `NOT_FOUND` (unknown SKU or location) |
| 409 | `INVENTORY_CONFLICT` — `on_hand` below `reserved`, or reserved units would fall inside safety stock (DB CHECK constraints) |
| 422 | `VALIDATION_ERROR`, `IDEMPOTENCY_KEY_REUSED` |

## Reservations

### `POST /reservations` · idempotent write
Reserve a whole cart, all-or-nothing, for `RESERVATION_TTL_SECONDS` (300 s).
The allocation optimiser picks the nodes (fewest shipments, then least total
distance); units are held at exactly those nodes.

Headers: `Idempotency-Key` (required).

Body:
```json
{"customer_id": "cust-42",
 "ship_to": {"x": 420, "y": 380},
 "lines": [{"sku_id": "SKU-001", "qty": 2}, {"sku_id": "SKU-014", "qty": 1}]}
```
`customer_id` 1–64 chars; `ship_to.x/y` 0–10,000; 1–50 lines; `sku_id` 1–32
chars; `qty` 1–100. Repeated SKUs are summed.

**201** `Reservation`
```json
{"reservation_id": "4c1d…", "status": "ACTIVE", "customer_id": "cust-42",
 "expires_at": "2026-12-08T10:15:00.123456+00:00",
 "ship_to": {"x": 420.0, "y": 380.0},
 "lines": [{"sku_id": "SKU-001", "qty": 2}, {"sku_id": "SKU-014", "qty": 1}],
 "holds": [{"sku_id": "SKU-001", "location_id": "S017", "qty": 2},
           {"sku_id": "SKU-014", "location_id": "S017", "qty": 1}],
 "allocation": {"strategy": "branch_and_bound", "shipments": 1, "total_distance_km": 61.3,
                "search_complete": true, "expansions": 14,
                "nodes": [{"location_id": "S017", "distance_km": 61.3, "skus": {"SKU-001": 2, "SKU-014": 1}}],
                "greedy_baseline": {"shipments": 2, "total_distance_km": 140.2, "nodes": ["S017", "W3"]}}}
```

| Status | When |
|---|---|
| 201 | Reserved |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` |
| 409 | `OUT_OF_STOCK` (`details.shortfall`), `IDEMPOTENCY_IN_PROGRESS` |
| 422 | `VALIDATION_ERROR`, `IDEMPOTENCY_KEY_REUSED` |
| 503 | `INVENTORY_CONTENDED` |

Reservation status: `ACTIVE` → `CONFIRMED` (checkout started) → `CONSUMED`
(allocated to an order) or `RELEASED` (payment declined); `ACTIVE` → `EXPIRED`
(expiry sweeper, holds returned).

### `GET /reservations/{reservation_id}`
**200** `Reservation` (same shape as above, current status). **404** `NOT_FOUND`;
**422** `VALIDATION_ERROR` for a non-UUID id.

### `GET /reservations`
Most recent first.

Query: `limit` 1–200 (default 50), `customer_id` (optional), `status` (optional).

**200** `ReservationSummary[]`
```json
[{"reservation_id": "4c1d…", "customer_id": "cust-42", "status": "ACTIVE", "units": 3,
  "shipments": 1, "created_at": "…", "expires_at": "…"}]
```

## Checkout and orders

### `POST /checkout` · idempotent write
Start (or resume) the checkout saga for a reservation:
`PAYMENT_PENDING → PAID → ALLOCATED → CONFIRMED`, or `PAYMENT_DECLINED`
(holds released), or `PAYMENT_UNKNOWN` when the provider does not answer
(holds kept; a recovery worker on either replica reconciles it with the
provider and moves it to `PAID…CONFIRMED` or `PAYMENT_DECLINED`). A payment
timeout is never treated as a decline.

One order per reservation (`UNIQUE(orders.reservation_id)`): a second checkout
of the same reservation — with any key — returns the same order and never
charges twice.

Headers: `Idempotency-Key` (required).
Body: `{"reservation_id": "4c1d…"}`.

**Response body for 201 / 202 / 402** — `Order`:
```json
{"order_id": "9b2e…", "reservation_id": "4c1d…", "customer_id": "cust-42",
 "status": "CONFIRMED", "payment_status": "APPROVED", "amount_cents": 9600,
 "shipments": [{"location_id": "S017", "distance_km": 61.3,
                "lines": [{"sku_id": "SKU-001", "qty": 2}, {"sku_id": "SKU-014", "qty": 1}]}]}
```

| Status | When |
|---|---|
| 201 | `CONFIRMED` |
| 202 | Not finished — usually `PAYMENT_UNKNOWN`; poll `GET /orders/{id}` |
| 402 | `PAYMENT_DECLINED`; nothing charged, holds released, `shipments: []` |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` |
| 404 | `NOT_FOUND` (reservation) |
| 409 | `RESERVATION_EXPIRED`, `RESERVATION_NOT_ACTIVE`, `IDEMPOTENCY_IN_PROGRESS` |
| 422 | `VALIDATION_ERROR`, `IDEMPOTENCY_KEY_REUSED` |

`payment_status`: `NONE`, `APPROVED`, `DECLINED`, `UNKNOWN`, `VOIDED`
(a lost or late charge that reconciliation cancelled).

### `GET /orders/{order_id}`
**200** `Order` (current state). **404**, **422** as above.

### `GET /orders/{order_id}/events`
The persisted saga log (`order_events`), oldest first.

**200**
```json
[{"from": null, "to": "PAYMENT_PENDING", "actor": "api1", "detail": {"reservation_id": "4c1d…"}, "at": "…"},
 {"from": "PAYMENT_PENDING", "to": "PAYMENT_UNKNOWN", "actor": "api1", "detail": {"reason": "…"}, "at": "…"},
 {"from": "PAYMENT_UNKNOWN", "to": "PAID", "actor": "api2", "detail": {"reason": "…"}, "at": "…"}]
```
`actor` is the replica id that made the transition (the request handler or that
replica's recovery worker).
**404** if the order does not exist.

### `GET /orders`
Most recent first. Query: `limit` 1–200 (default 50), `customer_id`, `status` (optional).

**200** `OrderSummary[]`
```json
[{"order_id": "9b2e…", "reservation_id": "4c1d…", "customer_id": "cust-42", "status": "CONFIRMED",
  "payment_status": "APPROVED", "amount_cents": 9600, "created_at": "…", "updated_at": "…"}]
```

## Operations

### `GET /stats`
**200**
```json
{"inventory": {"on_hand": 1460, "reserved": 12, "safety_stock": 180, "available_online": 1200},
 "orders_by_status": {"CONFIRMED": 40, "PAYMENT_DECLINED": 6, "PAYMENT_UNKNOWN": 1},
 "reservations_by_status": {"ACTIVE": 2, "CONSUMED": 40, "RELEASED": 6, "EXPIRED": 3},
 "payments_by_status": {"APPROVED": 40, "DECLINED": 6, "UNKNOWN": 1},
 "confirmed_revenue_cents": 412300}
```

---

## Mock payment provider (testing only)

`harness/mock_payment_provider.py`, port 9100 (Docker) — a stand-in for a
card processor, called only by the API replicas. The web container proxies it
at `/pay` so the operations console can show its ledger and drive its
simulation controls. It is **not** part of the customer-facing API.

| Method | Path | Purpose |
|---|---|---|
| POST | `/payments` | Charge `{payment_id, amount_cents}`; idempotent on `payment_id` (= order id). May hang past the caller's timeout (simulated timeout). |
| GET | `/payments/{id}` | Status `APPROVED` / `DECLINED` / `VOIDED`; 404 if never received |
| POST | `/payments/{id}/void` | Void (used by reconciliation to cancel a late charge) |
| GET | `/_control` | Current simulation settings `{approve_rate, decline_rate, forced, timeout_delay_seconds}` |
| POST | `/_control` | `{approve_rate?, decline_rate?, force?: ["APPROVE"\|"DECLINE"\|"TIMEOUT_CHARGED"\|"TIMEOUT_LOST"], reset?}`; 422 on bad rates or outcomes |
| GET | `/_ledger` | Every payment the provider holds |
| GET | `/health` | Liveness |
