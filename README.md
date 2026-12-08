# Omnichannel Inventory Reservation & Allocation (Aptos P1)

Reserve → pay → allocate → confirm, for 5 warehouses + 200 stores, on **two replicas of one Postgres**, with zero oversell, payment-timeout reconciliation, idempotency keys, crash recovery after `kill -9`, and a branch-and-bound fulfilment optimiser.

It ships as a full-stack application: a **customer storefront** and an **operations console** (React + TypeScript) on top of the REST API.

* Design doc (2 pages): [DESIGN.md](DESIGN.md), also as [DESIGN.pdf](DESIGN.pdf); long form with the allocation algorithm and all trade-offs: [docs/DESIGN_DETAILS.md](docs/DESIGN_DETAILS.md)
* REST API reference: [docs/API.md](docs/API.md) (also `/docs` on each replica)
* How the web application was planned: [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md)

## Architecture
### Components and deployment (`docker compose up`)
```mermaid
flowchart LR
    subgraph Browser
        SF["Storefront<br/>#/shop"]
        OPS["Operations console<br/>#/ops"]
        CL["api/client.ts<br/>timeout · failover · same Idempotency-Key"]
        SF --> CL
        OPS --> CL
    end

    subgraph web["web · nginx :8080"]
        STATIC["static React build"]
        P1["/api/api1/*"]
        P2["/api/api2/*"]
        PP["/pay/*"]
    end

    subgraph api1["api1 · FastAPI :8001"]
        R1["routes + IdempotencyService"]
        S1["ReservationService<br/>AllocationEngine (B&B)<br/>CheckoutOrchestrator (saga)"]
        W1["workers: expiry sweeper,<br/>saga recovery / reconciler"]
        R1 --> S1
    end

    subgraph api2["api2 · FastAPI :8002 (identical)"]
        R2["routes + IdempotencyService"]
        S2["same services"]
        W2["same workers"]
        R2 --> S2
    end

    PG[("PostgreSQL 16<br/>single source of truth<br/>127.0.0.1:5433")]
    PAY["payment-provider (mock) :9100<br/>idempotent by payment id"]
    MIG["migrate (alembic) → seed<br/>one-shot jobs"]
    H["harness/ (outside the app)<br/>load generator · crash sim ·<br/>invariant checker · benchmark"]

    CL --> STATIC
    CL --> P1 & P2 & PP
    P1 --> R1
    P2 --> R2
    PP --> PAY
    api1 --> PG
    api2 --> PG
    api1 -- "charge / status / void<br/>1 s timeout" --> PAY
    api2 --> PAY
    MIG --> PG
    H -. "HTTP to both replicas;<br/>invariant SQL on Postgres" .-> api1 & api2
```
Both replicas are stateless and run the same code and the same background workers. They never talk to each other. All coordination goes through Postgres: conditional row updates, row locks, `SKIP LOCKED` claims and leases.

### Checkout, including a payment timeout
```mermaid
sequenceDiagram
    autonumber
    participant C as Client (UI)
    participant A1 as api1
    participant A2 as api2
    participant DB as PostgreSQL
    participant P as Payment provider

    C->>A1: POST /reservations (Idempotency-Key K1)
    A1->>DB: claim K1 (INSERT … ON CONFLICT)
    A1->>A1: plan nodes (branch-and-bound, ≤ 50 ms)
    A1->>DB: UPDATE inventory SET reserved += q WHERE available ≥ q (per hold, sorted)
    A1-->>C: 201 reservation (expires_at = now + 5 min)

    C->>A1: POST /checkout (Idempotency-Key K2)
    A1-->>C: no answer (replica killed)
    C->>A2: same request, same K2
    A2->>DB: K2 still IN_PROGRESS → wait for its lease to lapse, take over, resume the same saga
    A2->>DB: order PAYMENT_PENDING, CAS payment_attempts 0 → 1
    A2->>P: POST /payments (id = order id)
    P--xA2: timeout
    A2->>DB: order → PAYMENT_UNKNOWN (stock stays held)
    A2-->>C: 202 PAYMENT_UNKNOWN
    loop reconciler on any replica
        A1->>P: GET /payments/{order id}
        alt APPROVED
            A1->>DB: PAID → ALLOCATED → CONFIRMED (holds become sales)
        else DECLINED / no record (void tombstone written)
            A1->>DB: PAYMENT_DECLINED, holds released
        end
    end
    C->>A1: GET /orders/{id} (poll) → CONFIRMED
```

