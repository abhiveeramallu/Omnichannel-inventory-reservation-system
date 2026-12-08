# Omnichannel Inventory Reservation & Allocation (Aptos P1)

Reserve → pay → allocate → confirm, for 5 warehouses + 200 stores, on **two replicas of one Postgres**, with zero oversell, payment-timeout reconciliation, idempotency keys, crash recovery after `kill -9`, and a branch-and-bound fulfilment optimiser.

Design rationale: see [DESIGN.md](DESIGN.md).

## Quick start (Docker)
Host ports **5433** (Postgres), **8001**, **8002** and **9100** must be free.
```bash
docker compose up --build -d
docker compose ps          # api1, api2, payment-provider, postgres healthy; migrate and seed "Exited (0)"
```
Startup order (enforced by `depends_on`): Postgres healthy (TCP probe) → `migrate` (`alembic upgrade head`) exits 0 → `seed` exits 0 → `payment-provider` healthy → **api1 on :8001** and **api2 on :8002**, both on the same database.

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

## API
Every write requires an `Idempotency-Key` header. A replay returns the stored status and body (byte-identical) with `Idempotent-Replayed: true`.

| method | path | result |
|---|---|---|
| POST | `/reservations` | 201 reservation (5-min hold) · 409 `OUT_OF_STOCK` · 400 unknown SKU |
| GET | `/reservations/{id}` | reservation, holds, and `allocation` (why these nodes; greedy baseline for comparison) |
| POST | `/checkout` | 201 `CONFIRMED` · 402 `PAYMENT_DECLINED` · 202 `PAYMENT_UNKNOWN` (being reconciled) · 409 expired/not active |
| GET | `/orders/{id}` | order status, payment status, shipments |
| GET | `/orders/{id}/events` | the persisted saga log (which replica did each step, and why) |
| GET | `/inventory/{sku}` | per-node on_hand, reserved, safety_stock, available, available_online |
| PUT | `/inventory/{sku}/{location}` | set on_hand / safety_stock (admin) |
| GET | `/locations` | nodes and coordinates |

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

## Verified results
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
* No auth, no refunds/cancellation, no idempotency-key cleanup, Euclidean distance.
* Clients must poll `GET /orders/{id}` after a 202 `PAYMENT_UNKNOWN`. There is no webhook.

## With another week
1. Hot-SKU handling: split a hot SKU's sellable stock into N sub-rows (sharded counters) and measure the throughput gain with the load generator.
2. Re-optimise at checkout if a strictly better plan exists (swap holds in one transaction).
3. Outbox table + relay to publish order events; metrics (saga age, reconcile backlog, retry rate).
4. Heartbeated leases; idempotency-key TTL and archival.
5. Nginx/Envoy in front of the replicas with health-based routing.
