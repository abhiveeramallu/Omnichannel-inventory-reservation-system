import { useState } from "react";
import { isUnreachable, newKey } from "../api/client";
import { checkout, createReservation, getReservation } from "../api/services";
import { NetworkMap, type MapHighlight } from "../components/NetworkMap";
import { ProductImage } from "../components/ProductImage";
import { Badge, Button, Card, Copy, Spinner, TechDetails } from "../components/ui";
import { useData } from "../data";
import { km, money, remaining } from "../format";
import { go, useApi, useNow } from "../hooks";
import { cart, cartTotals, useCart, validateCart } from "../store/cart";
import { keyFor, session, useSession, type Shipping } from "../store/session";
import type { ApiError, Order, Reservation, Shortfall } from "../types";

// ------------------------------------------------------------------ validation (mirrors app/api/schemas.py)

export function shippingProblems(s: Shipping): Record<string, string> {
  const p: Record<string, string> = {};
  const id = s.customer_id.trim();
  if (!id) p.customer_id = "Enter your customer ID.";
  else if (id.length > 64) p.customer_id = "Customer ID must be at most 64 characters.";
  for (const k of ["x", "y"] as const) {
    if (!Number.isFinite(s[k]) || s[k] < 0 || s[k] > 10_000) p[k] = "Must be between 0 and 10,000 km.";
  }
  return p;
}

type Outcome =
  | { kind: "out-of-stock"; shortfall: Shortfall }
  | { kind: "retryable"; error: ApiError; status: number }
  | { kind: "failed"; error: ApiError; status: number };

// ------------------------------------------------------------------ page

export function CheckoutPage() {
  const { reservationId } = useSession();
  return (
    <div className="stack">
      <div className="store-hero">
        <h1>Checkout</h1>
        <Steps current={reservationId ? 3 : 1} />
      </div>
      {reservationId ? <ReservationStep id={reservationId} /> : <ShippingStep />}
    </div>
  );
}

function Steps({ current }: { current: number }) {
  const steps = ["Shipping details", "Reserve stock", "Payment"];
  return (
    <ol className="checkout-steps">
      {steps.map((s, i) => (
        <li key={s} className={i + 1 < current ? "done" : i + 1 === current ? "current" : ""}>{i + 1}. {s}</li>
      ))}
    </ol>
  );
}

// ------------------------------------------------------------------ step 1-2: shipping + reserve

