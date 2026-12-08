# Implementation plan: full-stack storefront and operations console

Status of the repository at the start of this work (commit `f89882c`), what is
missing against the target, and the order in which the gaps are closed. The
reservation algorithm, row-level concurrency control, payment saga,
idempotency layer, crash recovery and allocation optimiser are **not** changed
by any phase below.

## 1. What exists today

### Backend (FastAPI, `app/`)

| Layer | Files | Notes |
|---|---|---|
| HTTP | `app/api/routes.py`, `app/api/schemas.py` | Thin handlers. Writes go through `IdempotencyService.run`. Request bodies have Pydantic models; **responses are plain dicts with no declared schema**. |
| Services | `reservation_service.py`, `checkout_orchestrator.py`, `allocation_engine.py`, `idempotency_service.py`, `inventory_service.py`, `catalog_service.py`, `payments/` | Business logic. `catalog_service` holds the read-only dashboard queries. |
| Data | `app/db/models.py`, `repositories.py`, `session.py`, `alembic/versions/0001_initial_schema.py` | Conditional `UPDATE … WHERE on_hand - reserved - safety_stock >= q`, sorted row locks, DB CHECK constraints, `UNIQUE(orders.reservation_id)`. |
| Workers | `app/workers.py` | Expiry sweeper and saga recovery on every replica (`FOR UPDATE SKIP LOCKED`). |
| Errors | `app/errors.py`, handler in `app/main.py` | Domain errors → `{"error", "message", "details?"}`. **Request-validation errors still use FastAPI's default `{"detail": [...]}` shape**, so clients see two error formats. |

Existing endpoints: `GET /health`, `/skus`, `/stats`, `/locations`,
`/inventory/{sku}`, `PUT /inventory/{sku}/{loc}`, `POST /reservations`,
`GET /reservations`, `/reservations/{id}`, `POST /checkout`, `GET /orders`,
`/orders/{id}`, `/orders/{id}/events`. Mock provider (`harness/mock_payment_provider.py`):
`POST /payments`, `GET /payments/{id}`, `POST /payments/{id}/void`,
`GET|POST /_control`, `GET /_ledger`, `GET /health`.

Catalogue data really holds only **SKU id, name and price** (`skus` table).
There are no categories, descriptions or images; the storefront must not
invent them. There is **no authentication** anywhere in the system.

### Frontend (`frontend/`, React 19 + TypeScript + Vite)

One operator console (hash router) with Overview, Shop & reserve,
Reservations, Orders, Inventory, Payments and Concurrency Lab pages. A single
`api.ts` does routing (round-robin / pinned), failover with the same
Idempotency-Key and a request log, but pages build URL paths themselves and
there is no request timeout. Payment-outcome forcing (a test control of the
mock provider) sits inside the checkout box, i.e. next to a customer action.
Only `format.test.ts` exists as a test.

### Infrastructure

`docker-compose.yml`: postgres → migrate → seed (`--if-empty`) → provider →
api1/api2 → web (nginx serving the built UI and proxying `/api/api1`,
`/api/api2`, `/pay`). Postgres is published on host port 5433 on all
interfaces. The web port is hard-coded to 8080.

## 2. Gaps against the target

| Area | Gap | Decision |
|---|---|---|
| Customer experience | No storefront: no catalogue search/sort, no cart, no shipping step, no customer order tracking. | Build a separate **Storefront** (`#/shop/…`) next to the **Operations** console (`#/ops/…`). |
| Separation of concerns | Pages call `api("GET", "/path")` directly. | `src/api/client.ts` (transport) + `src/api/services.ts` (typed endpoint functions). Pages and hooks only call services. |
| Client robustness | No timeout; retry-key handling is per page. | Timeout via `AbortController`; timeout counts as "unreachable" and fails over with the **same** key. Storefront keeps one key per logical request until it gets a definitive answer. |
| Error contract | Validation errors use a different shape. | Add a `RequestValidationError` handler returning `{"error": "VALIDATION_ERROR", "message", "details": {"errors": [...]}}`, still HTTP 422. |
| Response schemas | Undeclared. | Pydantic response models for every endpoint; reads use `response_model`, writes document theirs in `responses=` (their bodies are replayed byte-for-byte from the idempotency table, so they are not re-serialised). |
| Customer lookups | Lists cannot be filtered. | Optional `customer_id` and `status` filters on `GET /orders` and `GET /reservations` (read-only, backwards compatible). |
| Payments dashboard | No payment-status totals. | `GET /stats` gains `payments_by_status` (additive field). |
| Inventory edits | No confirmation step. | Confirmation dialog showing old → new values before the `PUT`. |
| Mock payment controls | Mixed into checkout. | Moved to Operations → Payments, labelled *simulation / testing only*. Storefront checkout never touches `/pay`. |
| Concurrency lab | Exists; shows replica/status/ms per request. | Keep; add reservation/order id and stock before/after columns where missing. Requests stay real concurrent HTTP calls. |
| Tests | Frontend barely tested; no end-to-end flow test. | Vitest + Testing Library (jsdom) for client, cart, components and flows; a backend HTTP end-to-end test of customer → operator; a live end-to-end test of the frontend service layer against the running replicas. |
| Docs | No API reference. | `docs/API.md` derived from the routes; README updated. |
| Docker | 8080 is taken on some hosts (e.g. macOS Apache); Postgres published on all interfaces. | `WEB_PORT` override (default 8080); Postgres bound to `127.0.0.1:5433` only, so the harness still reaches it from the host but other machines and the browser-facing proxy do not. |

## 3. Deliberately not done

* **No `/api/v1` prefix.** The harness, the tests, nginx and the load
  generator all use the current paths; a prefix would add a second contract
  without fixing anything. Revisit only with a real versioning need.
* **No authentication.** None exists, and inventing one is out of scope. The
  operations console is therefore not access-controlled; this is documented as
  a limitation rather than hidden.
* **No product categories, images or descriptions.** Not in the data model.
  The storefront shows a consistent generated placeholder per SKU.
* **No refunds or payment retries after a decline.** The backend has neither.

## 4. Phases

1. **Audit and plan** — this document.
2. **API contract** — `docs/API.md` from the actual routes.
3. **Backend additions** — validation-error handler, response schemas,
   list filters, `payments_by_status`, tests for each.
4. **Frontend** — client/services split, storefront (catalogue, cart,
   shipping, reservation, checkout, tracking, my orders), operations console
   (existing pages moved under `#/ops`, inventory confirmation, simulation
   labelling).
5. **Integration** — run both replicas and the provider locally; exercise
   every flow in a browser, including failover with one replica down.
6. **Tests, Docker, docs** — full pytest suite, Vitest suite, production
   build, `docker compose up --build -d`, README.

Each phase lists changed files and test results in the final report.
