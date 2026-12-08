# Design: Omnichannel Inventory Reservation & Allocation (P1)

## 1. The hard core, stated up front
1. **Zero oversell across two replicas, without a global lock.** Every stock change is one conditional `UPDATE` on a single `(sku, node)` row.
2. **A payment timeout is a third outcome, not a failure.** It becomes `PAYMENT_UNKNOWN`, and a reconciler asks the provider what actually happened.
3. **Allocation is set cover.** A bounded branch-and-bound minimises (shipments, distance) and is never worse than greedy.
4. **Saga recovery after `kill -9`.** All saga state is in Postgres. Each replica holds a lease on the sagas it is running, and any replica takes over a saga whose lease has expired.

## 2. Components
```
              clients (retry same Idempotency-Key on the other replica)
                 |                                   |
        +--------v---------+                +--------v---------+
        |  api1 (FastAPI)  |                |  api2 (FastAPI)  |   identical, stateless
        | routes (thin)    |                |                  |
        | IdempotencyService ---------+     |   same modules   |
        | ReservationService -> AllocationEngine (pure function) |
        | CheckoutOrchestrator (saga) |     |                  |
        | workers: expiry sweeper,    |     |  same workers    |
        |          saga recovery      |     |                  |
        +------+-------------+--------+     +----+--------+----+
               |             | HTTP (1s timeout)  |        |
               |      +------v-------------+      |        |
               |      | payment-provider   |<-----+        |
               |      | (mock, idempotent  |               |
               |      |  by payment_id)    |               |
               |      +--------------------+               |
        +------v---------------------------------------------v----+
        | PostgreSQL: inventory, reservations, reservation_lines, |
        | orders (= saga state), order_events, allocations,       |
        | idempotency_keys                                        |
        +---------------------------------------------------------+
```
The DB layer is `app/db/models.py` (ORM) and `app/db/repositories.py`. Every locking SQL statement lives in `repositories.py`.

## 3. Data model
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

## 4. Consistency model
* **Postgres is the only source of truth.** Isolation is READ COMMITTED, with no distributed transactions and no cache.
* **Reserve.** First take an unlocked snapshot, then run the optimiser, then for each hold in `(sku, location)` order run `UPDATE inventory SET reserved = reserved + q WHERE ... AND on_hand - reserved - safety_stock >= q`. Under READ COMMITTED, Postgres re-checks the WHERE clause against the newest committed row after it gets the row lock. So of two racing transactions, the second sees the first's hold, matches 0 rows, and fails. A failure rolls back to a savepoint, and the reservation is replanned from a fresh snapshot (at most 10 tries, then 503). Updating rows in a fixed order means lock acquisition can't deadlock. The CHECK constraints are defence in depth: even a buggy query cannot oversell or reserve into safety stock.
* **A reservation is a soft allocation.** Nodes are chosen at reserve time and the holds sit on exactly those rows. Holds must be per node anyway for the per-node invariant. More importantly, once the card is charged the allocation step *cannot* fail for lack of stock, so we never have to refund because stock disappeared.
* **Clocks.** Expiry and leases always compare against the database's `now()`, so clock skew between replicas doesn't matter.

## 5. Checkout saga
`PAYMENT_PENDING → PAID → ALLOCATED → CONFIRMED`. Side branches: `→ PAYMENT_DECLINED` (holds released) and `→ PAYMENT_UNKNOWN → reconcile → PAID | PAYMENT_DECLINED`.
* Each step is one short transaction: lock the order row, check it is in the expected status, write, advance the status, append an event. Running a step twice is therefore harmless: the second run sees the status has already moved on.
* Step 1 locks the reservation row, checks it is ACTIVE and not expired, inserts the order, and marks the reservation CONFIRMED (the sweeper never expires CONFIRMED). `UNIQUE(reservation_id)` guarantees one order per cart, whatever idempotency key the client sends.
* **Payment** is the only step outside a transaction. Before calling, a compare-and-set moves `payment_attempts` from 0 to 1, so only one driver ever sends the charge. The order id is the provider's idempotency key.
  * Declined: compensate by releasing the holds; the reservation becomes RELEASED. Nothing else has happened yet, so there is nothing else to undo.
  * Timeout, connection error or 5xx: the order becomes `PAYMENT_UNKNOWN`, **stock stays held**, and the client gets `202`.
  * The reconciler runs `GET /payments/{id}`. APPROVED continues to allocation. DECLINED releases the holds. If the provider has no record, it calls `POST /payments/{id}/void`. The provider does that atomically: it returns the real outcome if the charge has just landed, otherwise it writes a VOIDED tombstone, so a delayed charge request with that id can never succeed later. Then the holds are released. If the provider itself is unreachable, the order stays UNKNOWN and is retried. We never assume the payment failed.