function ShippingStep() {
  const { skus, skuById, locations, refreshSkus, loaded } = useData();
  const lines = useCart();
  const { shipping, pendingReserve } = useSession();
  const [form, setForm] = useState<Shipping>(shipping);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const problems = shippingProblems(form);
  const cartProblems = loaded ? validateCart(lines, skus) : [];
  const totals = cartTotals(lines, skus);
  const body = {
    customer_id: form.customer_id.trim(),
    ship_to: { x: Number(form.x), y: Number(form.y) },
    lines: lines.map((l) => ({ sku_id: l.sku_id, qty: l.qty })),
  };
  // Same cart + same address as an unanswered attempt -> same Idempotency-Key.
  const retrying = !!pendingReserve && keyFor(pendingReserve, body, () => "").key === pendingReserve.key;

  if (!lines.length) {
    return <div className="empty">Your cart is empty. <a href="#/shop">Browse products</a></div>;
  }

  const reserve = async () => {
    setTouched(true);
    if (Object.keys(problems).length || cartProblems.length) return;
    setBusy(true);
    setOutcome(null);
    session.setShipping({ ...form, customer_id: form.customer_id.trim() });
    const pending = keyFor(session.get().pendingReserve, body, () => newKey("reserve"));
    session.setPendingReserve(pending);
    const r = await createReservation(body, pending.key);
    setBusy(false);
    if (r.ok) {
      session.setPendingReserve(null);
      session.setReservation(r.body.reservation_id);
      refreshSkus();
      return;
    }
    if (isUnreachable(r.status) || r.body.error === "IDEMPOTENCY_IN_PROGRESS") {
      // We don't know if it was reserved. Keep the key: retrying cannot create a second reservation.
      setOutcome({ kind: "retryable", error: r.body, status: r.status });
      return;
    }
    session.setPendingReserve(null); // a definitive answer: a later attempt is a new request
    refreshSkus();
    if (r.body.error === "OUT_OF_STOCK") {
      setOutcome({ kind: "out-of-stock", shortfall: (r.body.details?.shortfall ?? {}) as Shortfall });
    } else {
      setOutcome({ kind: "failed", error: r.body, status: r.status });
    }
  };

  const err = (k: string) => (touched && problems[k] ? <div className="field-error" role="alert">{problems[k]}</div> : null);

  return (
    <div className="checkout-layout">
      <div className="stack">
        <Card title="Shipping details">
          <form className="form-grid" onSubmit={(e) => { e.preventDefault(); reserve(); }} noValidate>
            <label htmlFor="customer">Customer ID</label>
            <div>
              <input id="customer" value={form.customer_id} maxLength={80} autoComplete="off"
                placeholder="e.g. cust-1024" aria-invalid={touched && !!problems.customer_id}
                onChange={(e) => setForm({ ...form, customer_id: e.target.value })} />
              {err("customer_id")}
            </div>
            <label htmlFor="ship-x">Delivery point</label>
            <div>
              <div className="row">
                <span className="muted small">x</span>
                <input id="ship-x" type="number" min={0} max={10000} step="any" value={form.x}
                  aria-invalid={touched && !!problems.x} onChange={(e) => setForm({ ...form, x: Number(e.target.value) })} />
                <span className="muted small">y</span>
                <input id="ship-y" aria-label="Delivery point y" type="number" min={0} max={10000} step="any" value={form.y}
                  aria-invalid={touched && !!problems.y} onChange={(e) => setForm({ ...form, y: Number(e.target.value) })} />
                <span className="muted small">km · or click the map</span>
              </div>
              {err("x")}{err("y")}
            </div>
            <div />
            <div className="row">
              <Button type="submit" busy={busy}>{retrying ? "Retry reservation" : "Reserve items"}</Button>
              <a href="#/shop/cart">Edit cart</a>
            </div>
          </form>
          {cartProblems.length > 0 && (
            <div className="alert alert-bad" role="alert">
              {cartProblems.map((p, i) => <div key={i}>{p.message}</div>)}
              <a href="#/shop/cart">Update your cart</a>
            </div>
          )}
          {outcome && <ReserveOutcome outcome={outcome} names={(id) => skuById.get(id)?.name ?? id} />}
        </Card>
        <Card title="Delivery map">
          <NetworkMap locations={locations} shipTo={{ x: form.x, y: form.y }} height={360}
            onPick={(x, y) => setForm({ ...form, x, y })} />
        </Card>
      </div>
      <Card title="Order summary" className="cart-summary">
        <ul className="mini-lines">
          {lines.map((l) => {
            const s = skuById.get(l.sku_id);
            return (
              <li key={l.sku_id}>
                <span>{l.qty} × {s?.name ?? l.sku_id}</span>
                <span>{s ? money(s.price_cents * l.qty) : "—"}</span>
              </li>
            );
          })}
        </ul>
        <dl className="summary">
          <div><dt>Items</dt><dd>{totals.units}</dd></div>
          <div className="summary-total"><dt>Total</dt><dd>{money(totals.subtotalCents)}</dd></div>
        </dl>
        <p className="muted small">Reserving holds these items for 5 minutes while you pay. Nothing is charged yet.</p>
      </Card>
    </div>
  );
}

function ReserveOutcome({ outcome, names }: { outcome: Outcome; names: (sku: string) => string }) {
  if (outcome.kind === "out-of-stock") {
    const rows = Object.entries(outcome.shortfall);
    return (
      <div className="alert alert-bad" role="alert">
        <div className="alert-title"><strong>Some items are out of stock</strong> <Badge value="OUT_OF_STOCK" tone="bad" /></div>
        {rows.length ? (
          <ul className="plain">
            {rows.map(([sku, s]) => (
              <li key={sku}>{names(sku)}: you asked for {s.requested}, {s.available} available online.</li>
            ))}
          </ul>
        ) : <div>There is not enough sellable stock for this cart.</div>}
        <div>Nothing was reserved. <a href="#/shop/cart">Update your cart</a> and reserve again.</div>
      </div>
    );
  }
  if (outcome.kind === "retryable") {
    return (
      <div className="alert alert-warn" role="alert">
        <strong>We couldn't confirm your reservation.</strong>
        <div>{outcome.error.error === "IDEMPOTENCY_IN_PROGRESS"
          ? "Your request is still being processed."
          : outcome.error.error === "INVENTORY_CONTENDED"
            ? "Stock for these items is changing very quickly right now."
            : "The store didn't answer in time."}{" "}
          Press <em>Retry reservation</em>: it resends the same request, so it can never reserve twice.</div>
        <div className="muted small mono">{outcome.status || "no response"} · {outcome.error.error}</div>
      </div>
    );
  }
  return (
    <div className="alert alert-bad" role="alert">
      <strong>Reservation failed</strong> <span className="muted small mono">{outcome.status} · {outcome.error.error}</span>
      <div>{outcome.error.message}</div>
    </div>
  );
}

// ------------------------------------------------------------------ step 3: reservation + payment