### State machines
Reservation:
```mermaid
stateDiagram-v2
    direction LR
    [*] --> ACTIVE: holds taken
    ACTIVE --> EXPIRED: TTL passed, sweeper releases holds
    ACTIVE --> CONFIRMED: checkout creates the order
    CONFIRMED --> RELEASED: payment declined or voided
    CONFIRMED --> CONSUMED: order allocated
```
Order (the saga state lives in `orders.status`):
```mermaid
stateDiagram-v2
    direction LR
    [*] --> PAYMENT_PENDING
    PAYMENT_PENDING --> PAID: approved
    PAYMENT_PENDING --> PAYMENT_DECLINED: declined, compensate
    PAYMENT_PENDING --> PAYMENT_UNKNOWN: timeout, error or crash mid-charge
    PAYMENT_UNKNOWN --> PAID: reconcile finds APPROVED
    PAYMENT_UNKNOWN --> PAYMENT_DECLINED: reconcile finds DECLINED, or voids
    PAID --> ALLOCATED: reserved becomes sold at the held nodes
    ALLOCATED --> CONFIRMED
```

### Data model
```mermaid
erDiagram
    LOCATIONS ||--o{ INVENTORY : stocks
    SKUS ||--o{ INVENTORY : "stocked as"
    RESERVATIONS ||--|{ RESERVATION_LINES : "holds (sku, node, qty)"
    RESERVATIONS ||--o| ORDERS : "UNIQUE reservation_id"
    ORDERS ||--o{ ORDER_EVENTS : "saga log"
    ORDERS ||--o{ ALLOCATIONS : "sales ledger"
    LOCATIONS ||--o{ ALLOCATIONS : ships
    LOCATIONS ||--o{ RESERVATION_LINES : "held at"

    INVENTORY {
        string sku_id PK
        string location_id PK
        int on_hand
        int reserved "CHECK reserved <= on_hand"
        int safety_stock "CHECK never reserved into"
    }
    RESERVATIONS {
        uuid id PK
        string customer_id
        string status "ACTIVE CONFIRMED CONSUMED RELEASED EXPIRED"
        jsonb allocation_plan "why these nodes"
        timestamptz expires_at "partial index WHERE ACTIVE"
    }
    ORDERS {
        uuid id PK
        uuid reservation_id UK
        string status "saga state"
        string payment_status
        int payment_attempts "CAS 0 to 1 before charging"
        string lease_owner
        timestamptz lease_until
    }
    IDEMPOTENCY_KEYS {
        string scope PK
        string key PK
        string request_hash
        string status "IN_PROGRESS COMPLETED"
        string owner "fencing token"
        timestamptz locked_until
        int response_code
    }
```
`idempotency_keys` stands alone: it stores the exact response of every write (`POST /reservations`, `POST /checkout`, `PUT` stock) so a retry with the same key gets the same bytes back.

### Layers
| Layer | Where | Responsibility |
|---|---|---|
| Frontend | `frontend/src` | `api/client.ts` transport (timeouts, failover with the same Idempotency-Key, request log) · `api/services.ts` one typed function per endpoint · `store/` cart and checkout session · `hooks.ts` loading/polling · `storefront/` and `ops/` pages · `components/` shared UI |
| REST API | `app/api` | thin handlers, Pydantic request/response schemas, idempotency wrapper on writes, one error envelope `{error, message, details?}` |
| Services | `app/services` | reservation (conditional row updates), allocation optimiser, checkout saga, idempotency, catalogue/stats reads |
| Data | `app/db`, `alembic/` | models, repositories, migrations; PostgreSQL is the source of truth |
| Workers | `app/workers.py` | expiry sweeper and saga recovery on every replica |

The browser only talks to nginx; it never reaches Postgres or service code.