## 6. Failure scenarios
| failure | what is persisted | who resumes, and how |
|---|---|---|
| replica killed after the reservation is confirmed, before charging | order PAYMENT_PENDING, attempts=0 | other replica's recovery worker (lease expired) charges with the same key |
| killed while charging, or after charging but before the answer is recorded | PAYMENT_PENDING, attempts=1 | worker marks it UNKNOWN, then reconciles. It never charges blind |
| killed after PAID / after ALLOCATED | PAID / ALLOCATED | worker allocates / confirms. Steps are idempotent through status checks |
| payment timeout | PAYMENT_UNKNOWN, holds kept | reconciler as in §5 |
| client retries while the first request is still running | idempotency row IN_PROGRESS | retry polls until COMPLETED, then returns the stored response (409 + Retry-After after 10s) |
| replica dies holding an idempotency key | IN_PROGRESS with an expired lease | the next retry *takes over* the key and re-executes. For reservations, the reservation and the key's COMPLETED record commit in one transaction, and completion is `WHERE owner = my token`. A stale owner that wakes up fails that check and rolls back: the owner column acts as a fencing token. Checkout re-execution just resumes the same saga |
| cart abandoned | ACTIVE reservation | expiry sweeper on every replica (`FOR UPDATE SKIP LOCKED`) releases holds; no API call needed |
| both workers sweep at once | — | SKIP LOCKED means each reservation is released exactly once (tested) |

Recovery work is claimed with `SELECT … FOR UPDATE SKIP LOCKED` on `lease_until <= now()`. Leases are an efficiency measure, not the correctness mechanism: two drivers on one saga are safe because of the status checks under row locks and the provider's idempotency.

## 7. Allocation
The objective is lexicographic: (number of shipments, then total node→customer distance). The search is branch-and-bound. The incumbent is the better of *nearest-node-per-line* (the naive baseline) and *greedy set cover*. The search branches on the most constrained uncovered SKU, which has the fewest candidate nodes. It prunes on shipment count, on a (shipments, distance) lower bound, and on capacity: if a SKU's remaining demand exceeds the sum of the top-r capacities for the r nodes still allowed, the branch cannot succeed. Visited node sets are memoised.
**Cost:** O(b^k) expansions, capped at `ALLOCATION_MAX_EXPANSIONS` (20,000). If the cap is hit, it returns the best plan found so far, which is still ≥ greedy, with `search_complete=false`.
**Measured (1,000-order harness set):** greedy splits 92.3% of orders, B&B splits 7.5%. Average shipments drop from 2.96 to 1.07. The search proved optimality on 100% of orders, with p99 1.1 ms. On 300 random small instances it matches a brute-force optimum exactly.

## 8. Trade-offs
* **Allocating at reserve time** makes post-payment allocation infallible. The price is that a plan chosen at reserve time is not re-optimised at checkout, even if better stock has freed up in the meantime.
* **Conditional UPDATE instead of `SELECT … FOR UPDATE`** gives one round trip per row and no read-then-write gap. The price is that a hot SKU produces retries under contention (bounded, then 503).
* **Postgres for idempotency and leases** instead of Redis means one datastore and transactional coupling with business rows. The price is more write load on Postgres.
* **Synchronous inline saga** means the common case answers 201/402 in one request; only an unknown payment becomes 202 + poll `GET /orders/{id}`.
* **Lease ≫ operation time is assumed** (10–30 s leases vs millisecond operations, 1 s payment timeout). Leases are not heartbeated.

## 9. Deliberately left out
Hot-SKU sharded counters (Level 3), refunds or partial cancellation, auth, real road distances (Euclidean km on a grid instead), restock during a sale, re-optimising at checkout, an outbox/event stream for downstream systems, idempotency-key TTL cleanup, metrics/tracing, and a load balancer in front of the replicas (the harness calls both directly and fails over itself).