function ReservationStep({ id }: { id: string }) {
  const res = useApi(() => getReservation(id, { quiet: true }), [id], { pollMs: 5000 });

  if (!res.data && res.loading) return <Spinner label="Loading your reservation…" />;
  if (!res.data && res.error) {
    return (
      <div className="alert alert-bad" role="alert">
        <strong>We couldn't load your reservation.</strong> <div>{res.error.message || res.error.error}</div>
        <div className="row" style={{ marginTop: 8 }}>
          <Button kind="secondary" onClick={res.refresh}>Try again</Button>
          {res.error.status === 404 && <Button kind="ghost" onClick={() => session.setReservation(null)}>Start over</Button>}
        </div>
      </div>
    );
  }
  return <ReservationReview reservation={res.data!} onChanged={res.refresh} />;
}

export function ReservationReview({ reservation: r, onChanged }: { reservation: Reservation; onChanged: () => void }) {
  const now = useNow();
  const { skuById, locationById, locations, refreshSkus } = useData();
  const { checkoutKey } = useSession();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<PayIssue | null>(null);

  const left = remaining(r.expires_at, now);
  const expired = left === "expired";
  const active = r.status === "ACTIVE" && !expired;
  const total = r.lines.reduce((t, l) => t + l.qty * (skuById.get(l.sku_id)?.price_cents ?? 0), 0);
  const name = (sku: string) => skuById.get(sku)?.name ?? sku;
  const place = (loc: string) => {
    const l = locationById.get(loc);
    return l ? `${l.kind === "STORE" ? "Store" : "Warehouse"} ${l.id} · ${l.name}` : loc;
  };

  const shipments = r.allocation.nodes;
  const g = r.allocation.greedy_baseline;

  const pay = async () => {
    setBusy(true);
    setProblem(null);
    const body = { reservation_id: r.reservation_id };
    const k = keyFor(session.get().checkoutKey, body, () => newKey("checkout"));
    session.setCheckoutKey(k);
    const o = await checkout(r.reservation_id, k.key);
    setBusy(false);
    refreshSkus();
    if (o.ok) {
      // 201 CONFIRMED, or 202 still in progress (e.g. payment being verified): track it.
      session.addOrder(o.body.order_id);
      session.setReservation(null);
      cart.clear();
      go(`shop/orders/${o.body.order_id}`);
      return;
    }
    if (o.status === 402) {
      // Declined is a final answer with an order body: show the order's real state.
      const declined = o.raw as Order;
      session.addOrder(declined.order_id);
      session.setCheckoutKey(null);
      setProblem({ kind: "declined", error: o.body, status: 402, order: declined });
      onChanged();
      return;
    }
    if (isUnreachable(o.status) || o.body.error === "IDEMPOTENCY_IN_PROGRESS") {
      setProblem({ kind: "retryable", error: o.body, status: o.status });
      return;
    }
    session.setCheckoutKey(null);
    const inactive = o.body.error === "RESERVATION_EXPIRED" || o.body.error === "RESERVATION_NOT_ACTIVE";
    setProblem({ kind: inactive ? "inactive" : "failed", error: o.body, status: o.status });
    onChanged();
  };

  const startOver = () => {
    session.setReservation(null);
    go("shop/cart");
  };

  const highlights: Record<string, MapHighlight[]> = {};
  for (const n of shipments) {
    highlights[n.location_id] = [{ role: "chosen", label: Object.entries(n.skus).map(([s, q]) => `${q}× ${name(s)}`).join(", ") }];
  }

  return (
    <div className="checkout-layout">
      <div className="stack">
        <Card title={<>Your reservation <Badge value={expired && r.status === "ACTIVE" ? "EXPIRED" : r.status} /></>}
          actions={r.status === "ACTIVE" ? (
            <span className={`countdown ${expired ? "bad" : ""}`} aria-live="polite">
              {expired ? "Hold expired" : <>Held for <strong>{left}</strong></>}
            </span>) : null}>
          <dl className="kv">
            <div><dt>Reservation ID</dt><dd><Copy text={r.reservation_id} /></dd></div>
            <div><dt>Customer</dt><dd>{r.customer_id}</dd></div>
            <div><dt>Hold expires</dt><dd>{new Date(r.expires_at).toLocaleTimeString()}</dd></div>
            <div><dt>Shipments</dt><dd>{r.allocation.shipments}</dd></div>
          </dl>

          <h3>Items</h3>
          <ul className="cart-lines compact">
            {r.lines.map((l) => (
              <li key={l.sku_id} className="cart-line">
                <ProductImage sku={l.sku_id} name={name(l.sku_id)} size="sm" />
                <div className="cart-line-info"><div className="product-name">{name(l.sku_id)}</div>
                  <div className="muted small mono">{l.sku_id}</div></div>
                <div>× {l.qty}</div>
                <div className="cart-line-price">{money((skuById.get(l.sku_id)?.price_cents ?? 0) * l.qty)}</div>
              </li>
            ))}
          </ul>

          <h3>Where it ships from</h3>
          <ol className="shipments">
            {shipments.map((n, i) => (
              <li key={n.location_id}>
                <div className="shipment-head"><strong>Shipment {i + 1}</strong> · {place(n.location_id)}
                  <span className="muted"> · {km(n.distance_km)} away</span></div>
                <div className="small">{Object.entries(n.skus).map(([s, q]) => `${q} × ${name(s)}`).join(", ")}</div>
              </li>
            ))}
          </ol>
          <p className="explain">
            We hold your items at {shipments.length === 1 ? "one location, so they arrive in a single package"
              : `${shipments.length} locations — the fewest that can cover your whole cart`}
            {", "}choosing the closest such locations ({km(r.allocation.total_distance_km)} in total).
            {g && g.shipments > r.allocation.shipments
              ? ` Shipping each item from its nearest location would have needed ${g.shipments} packages.` : ""}
          </p>
          <TechDetails summary="Allocation details">
            <dl className="kv">
              <div><dt>Strategy</dt><dd className="mono">{r.allocation.strategy}</dd></div>
              <div><dt>Search</dt><dd>{r.allocation.search_complete ? "proved optimal" : "best within time budget"} · {r.allocation.expansions} expansions</dd></div>
              <div><dt>Greedy baseline</dt><dd>{g ? `${g.shipments} shipments · ${km(g.total_distance_km)}` : "—"}</dd></div>
              <div><dt>Holds</dt><dd>{r.holds.map((h) => `${h.qty}×${h.sku_id}@${h.location_id}`).join(", ")}</dd></div>
            </dl>
          </TechDetails>
        </Card>
      </div>

      <div className="stack">
        <Card title="Payment" className="cart-summary">
          <dl className="summary">
            <div className="summary-total"><dt>Total</dt><dd>{money(total)}</dd></div>
          </dl>
          {active && (
            <>
              <Button onClick={pay} busy={busy}>
                {problem?.kind === "retryable" || checkoutKey ? "Retry payment" : `Place order · ${money(total)}`}
              </Button>
              <p className="muted small">Your card is charged once, even if you press this again.</p>
            </>
          )}
          {!active && !problem && (
            <div className="alert alert-warn" role="alert">
              {r.status === "ACTIVE" || r.status === "EXPIRED"
                ? "This reservation has expired and its items were returned to stock."
                : r.status === "RELEASED" ? "This reservation was released after a declined payment."
                  : `This reservation can no longer be paid (${r.status.toLowerCase()}).`}
              <div className="row" style={{ marginTop: 8 }}><Button kind="secondary" onClick={startOver}>Back to cart</Button></div>
            </div>
          )}
          {problem && <PayProblem problem={problem} onStartOver={startOver} />}
        </Card>
        <Card title="Fulfilment locations">
          <NetworkMap locations={locations} highlights={highlights} shipTo={r.ship_to} height={320} />
        </Card>
      </div>
    </div>
  );
}

