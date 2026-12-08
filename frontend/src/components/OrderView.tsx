import { useState } from "react";
import { api, newKey } from "../api";
import { useData } from "../data";
import { km, money, time, TERMINAL_ORDER } from "../format";
import { usePoll } from "../hooks";
import type { ApiError, Order, OrderEvent, Reservation } from "../types";
import { NetworkMap, type MapHighlight } from "./NetworkMap";
import { Badge, Button, Card, Copy, Empty, ErrorBox, HttpBadge, KV } from "./ui";

const EXPLAIN: Record<string, string> = {
  PAYMENT_PENDING: "Order created; stock is held while the card is charged.",
  PAYMENT_UNKNOWN: "The provider did not answer. Stock stays held and the reconciler on either replica will ask the provider what happened — it never assumes failure.",
  PAID: "Charge approved; allocating the held units.",
  ALLOCATED: "Units committed at the held nodes; confirming.",
  CONFIRMED: "Paid and allocated. The units have left available stock.",
  PAYMENT_DECLINED: "No money was taken; the held units were released back to stock.",
};

export function OrderView({ id }: { id: string }) {
  const { locations } = useData();
  const [dup, setDup] = useState<{ status: number; sameOrder: boolean; replica: string | null } | null>(null);
  const [dupBusy, setDupBusy] = useState(false);

  const order = usePoll(async () => {
    const r = await api<Order | ApiError>("GET", `/orders/${id}`, { quiet: true });
    return r;
  }, 1500, [id]);
  const o = order.data?.ok ? (order.data.body as Order) : null;
  const terminal = o ? TERMINAL_ORDER.has(o.status) : false;

  const events = usePoll(async () => {
    const r = await api<OrderEvent[]>("GET", `/orders/${id}/events`, { quiet: true });
    return r.ok ? r.body : [];
  }, terminal ? 10000 : 1500, [id, terminal]);  // restarts (and refetches) when the saga finishes

  const reservation = usePoll(async () => {
    if (!o) return null;
    const r = await api<Reservation>("GET", `/reservations/${o.reservation_id}`, { quiet: true });
    return r.ok ? r.body : null;
  }, 5000, [o?.reservation_id]);

  if (order.data && !order.data.ok) return <ErrorBox status={order.data.status} body={order.data.body} />;
  if (!o) return <Empty>Loading order…</Empty>;

  const duplicate = async () => {
    setDupBusy(true);
    const r = await api<Order>("POST", "/checkout", { body: { reservation_id: o.reservation_id }, key: newKey("dup") });
    setDup({ status: r.status, sameOrder: r.body?.order_id === o.order_id, replica: r.servedBy });
    setDupBusy(false);
  };

  const highlights: Record<string, MapHighlight[]> = {};
  for (const s of o.shipments) {
    highlights[s.location_id] = [{ role: "chosen", label: s.lines.map((l) => `${l.qty}× ${l.sku_id}`).join(", ") }];
  }
  const res = reservation.data;
  if (!o.shipments.length && res) {
    for (const h of res.holds) (highlights[h.location_id] ??= []).push({ role: "chosen", label: `held ${h.qty}× ${h.sku_id}` });
  }

  return (
    <div className="grid-2">
      <div className="stack">
        <Card title={<>Order <Badge value={o.status} /></>}
          actions={!terminal ? <span className="live"><i /> live — updating</span> : null}>
          <p className="explain">{EXPLAIN[o.status]}</p>
          <KV items={[
            ["Order id", <Copy text={o.order_id} />],
            ["Reservation", <a href={`#/reservations/${o.reservation_id}`}>{o.reservation_id}</a>],
            ["Customer", o.customer_id],
            ["Amount", money(o.amount_cents)],
            ["Payment", <Badge value={o.payment_status} />],
          ]} />
          <h3>Shipments</h3>
          {o.shipments.length === 0 ? <Empty>No units allocated{terminal ? "" : " yet"}.</Empty> : (
            <table className="table">
              <thead><tr><th>From node</th><th>Distance</th><th>Lines</th></tr></thead>
              <tbody>
                {o.shipments.map((s) => (
                  <tr key={s.location_id}>
                    <td>{s.location_id}</td>
                    <td>{km(s.distance_km)}</td>
                    <td>{s.lines.map((l) => `${l.qty}× ${l.sku_id}`).join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="row">
            <Button kind="secondary" onClick={duplicate} busy={dupBusy}
              title="POST /checkout again for the same reservation with a brand-new Idempotency-Key">
              Send a duplicate checkout (new key)
            </Button>
            {dup && (
              <span>
                <HttpBadge status={dup.status} /> from {dup.replica ?? "?"} —{" "}
                {dup.sameOrder ? <strong className="good-text">same order returned, no second charge</strong>
                  : <strong className="bad-text">different order!</strong>}
              </span>
            )}
          </div>
        </Card>
        <Card title="Saga log" actions={<span className="muted small">persisted in order_events</span>}>
          {(events.data ?? []).length === 0 ? <Empty>No events.</Empty> : (
            <ol className="timeline">
              {(events.data ?? []).map((e, i) => (
                <li key={i}>
                  <div className="tl-dot" />
                  <div>
                    <div><Badge value={e.to} /> <span className="muted small">from {e.from ?? "—"}</span></div>
                    <div className="small">
                      <span className="mono">{time(e.at)}</span> · by <strong>{e.actor}</strong>
                      {e.detail && <span className="muted"> · {Object.entries(e.detail).map(([k, v]) => `${k}: ${String(v)}`).join(", ")}</span>}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </Card>
      </div>
      <Card title={o.shipments.length ? "Where it ships from" : "Held stock"}>
        <NetworkMap locations={locations} highlights={highlights} shipTo={res ? res.ship_to : null} height={460} />
      </Card>
    </div>
  );
}
