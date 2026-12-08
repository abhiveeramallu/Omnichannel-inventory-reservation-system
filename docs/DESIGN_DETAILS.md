# Design details: Omnichannel Inventory Reservation & Allocation (P1)

The long form of [DESIGN.md](../DESIGN.md), the two-page design doc. Same decisions, with the full reasoning, the allocation algorithm and every trade-off.

## 1. The hard core, stated up front
1. **Zero oversell across two replicas, without a global lock.** Every stock change is one conditional `UPDATE` on a single `(sku, node)` row.
2. **A payment timeout is a third outcome, not a failure.** It becomes `PAYMENT_UNKNOWN`, and a reconciler asks the provider what actually happened.
3. **Allocation is set cover.** A bounded branch-and-bound minimises (shipments, distance) and is never worse than greedy.
4. **Saga recovery after `kill -9`.** All saga state is in Postgres. Each replica holds a lease on the sagas it is running, and any replica takes over a saga whose lease has expired.

## 2. Assumptions
* One Postgres instance is the source of truth and is available. Its failover is out of scope. Replicas are stateless, and either one may die at any instant (`kill -9`).
* A reservation lasts 5 minutes (`RESERVATION_TTL_SECONDS`). A cart has at most 50 lines with qty ≤ 100 each. Safety stock is per `(sku, node)` and online orders may never take it.
* The payment provider is idempotent by payment id (the order id) and supports status lookup and void. Its answer may be lost, so a timeout says nothing about whether money moved.
* Clients retry with the same `Idempotency-Key`, possibly on the other replica. A different key for the same cart still yields one order (`UNIQUE(reservation_id)`).
* Distance is Euclidean km on the seeded grid. A "shipment" is one node in the plan. Fewer shipments always beats shorter distance.
* Operational writes (stock edits) come from a trusted operator. There is no auth.

## 3. Components
```mermaid
flowchart LR
    UI["browser: storefront + ops console<br/>(retries the same Idempotency-Key on the other replica)"] --> WEB["web: nginx<br/>static app, /api/api1, /api/api2, /pay"]
    WEB --> A1 & A2
    subgraph A1["api1 (FastAPI)"]
      direction TB
      r1["routes → IdempotencyService"] --> s1["ReservationService → AllocationEngine (pure)<br/>CheckoutOrchestrator (saga)"]
      w1["workers: expiry sweeper, saga recovery"]
    end
    subgraph A2["api2 (FastAPI), same modules and workers"]
      r2["routes"]
    end
    A1 & A2 --> PG[("PostgreSQL: inventory, reservations, reservation_lines,<br/>orders (= saga state), order_events, allocations, idempotency_keys")]
    A1 & A2 -- "HTTP, 1 s timeout" --> PAY["payment-provider (mock, idempotent by payment id)"]
    H["harness/ (load, crash, invariants)"] -. direct to both replicas .-> A1 & A2
```
The DB layer is `app/db/models.py` (ORM) and `app/db/repositories.py`. Every locking SQL statement lives in `repositories.py`.

## 4. Data model
| table | key columns | notes |
|---|---|---|
| `inventory` | PK(sku_id, location_id), on_hand, reserved, safety_stock | CHECKs: `reserved <= on_hand`, `reserved = 0 OR on_hand - reserved >= safety_stock`, all ≥ 0 |
| `reservations` | id, status ACTIVE→CONFIRMED→CONSUMED / RELEASED / EXPIRED, expires_at, allocation_plan (jsonb "why these nodes") | partial index on `expires_at WHERE status='ACTIVE'` |
| `reservation_lines` | reservation_id, sku_id, location_id, qty | **the holds**, one per (sku, node) |
| `orders` | id, **UNIQUE reservation_id**, status (saga state), payment_status, payment_attempts, lease_owner, lease_until | partial index on `lease_until` for unfinished sagas |
| `order_events` | order_id, from→to, actor (replica), detail | append-only saga log |
| `allocations` | order_id, location_id, sku_id, qty, distance_km | the sales ledger |
| `idempotency_keys` | PK(scope, key), request_hash, status, owner, locked_until, response_code/body | |