interface PayIssue {
  kind: "retryable" | "inactive" | "declined" | "failed";
  error: ApiError;
  status: number;
  order?: Order;
}

function PayProblem({ problem, onStartOver }: { problem: PayIssue; onStartOver: () => void }) {
  if (problem.kind === "declined" && problem.order) {
    const o = problem.order;
    return (
      <div className="alert alert-bad" role="alert">
        <strong>Your payment was declined.</strong>
        <div>No money was taken and the reserved items were released back to stock. Your cart is unchanged, so you
          can reserve again.</div>
        <div className="row small" style={{ marginTop: 6 }}>
          Order <Badge value={o.status} /> · payment <Badge value={o.payment_status} />
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <a href={`#/shop/orders/${o.order_id}`}>View order</a>
          <Button kind="secondary" onClick={onStartOver}>Back to cart</Button>
        </div>
      </div>
    );
  }
  if (problem.kind === "retryable") {
    return (
      <div className="alert alert-warn" role="alert">
        <strong>We didn't get an answer from the store.</strong>
        <div>Your order may or may not have been placed. Press <em>Retry payment</em>: it resends the same request,
          so you are never charged twice.</div>
        <div className="muted small mono">{problem.status || "no response"} · {problem.error.error}</div>
      </div>
    );
  }
  if (problem.kind === "inactive") {
    return (
      <div className="alert alert-bad" role="alert">
        <strong>{problem.error.error === "RESERVATION_EXPIRED" ? "Your reservation expired." : "This reservation is no longer active."}</strong>
        <div>The held items were returned to stock. Reserve again to continue.</div>
        <div className="row" style={{ marginTop: 8 }}><Button kind="secondary" onClick={onStartOver}>Back to cart</Button></div>
      </div>
    );
  }
  return (
    <div className="alert alert-bad" role="alert">
      <strong>Checkout failed</strong> <span className="muted small mono">{problem.status} · {problem.error.error}</span>
      <div>{problem.error.message}</div>
    </div>
  );
}
