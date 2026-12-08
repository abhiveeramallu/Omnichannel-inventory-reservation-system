import { getOrder, getOrderEvents, getReservation } from "../api/services";
import { ProductImage } from "../components/ProductImage";
import { StatusSteps } from "../components/StatusSteps";
import { Badge, Card, Copy, Empty, PageState } from "../components/ui";
import { useData } from "../data";
import { km, money, TERMINAL_ORDER, time } from "../format";
import { useApi } from "../hooks";
import type { Order, OrderEvent } from "../types";

/** Order is polled every POLL_MS until it reaches a terminal state. */
export const POLL_MS = 2000;

const HEADLINE: Record<string, { title: string; text: string; tone: string }> = {
  PAYMENT_PENDING: { title: "Processing your payment", text: "Your items are held while we charge your card.", tone: "info" },
  PAYMENT_UNKNOWN: {
    title: "Verifying your payment",
    text: "The payment processor didn't answer in time, so we're checking with it what happened. Your items stay "
      + "reserved meanwhile, and you will not be charged twice. This page updates by itself.",
    tone: "warn",
  },
  PAID: { title: "Payment received", text: "We're assigning your items to their shipping locations.", tone: "info" },
  ALLOCATED: { title: "Items allocated", text: "Finalising your order.", tone: "info" },
  CONFIRMED: { title: "Order confirmed", text: "Payment received and your items are allocated for shipping.", tone: "good" },
  PAYMENT_DECLINED: {
    title: "Payment declined",
    text: "No money was taken. The reserved items were released back to stock; you can reserve them again from your cart.",
    tone: "bad",
  },
};

const EVENT_TEXT: Record<string, string> = {
  PAYMENT_PENDING: "Order created, charging payment",
  PAYMENT_UNKNOWN: "No answer from the payment processor — verifying",
  PAID: "Payment approved",
  ALLOCATED: "Items allocated to shipping locations",
  CONFIRMED: "Order confirmed",
  PAYMENT_DECLINED: "Payment declined, items released",
};

export function OrderTrackingPage({ id }: { id: string }) {
  const terminal = (o: Order) => TERMINAL_ORDER.has(o.status);
  const order = useApi(() => getOrder(id, { quiet: true }), [id], { pollMs: POLL_MS, stopWhen: terminal });
  const done = order.data ? terminal(order.data) : false;
  // Events and reservation are re-read when the order settles (dep on `done`).
  const events = useApi(() => getOrderEvents(id, { quiet: true }), [id, done], { pollMs: done ? undefined : POLL_MS });
  const reservation = useApi(() => getReservation(order.data!.reservation_id, { quiet: true }),
    [order.data?.reservation_id, done], { enabled: !!order.data });

  return (
    <div className="stack">
      <div className="store-hero">
        <a href="#/shop/orders" className="small">← My orders</a>
        <h1>Order tracking</h1>
      </div>
      {!order.data && order.error && (order.error.status === 404 || order.error.status === 422) ? (
        <div className="alert alert-bad" role="alert">
          <div className="alert-title"><strong>We couldn't find that order</strong></div>
          <div>Check the link, or look it up under <a href="#/shop/orders">My orders</a>.</div>
        </div>
      ) : <PageState data={order.data} loading={order.loading} error={order.error} onRetry={order.refresh}
        loadingText="Loading your order…">
        {(o) => <OrderBody o={o} done={done} events={events.data} lines={reservation.data?.lines}
          holds={reservation.data?.holds} reservationStatus={reservation.data?.status} />}
      </PageState>}
    </div>
  );
}

function OrderBody({ o, done, events, lines, holds, reservationStatus }: {
  o: Order; done: boolean; events: OrderEvent[] | null;
  lines?: { sku_id: string; qty: number }[]; holds?: { sku_id: string; location_id: string; qty: number }[];
  reservationStatus?: string;
}) {
  const { skuById, locationById } = useData();
  const head = HEADLINE[o.status] ?? { title: o.status, text: "", tone: "info" };
  const name = (sku: string) => skuById.get(sku)?.name ?? sku;
  const place = (loc: string) => {
    const l = locationById.get(loc);
    return l ? `${l.kind === "STORE" ? "Store" : "Warehouse"} ${l.id} · ${l.name}` : loc;
  };

  return (
    <div className="checkout-layout">
      <div className="stack">
        <Card title={<>Order <Badge value={o.status} /></>}
          actions={!done ? <span className="live" aria-live="polite"><i /> updating</span> : null}>
          <div className={`status-banner tone-${head.tone}`} role="status">
            <strong>{head.title}</strong>
            <div>{head.text}</div>
          </div>
          <StatusSteps status={o.status} />
          <dl className="kv">
            <div><dt>Order ID</dt><dd><Copy text={o.order_id} /></dd></div>
            <div><dt>Reservation</dt><dd><span className="mono small">{o.reservation_id}</span>
              {reservationStatus && <> <Badge value={reservationStatus} /></>}</dd></div>
            <div><dt>Amount</dt><dd>{money(o.amount_cents)}</dd></div>
            <div><dt>Payment</dt><dd><Badge value={o.payment_status} /></dd></div>
          </dl>
        </Card>

        <Card title="Items">
          {!lines ? <Empty>Loading items…</Empty> : (
            <ul className="cart-lines compact">
              {lines.map((l) => (
                <li key={l.sku_id} className="cart-line">
                  <ProductImage sku={l.sku_id} name={name(l.sku_id)} size="sm" />
                  <div className="cart-line-info"><div className="product-name">{name(l.sku_id)}</div>
                    <div className="muted small mono">{l.sku_id}</div></div>
                  <div>× {l.qty}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Shipments">
          {o.shipments.length ? (
            <ol className="shipments">
              {o.shipments.map((s, i) => (
                <li key={s.location_id}>
                  <div className="shipment-head"><strong>Shipment {i + 1}</strong> · {place(s.location_id)}
                    <span className="muted"> · {km(s.distance_km)} away</span></div>
                  <div className="small">{s.lines.map((l) => `${l.qty} × ${name(l.sku_id)}`).join(", ")}</div>
                </li>
              ))}
            </ol>
          ) : o.status === "PAYMENT_DECLINED" ? (
            <Empty>Nothing will ship: the payment was declined.</Empty>
          ) : (
            <>
              <Empty>Shipping locations are assigned once payment is confirmed.</Empty>
              {holds && holds.length > 0 && (
                <p className="muted small">Currently reserved at: {[...new Set(holds.map((h) => h.location_id))].map(place).join("; ")}</p>
              )}
            </>
          )}
        </Card>
      </div>

      <Card title="Order history">
        {!events ? <Empty>Loading history…</Empty> : !events.length ? <Empty>No events yet.</Empty> : (
          <ol className="timeline">
            {events.map((e, i) => (
              <li key={i}>
                <div className="tl-dot" />
                <div>
                  <div><strong>{EVENT_TEXT[e.to] ?? e.to}</strong></div>
                  <div className="small muted"><span className="mono">{time(e.at)}</span> · <Badge value={e.to} /></div>
                </div>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}