`available = on_hand − reserved`. `online available = on_hand − reserved − safety_stock`. Sold units are counted from the `allocations` ledger, not from a counter. That gives the invariant checker an independent source to compare against.

## 5. Consistency model
* **Postgres is the only source of truth.** Isolation is READ COMMITTED, with no distributed transactions and no cache.
* **Reserve.** First take an unlocked snapshot, then run the optimiser, then for each hold in `(sku, location)` order run `UPDATE inventory SET reserved = reserved + q WHERE ... AND on_hand - reserved - safety_stock >= q`. Under READ COMMITTED, Postgres re-checks the WHERE clause against the newest committed row after it gets the row lock. So of two racing transactions, the second sees the first's hold, matches 0 rows, and fails. A failure rolls back to a savepoint, and the reservation is replanned from a fresh snapshot (at most 10 tries, then 503). Updating rows in a fixed order means lock acquisition can't deadlock. The CHECK constraints are defence in depth: even a buggy query cannot oversell or reserve into safety stock.
* **A reservation is a soft allocation.** Nodes are chosen at reserve time and the holds sit on exactly those rows. Holds must be per node anyway for the per-node invariant. More importantly, once the card is charged the allocation step *cannot* fail for lack of stock, so we never have to refund because stock disappeared.
* **Clocks.** Expiry and leases always compare against the database's `now()`, so clock skew between replicas doesn't matter.

## 6. Checkout saga
`PAYMENT_PENDING → PAID → ALLOCATED → CONFIRMED`. Side branches: `→ PAYMENT_DECLINED` (holds released) and `→ PAYMENT_UNKNOWN → reconcile → PAID | PAYMENT_DECLINED`.
* Each step is one short transaction: lock the order row, check it is in the expected status, write, advance the status, append an event. Running a step twice is therefore harmless: the second run sees the status has already moved on.
* Step 1 locks the reservation row, checks it is ACTIVE and not expired, inserts the order, and marks the reservation CONFIRMED (the sweeper never expires CONFIRMED). An expired cart gets `409 RESERVATION_EXPIRED` whether the sweeper or the checkout itself noticed first. `UNIQUE(reservation_id)` guarantees one order per cart, whatever idempotency key the client sends.
* **Payment** is the only step outside a transaction. Before calling, a compare-and-set moves `payment_attempts` from 0 to 1, so only one driver ever sends the charge. The order id is the provider's idempotency key.
  * Declined: compensate by releasing the holds; the reservation becomes RELEASED. Nothing else has happened yet, so there is nothing else to undo.
  * Timeout, connection error, any non-2xx response, an unreadable body, or a status other than APPROVED/DECLINED/VOIDED: the order becomes `PAYMENT_UNKNOWN`, **stock stays held**, and the client gets `202`. Only DECLINED or VOIDED prove no money was taken, so only those release holds.
  * The reconciler runs `GET /payments/{id}`. APPROVED continues to allocation. DECLINED releases the holds. If the provider has no record, it calls `POST /payments/{id}/void`. The provider does that atomically: it returns the real outcome if the charge has just landed, otherwise it writes a VOIDED tombstone, so a delayed charge request with that id can never succeed later. Then the holds are released. If the provider itself is unreachable, the order stays UNKNOWN and is retried. We never assume the payment failed.

## 7. Failure scenarios
| failure | what is persisted | who resumes, and how |
|---|---|---|
| replica killed after the reservation is confirmed, before charging | order PAYMENT_PENDING, attempts=0 | other replica's recovery worker (lease expired) charges with the same key |
| killed while charging, or after charging but before the answer is recorded | PAYMENT_PENDING, attempts=1 | worker marks it UNKNOWN, then reconciles. It never charges blind |
| killed after PAID / after ALLOCATED | PAID / ALLOCATED | worker allocates / confirms. Steps are idempotent through status checks |
| payment timeout | PAYMENT_UNKNOWN, holds kept | reconciler as in §6 above |
| client retries while the first request is still running | idempotency row IN_PROGRESS | retry polls until COMPLETED, then returns the stored response (409 + Retry-After after 10s) |
| replica dies holding an idempotency key | IN_PROGRESS with an expired lease | the next retry *takes over* the key and re-executes. For reservations, the reservation and the key's COMPLETED record commit in one transaction, and completion is `WHERE owner = my token`. A stale owner that wakes up fails that check and rolls back: the owner column acts as a fencing token. Checkout re-execution just resumes the same saga |
| cart abandoned | ACTIVE reservation | expiry sweeper on every replica (`FOR UPDATE SKIP LOCKED`) releases holds; no API call needed |
| both workers sweep at once | — | SKIP LOCKED means each reservation is released exactly once (tested) |

