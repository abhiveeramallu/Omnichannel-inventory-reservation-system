# Design: Omnichannel Inventory Reservation & Allocation (P1)

Reserve → pay → allocate → confirm across 5 warehouses and 200 stores, on two stateless replicas over one Postgres. The hard parts: **zero oversell without a global lock**, **a payment timeout treated as "unknown", not "failed"**, **allocation that beats greedy**, and **recovery after `kill -9`**. The long form, with the allocation algorithm and every trade-off, is [docs/DESIGN_DETAILS.md](docs/DESIGN_DETAILS.md).

## 1. Assumptions
* One Postgres is the source of truth and stays up (its failover is out of scope). Either replica may die at any instant.
* A hold lasts 5 minutes. A cart has ≤ 50 lines, qty ≤ 100. Safety stock is per (SKU, node) and online orders never take it.
* The payment provider is idempotent by payment id and supports status lookup and void. A timeout says nothing about whether money moved.
* Clients retry with the same `Idempotency-Key`, possibly on the other replica.
* Distance is Euclidean km on a grid. Fewer shipments always beats shorter distance. Operators are trusted (no auth).

## 2. Components
```
browser: storefront + ops console ──► web: nginx ──┬──► api1 (FastAPI) ──┐
(retries the same Idempotency-Key                  │                     ├──► PostgreSQL (only shared state)
 on the other replica)                             └──► api2 (FastAPI) ──┤
                                                        same code,       └──► payment provider (mock, 1 s timeout)
                                                        same workers

inside each replica:  routes → IdempotencyService → ReservationService → AllocationEngine (pure)
                      CheckoutOrchestrator (saga) · workers: expiry sweeper, saga recovery / reconciler
harness/ (outside the app): load generator, crash simulation, invariant checker, allocation benchmark
```
Replicas never talk to each other; all coordination is row updates, row locks, `SKIP LOCKED` and leases in Postgres.

## 3. Data model
| table | key columns | role |
|---|---|---|
| `inventory` | PK(sku_id, location_id), on_hand, reserved, safety_stock | CHECK `reserved ≤ on_hand` and never into safety stock |
| `reservations` / `reservation_lines` | status, expires_at, allocation_plan / (sku, node, qty) | the holds, one row per (SKU, node) |
| `orders` | **UNIQUE reservation_id**, status (= saga state), payment_attempts, lease_owner, lease_until | one order per cart, whatever key is sent |
| `order_events`, `allocations` | from→to, actor / node, sku, qty, distance | saga log; sales ledger |
| `idempotency_keys` | PK(scope, key), request_hash, status, owner, locked_until, stored response | exact replay of every write |

Sold units come from the `allocations` ledger, not a counter, so the invariant checker has an independent source.

## 4. Keeping data consistent
* **Reserve** plans from an unlocked snapshot, then for each hold, in fixed (SKU, node) order, runs `UPDATE inventory SET reserved = reserved + q WHERE on_hand − reserved − safety_stock ≥ q`. Postgres re-checks the WHERE against the latest committed row after taking the lock, so of two racing requests for the last unit, one matches 0 rows and replans (≤ 10 tries, then 503). Fixed order means no deadlocks. CHECK constraints back this up.
* **Allocation is decided at reserve time** and held on exactly those rows, so after the card is charged allocation cannot fail for lack of stock. The planner is a bounded branch-and-bound over (shipments, distance), seeded with greedy, so it is never worse than greedy. On 1,000 orders it splits 7.5% vs greedy's 92.3%.
* **Checkout saga** `PAYMENT_PENDING → PAID → ALLOCATED → CONFIRMED`. Each step is one transaction that locks the order and checks its status, so running a step twice does nothing. Before charging, a compare-and-set moves `payment_attempts` 0→1, so only one driver ever charges, using the order id as the provider's key.
* **Idempotency**: a key is claimed with `INSERT … ON CONFLICT`. A concurrent retry waits for the stored answer. A different body with the same key gets 422.
* **Time** always comes from the database's `now()`, so replica clock skew doesn't matter.

## 5. What can fail, and how it's handled
| failure | handling |
|---|---|
| payment declined | compensate: release the holds, reservation RELEASED, `402` |
| payment timeout / error / unreadable answer | `PAYMENT_UNKNOWN`, stock **stays held**, `202`. Reconciler asks the provider: APPROVED → finish; DECLINED → release; no record → void (leaves a tombstone so a late charge can't succeed) → release. Provider down → retry; never assume failure |
| replica `kill -9` mid-saga | state is in `orders`; the other replica claims expired leases with `SKIP LOCKED` and resumes. If a charge may have been sent (attempts = 1) it reconciles, never charges blind |
| replica dies holding an idempotency key | the retry takes over the expired key; completion is `WHERE owner = me`, so a stale owner is fenced off |
| client retries / duplicate checkout | same key → stored response replayed; different key → `UNIQUE(reservation_id)` still gives one order |
| abandoned cart | sweeper on both replicas releases expired holds (`SKIP LOCKED`, each exactly once); no API call needed |

**Verified:** 5,000-shopper runs with api1 SIGKILLed mid-run, locally and in Docker: invariants I1–I7 hold, approved payments equal confirmed orders to the cent, 500 replayed keys give 0 duplicates, reserved stock is 0 within ~300 s.

## 6. Trade-offs
* Allocating at reserve time makes post-payment allocation infallible, at the cost of not re-optimising at checkout.
* A conditional UPDATE instead of `SELECT … FOR UPDATE`: one round trip and no read-then-write gap, but a hot SKU shows up as retries, then 503.
* Postgres for idempotency and leases, not Redis: one datastore and atomic with business rows, at the cost of more write load.
* Leases are not heartbeated; safety does not depend on them (status checks, the CAS and the provider's idempotency do).

## 7. Left out on purpose
Hot-SKU sharded counters (Level 3), refunds and cancellation, auth, road distances, re-optimising at checkout, an outbox/event stream, idempotency-key cleanup, metrics/tracing, and health-checked load balancing (nginx routes by path; the client and harness fail over themselves).