## Web application
**Storefront** (`/#/shop`): catalogue with live online availability, search and price sort → cart (quantity checks against what is sellable online) → shipping details (customer ID and delivery point, validated like the API) → **Reserve** (shows the reservation ID, a countdown to the server's `expires_at`, what is held at which warehouse/store, the number of shipments and why) → **Place order** → order tracking (status steps, payment status, shipments, event history; polls until the order is final).

* `OUT_OF_STOCK` names the short items; nothing is retried behind the customer's back.
* A reservation or payment request that gets no answer keeps its Idempotency-Key, so **Retry** can never reserve or charge twice. A changed cart is a new request with a new key.
* `PAYMENT_UNKNOWN` is shown as "verifying your payment", never as paid; the page follows the reconciler to `CONFIRMED` or `PAYMENT_DECLINED`.
* A decline shows the real order and reservation state (`PAYMENT_DECLINED`, `RELEASED`) and keeps the cart.

**Operations console** (`/#/ops`): Overview (stock totals, orders / reservations / payments by status, confirmed revenue, replica health) · Inventory (per-node on hand, reserved, safety, online; stock edits behind a confirmation dialog) · Reservations and Orders (filters by status and customer; detail pages with allocation reasoning and the saga log) · Payments (provider ledger, per-order reconciliation, and the mock provider's *test-only* controls to force declines and timeouts) · Concurrency lab (last-unit race, same-key storm, duplicate-checkout storm: real parallel HTTP requests alternated across both replicas, with per-request replica, status, latency, ids, replay flag, stock before/after and a pass/fail verdict).

A routing switch (both replicas / api1 only / api2 only, failover on/off) and a request log let you watch failover and idempotent replays.

| Storefront | Order tracking | Operations |
|---|---|---|
| ![Catalogue](docs/screenshots/storefront-catalogue.jpg) | ![Order tracking after a reconciled payment timeout](docs/screenshots/order-tracking.jpg) | ![Operations overview](docs/screenshots/ops-overview.jpg) |

The mock payment provider keeps its ledger **in memory**: after it restarts, older confirmed orders are no longer in its ledger and the Payments page says so.

## Quick start (Docker)
Host ports **8080** (web), **8001**, **8002**, **9100** and **127.0.0.1:5433** (Postgres) must be free.
```bash
docker compose up --build -d
docker compose ps          # web, api1, api2, payment-provider, postgres healthy; migrate and seed "Exited (0)"
open http://localhost:8080 # storefront; operations console at http://localhost:8080/#/ops
```
If 8080 is taken (macOS ships an Apache that may hold it): `WEB_PORT=8081 docker compose up --build -d`.

Startup order (enforced by `depends_on`): Postgres healthy (TCP probe) → `migrate` (`alembic upgrade head`) exits 0 → `seed` exits 0 → `payment-provider` healthy → **api1 on :8001** and **api2 on :8002**, both on the same database → **web on :8080**.

* Data is kept in the named volume `pgdata`. `docker compose down` keeps it, and the next `up` skips seeding. `docker compose down -v` resets everything.
* To check invariants after your own traffic, copy the seed baseline out: `docker compose cp seed:/app/harness/out/baseline.json harness/out/`.

Full test suite inside the compose network (uses its own `inventory_test` database):
```bash
docker compose --profile test run --rm --build tests
```

## Local development (no Docker)
Needs Python 3.11+ and a Postgres 14+ you can reach.
```bash
python3.11 -m venv .venv && .venv/bin/pip install -r requirements.txt
createdb -h localhost -U postgres inventory && createdb -h localhost -U postgres inventory_test
export DATABASE_URL=postgresql+psycopg://postgres@localhost:5432/inventory      # adjust
export TEST_DATABASE_URL=postgresql+psycopg://postgres@localhost:5432/inventory_test
.venv/bin/alembic upgrade head
.venv/bin/python -m harness.data_generator
.venv/bin/pytest                         # ~30 s; spawns real replica processes for the crash tests
```
Run the whole thing locally (provider on 19100, replicas on 18101/18102, UI dev server with proxy on 5173):
```bash
(cd frontend && npm ci)
scripts/run_local.sh                     # http://localhost:5173
```
Frontend checks:
```bash
cd frontend
npm run typecheck && npm test            # unit, component and flow tests (jsdom, HTTP faked)
npm run test:e2e                         # live: drives the real replicas through the UI's service layer
npm run build                            # production bundle in dist/
```
`test:e2e` defaults to the `run_local.sh` ports; against Docker: `E2E_API1=http://localhost:8001 E2E_API2=http://localhost:8002 E2E_PAY=http://localhost:9100 npm run test:e2e`.

## API
Full contract, with bodies, status codes and idempotency rules: **[docs/API.md](docs/API.md)**. Every write requires an `Idempotency-Key` header. A replay returns the stored status and body (byte-identical) with `Idempotent-Replayed: true`. Every error is `{"error", "message", "details?"}`, including request validation (422 `VALIDATION_ERROR`).

| method | path | result |
|---|---|---|
| POST | `/reservations` | 201 reservation (5-min hold) · 409 `OUT_OF_STOCK` (`details.shortfall`) · 503 `INVENTORY_CONTENDED` (retry, same key) |
| GET | `/reservations`, `/reservations/{id}` | recent list (`limit`, `customer_id`, `status`); one reservation with holds and `allocation` (why these nodes; greedy baseline) |
| POST | `/checkout` | 201 `CONFIRMED` · 402 `PAYMENT_DECLINED` · 202 `PAYMENT_UNKNOWN` (being reconciled) · 409 expired/not active |
| GET | `/orders`, `/orders/{id}` | recent list (`limit`, `customer_id`, `status`); order status, payment status, shipments |
| GET | `/orders/{id}/events` | the persisted saga log (which replica did each step, and why) |
| GET | `/skus`, `/locations` | catalogue with stock totals; nodes and coordinates |
| GET | `/inventory/{sku}` | per-node on_hand, reserved, safety_stock, available, available_online |
| PUT | `/inventory/{sku}/{location}` | set on_hand / safety_stock (operator) |
| GET | `/stats`, `/health` | totals by status, confirmed revenue; liveness |

```bash
curl -s -X POST localhost:8001/reservations -H 'Idempotency-Key: cart-1' -H 'Content-Type: application/json' \
  -d '{"customer_id":"c1","ship_to":{"x":420,"y":510},"lines":[{"sku_id":"SKU-001","qty":1},{"sku_id":"SKU-002","qty":1}]}'
# -> {"reservation_id":"…","status":"ACTIVE","expires_at":"…","holds":[…],"allocation":{"shipments":1,…,"greedy_baseline":{…}}}

curl -s -X POST localhost:8002/checkout -H 'Idempotency-Key: chk-1' -H 'Content-Type: application/json' \
  -d '{"reservation_id":"<id from above>"}'
# -> 201 {"status":"CONFIRMED","payment_status":"APPROVED","shipments":[…]}   (or 402 / 202)

curl -s localhost:8001/orders/<order_id>/events
```

## Harness (`harness/`, separate from the app)
| file | purpose |
|---|---|
| `data_generator.py` | 205 locations, 50 SKUs, ~1,200 sellable units; writes `harness/out/baseline.json` |
| `mock_payment_provider.py` | separate HTTP service: 80% approve / 15% decline / 5% timeout (half charged, half lost); idempotent; `/void`; `/_ledger` |
| `load_generator.py` | N concurrent shoppers over both replicas; client failover with the same key; replays 500 keys |
| `invariant_checker.py` | I1–I7 (see below); exits 1 on any violation |
| `crash_simulation.py` | the whole Definition-of-Done run, including `kill -9` of a replica mid-run |
| `allocation_benchmark.py` | split-shipment test set: optimiser vs greedy baseline |
| `cluster.py` | launches provider + two replicas as local processes (used by the tests and `--local`) |

The harness runs on the host, so it needs the venv from "Local development" (`pip install -r requirements.txt`).
**`crash_simulation` truncates and reseeds the database it points at.** It takes ~7 minutes, because it waits for the real 5-minute hold TTL.
```bash
# Against docker compose (run from the repo root, with the stack up):
export DATABASE_URL=postgresql+psycopg://postgres:postgres@localhost:5433/inventory
.venv/bin/python -m harness.crash_simulation --kill-cmd "docker compose kill -s SIGKILL api1" \
                                             --restart-cmd "docker compose start api1"
# Fully local, no Docker (spawns provider + replicas itself; --ttl 20 for a ~1 minute run):
.venv/bin/python -m harness.crash_simulation --local
.venv/bin/python -m harness.allocation_benchmark --orders 1000
```

Invariants checked for every (SKU, node): **I1** sold + reserved + available = initial (sold comes from the allocations ledger) · **I2** reserved counter = live holds · **I3** online sales never touch safety stock · **I4** nothing negative · **I5** every confirmed order's allocations equal its holds · **I6** approved payments at the provider = confirmed orders, to the cent · **I7** (after settling) no unfinished sagas and 0 reserved.

## Requirements checklist (P1 brief)
| Requirement | Status | Evidence |
|---|---|---|
| **L1** reservation expiry (5 min, no API call) | Done | `test_expiry.py`; reserved stock back to 0 after ~300 s in every crash run |
| **L1** zero oversell on two replicas, no global lock | Done | conditional `UPDATE` per `(sku, node)` + CHECK constraints; `test_last_unit_race_*`; mutation check (remove the guard → 3 tests fail) |
| **L1** saga compensation on decline | Done | `test_decline_releases_reservation_and_restores_stock`; storefront decline walkthrough |
| **L1** idempotency on every write | Done | `POST /reservations`, `POST /checkout`, `PUT /inventory/…` all require `Idempotency-Key`; `test_idempotency.py` |
| **L2** payment timeout → unknown → reconcile | Done | `PAYMENT_UNKNOWN` + status / void reconciler; `test_checkout_saga.py`, `test_payment_responses.py` |
| **L2** allocation beats greedy | Done | split rate 7.5% vs greedy 92.3% (1,000 orders); brute-force optimality tests |
| **L2** `kill -9` recovery, nothing leaked | Done | leases + `SKIP LOCKED` recovery; `test_crash_recovery.py`; Docker SIGKILL run |
| **L3** allocation explanation API | Done | every reservation returns `allocation` (chosen nodes, why, `greedy_baseline`, `search_complete`); shown in the UI |
| **L3** hot-SKU sharded counters with measured gain | **Not done** | contention is bounded retries then `503 INVENTORY_CONTENDED`; first item under "With another week" |
| DoD: 5,000 checkouts, invariants hold | Done | `harness/out/full_run_ttl300.log`, `audit_crash_run.log`, `docker_crash_run.log`: I1–I7 PASS |
| DoD: 500 replayed keys | Done | 0 mismatches, 0 new orders / reservations |
| DoD: kill a replica mid-run, reserved = 0 within 6 min | Done | 296–301 s after the run |
| DoD: split rate below greedy | Done | see L2 |
| Design doc, 1–2 pages (assumptions, components, data model, consistency, failures, left out) | Done | [DESIGN.md](DESIGN.md) / [DESIGN.pdf](DESIGN.pdf), 2 A4 pages |
| Tests on the hard core | Done | 88 backend tests (10 required scenarios mapped below), 45 frontend tests, live e2e |
| `docker compose up` starts everything | Done | migrate → seed → provider → api1/api2 → web |
| Harness kept separate | Done | `harness/` (not imported by `app/`) |

## Verified results
### Full-stack application (storefront, operations console, API additions)
* **Backend:** 88 pytest tests pass locally, including the new API-contract tests (validation-error envelope, list filters, `payments_by_status`, response schemas, OpenAPI headers) and `tests/test_end_to_end_api.py` (customer → operator over HTTP on two replicas: approve, decline, payment timeout reconciled by the other replica).
* **Frontend:** typecheck clean; 45 Vitest tests (navigation across every route, API client failover / timeout / same-key retries, cart and key handling, loading / error / empty states, catalogue, cart, reserve and checkout flows, order tracking polling); production build 94 kB gzip.
* **Live end-to-end** (`npm run test:e2e`, the UI's service layer against real replicas, provider and Postgres): 3/3 pass against `scripts/run_local.sh` and against the Docker stack.
* **Browser walkthrough** (local and Docker): browse / search / sort → cart validation → reserve (single shipment chosen over greedy's two) → forced `TIMEOUT_CHARGED` shown as "verifying" then reconciled to `CONFIRMED` → forced decline shows `PAYMENT_DECLINED` / `RELEASED` with the cart kept → operator sees the orders, revenue and on-hand change → confirmed stock edit → Concurrency lab duplicate-checkout storm PASS (8 checkouts, 1 order, 1 charge).
* **Failover in Docker:** with `docker compose kill -s SIGKILL api1`, the storefront still loaded, reserved and checked out; the request log shows nginx's 502 from api1 followed by the same Idempotency-Key answered by api2.
* **Docker:** `WEB_PORT=8081 docker compose up --build -d` (8080 is held by the macOS Apache on the test machine): all services healthy, `seed` skipped on the existing volume, Postgres published on 127.0.0.1 only, OpenAPI lists all 12 paths.
* `docker compose --profile test run --rm --build tests`: **88 passed** inside the compose network.

### Core system
Docker (Colima, Docker Engine 29, linux/arm64, macOS host), from a clean `docker compose down -v`:
* `docker compose up --build -d`: all services come up in order. `migrate` logs `Running upgrade -> 0001`. `seed` loads 205 locations / 50 SKUs / 1,181 sellable units. Both replicas become healthy, reach `payment-provider:9100`, and hold connections to the same database (a reservation made on api1 is read and checked out on api2).
* Seed-once: re-running `up` and `down` + `up` both log `database already seeded; skipping`, and data survives.
* `docker compose --profile test run --rm tests`: **48 passed**, three consecutive runs (the suite before the engineering audit; the 28 audit regression tests were run locally only, see below).
* Crash simulation against the stack (`harness/out/docker_crash_run.log`): 5,000 shoppers, `docker compose kill -s SIGKILL api1` at t+4 s, `docker compose start api1` 10 s later. 817 client failovers. 624 confirmed / 139 declined, 624 approved payments matching to the cent. 23 payment timeouts were all reconciled. 8 sagas were finished by the other replica. 500 replayed keys: 0 mismatches, 0 new orders. Reserved stock reached 0 after 296 s. **I1–I7 hold.**
* Note: `docker compose start api1` also re-runs its dependencies `migrate` and `seed`. Both are idempotent (no-op migration; `--if-empty` seed skip), so data is untouched.

Without Docker (local Postgres 16 + uvicorn processes):
* **Test suite:** 76 tests passed in five consecutive full runs: the 10 required scenarios (map below) plus 28 regression tests from the engineering audit (allocation worst case, provider answers, expiry error code, checkout-vs-sweeper race, saga lease takeover mid-charge, connection-pool starvation, lock-window round trips, overlong path ids, load-generator robustness).
* **Mutation check:** removing the `available >= qty` guard from the reservation UPDATE makes 3 concurrency tests fail. They do detect oversell.
* **Allocation benchmark (1,000 orders):** greedy split rate 92.3% vs optimiser 7.5%; average shipments 2.96 → 1.07; never worse than greedy; p99 1.0 ms. Worst case for a cart the API accepts (50 lines × qty 100, 200 nodes): ~150 ms, down from 35 s before the audit fix.
* **Crash simulation, 5,000 shoppers, real 5-minute TTL, replica 1 SIGKILLed at t+4 s and restarted 10 s later** (`harness/out/full_run_ttl300.log`):
  * 586 confirmed inline, 108 declined, 39 `PAYMENT_UNKNOWN` (all reconciled), 4,229 `OUT_OF_STOCK`, 38 abandoned carts; 516 client failovers after the kill.
  * Final state: 613 confirmed / 120 declined orders; 613 approved payments, matching the confirmed orders to the cent.
  * 500 replayed idempotency keys: 0 mismatches, 0 new orders, 0 new reservations.
  * Reserved stock reached 0 after 301 s, without any API call. I1–I7 all hold; no safety stock consumed.
  * Latency under this overload (200 concurrent clients, one replica dead for 10 s): reserve p50 551 ms / p95 4.0 s. It's a correctness harness, not a tuned benchmark.
* **Same crash simulation re-run after the audit fixes** (`harness/out/audit_crash_run.log`): 600 confirmed inline, 97 declined, 33 `PAYMENT_UNKNOWN`, 4,225 `OUT_OF_STOCK`, 45 abandoned; 508 failovers. Final state: 614 confirmed / 116 declined orders, 614 approved payments; 500 replayed keys with 0 mismatches; reserved stock 0 after 300 s. **PASS: I1–I7 hold.**

### Required scenarios → tests
| # | scenario | test |
|---|---|---|
| 1 | two customers, last unit | `test_reservations.py::test_last_unit_race_across_two_replicas`, `test_crash_recovery.py::test_last_unit_race_over_http_on_two_replicas` |
| 2 | expiry after 5 min | `test_expiry.py::test_reservation_expires_after_five_minutes_without_api_call` (+ real-clock variant) |
| 3 | decline + rollback | `test_checkout_saga.py::test_decline_releases_reservation_and_restores_stock` |
| 4 | timeout + reconciliation | `test_checkout_saga.py::test_timeout_when_card_was_charged…`, `…request_was_lost_voids…`, `…unreachable_provider…`, `test_payment_responses.py` (4xx / unreadable / unknown status ⇒ UNKNOWN, never a decline) |
| 5 | duplicate checkout | `test_idempotency.py::test_duplicate_checkout_same_key…`, `…different_keys_one_order` |
| 6 | concurrent same key | `test_idempotency.py::test_concurrent_checkouts_same_key…`, `…reservations_same_key…`, `…stale_owner_is_fenced_off…` |
| 7 | allocation vs greedy | `test_allocation.py` (worked example, brute-force optimality, harness set strictly better) |
| 8 | replica crash in checkout | `test_crash_recovery.py::test_replica_killed_mid_saga_is_finished_by_survivor[4 kill points]`, `test_checkout_saga.py::test_lease_expiry_during_slow_charge_never_double_charges[2 orderings]` |
| 9 | safety stock | `test_reservations.py::test_safety_stock_forces_other_node`, `…never_consumed_under_concurrency` |
| 10 | no leaked reservations | `test_crash_recovery.py::test_kill9_during_checkout_burst_leaks_nothing`, `test_expiry.py::test_two_replica_sweepers…`, `…checkout_vs_sweeper_race…` |

## Known limitations
* Docker was verified with Colima (Docker Engine 29, linux/arm64) on macOS only. Docker Desktop and Linux/amd64 hosts were not tested.
* Compose builds the same image once per service (6 tags). They share layers, so it costs about 335 MB once, but every `--build` repeats the work.
* A plan is chosen at reserve time and not re-optimised at checkout.
* Hot SKUs: contention shows up as retries (bounded, then 503 `INVENTORY_CONTENDED`). No sharded counters.
* Leases are not heartbeated, so they must be much longer than any single operation (they are: 10 s vs milliseconds). Correctness does not depend on it (a takeover mid-charge is tested), but a takeover wastes a reconcile round.
* Allocation search is capped at 50 ms. On hard sparse instances (many SKUs, each on a few single-unit nodes) the plan is not proven optimal (`search_complete=false`), though it is never worse than greedy. Because the cap is wall-clock time, how far the search gets depends on CPU load.
* The saga recovery worker claims up to 20 orders and drives them one by one. If a batch takes longer than the lease, the other replica may also pick up the tail of the batch. This is safe because steps are status-guarded and charges are CAS-guarded, but the work is duplicated.
* If the payment provider stays unreachable, `PAYMENT_UNKNOWN` orders keep their stock held indefinitely, retried every 2 s without backoff or alerting. This is deliberate: we never assume failure.
* Waiting idempotency retries poll the database while occupying a request thread, for up to 10 s each.
* If a reservation's holds ever disagreed with the `reserved` counter (only possible through a bug or manual SQL), `release` would raise. The sweeper batch containing it would then fail on every tick and block the reservations behind it.
* No auth, no refunds/cancellation, no idempotency-key cleanup, Euclidean distance. The operations console (including stock edits and the mock provider's test controls) is open to anyone who can reach the web container.
* The `customer_id` / `status` list filters are not indexed: fine for this data size, a migration away from large tables.
* A customer can't cancel a reservation early (no API for it); an abandoned hold lapses at its 5-minute expiry.
* The UI keeps the cart and the in-progress checkout (including pending Idempotency-Keys) in the browser's localStorage, per device.
* Clients must poll `GET /orders/{id}` after a 202 `PAYMENT_UNKNOWN`. There is no webhook.

## With another week
1. Hot-SKU handling: split a hot SKU's sellable stock into N sub-rows (sharded counters) and measure the throughput gain with the load generator.
2. Re-optimise at checkout if a strictly better plan exists (swap holds in one transaction).
3. Outbox table + relay to publish order events; metrics (saga age, reconcile backlog, retry rate).
4. Heartbeated leases; idempotency-key TTL and archival.
5. Health-checked load balancing in nginx (today nginx routes by path and the client does the failover).