Recovery work is claimed with `SELECT … FOR UPDATE SKIP LOCKED` on `lease_until <= now()`. Leases are an efficiency measure, not the correctness mechanism: two drivers on one saga are safe because of the status checks under row locks and the provider's idempotency.

## 8. Allocation
The objective is lexicographic: (number of shipments, then total node→customer distance). The search is branch-and-bound. The incumbent is the better of *nearest-node-per-line* (the naive baseline) and *greedy set cover*. The search branches on the most constrained uncovered SKU, which has the fewest candidate nodes. Bound: any completion of a partial choice needs at least k_min more nodes (the fewest whose largest capacities could cover every SKU's remaining demand) and adds at least the distance of the k_min nearest unused nodes; a branch is pruned when (shipments + k_min, distance + those distances) ≥ the incumbent. This proves uniform networks (e.g. 200 nodes × 1 unit) optimal at the root instead of enumerating subsets. Visited node sets are memoised.
**Cost:** O(b^k) expansions, capped at `ALLOCATION_MAX_EXPANSIONS` (20,000) **and** 50 ms of wall-clock search. If either cap is hit, it returns the best plan found so far, which is never worse than greedy, with `search_complete=false`. The greedy incumbents are polynomial (greedy set cover is O(k·N·L), ~100 ms on the largest cart the API accepts: 50 lines × qty 100 over 200 nodes). Before the time cap, an adversarial but valid cart took up to 35 s of CPU inside an open transaction.
**Measured (1,000-order harness set):** greedy splits 92.3% of orders, B&B splits 7.5%. Average shipments drop from 2.96 to 1.07. The search proved optimality on 100% of orders, with p99 1.0 ms. On 300 random instances (≤ 8 nodes) and 150 larger ones (≤ 11 nodes, 5 SKUs) it matches a brute-force optimum exactly.

## 9. Trade-offs
* **Allocating at reserve time** makes post-payment allocation infallible. The price is that a plan chosen at reserve time is not re-optimised at checkout, even if better stock has freed up in the meantime.
* **Conditional UPDATE instead of `SELECT … FOR UPDATE`** gives one round trip per row and no read-then-write gap. The price is that a hot SKU produces retries under contention (bounded, then 503).
* **Postgres for idempotency and leases** instead of Redis means one datastore and transactional coupling with business rows. The price is more write load on Postgres.
* **Synchronous inline saga** means the common case answers 201/402 in one request; only an unknown payment becomes 202 + poll `GET /orders/{id}`.
* **Lease ≫ operation time is assumed** (10–30 s leases vs millisecond operations, 1 s payment timeout). Leases are not heartbeated. If a lease does run out mid-charge, safety does not depend on it: the other replica can only mark the order UNKNOWN and reconcile (status, then void), and the late charge either is found by the reconciler or hits the void tombstone (`test_lease_expiry_during_slow_charge_never_double_charges`).
* **Request threads < DB connections.** Each sync request holds at most one pooled connection, so the request thread pool is sized to the DB pool minus the two background worker threads. Requests parked on hot row locks can't starve expiry and saga recovery of connections.

## 10. Deliberately left out
Hot-SKU sharded counters (Level 3), refunds or partial cancellation, auth, real road distances (Euclidean km on a grid instead), restock during a sale, re-optimising at checkout, an outbox/event stream for downstream systems, idempotency-key TTL cleanup, metrics/tracing, and health-checked load balancing (nginx in the web container routes by path; the UI client and the harness fail over themselves).
