import { useState } from "react";
import { newKey } from "../api/client";
import { checkout, getOrder, getOrderEvents, getReservation } from "../api/services";
import { useData } from "../data";
import { km, money, time, TERMINAL_ORDER } from "../format";
import { useApi } from "../hooks";
import type { Order } from "../types";
import { NetworkMap, type MapHighlight } from "../components/NetworkMap";
import { StatusSteps } from "../components/StatusSteps";
import { Badge, Button, Card, Copy, Empty, ErrorBox, HttpBadge, KV, TechDetails } from "../components/ui";

const EXPLAIN: Record<string, string> = {
  PAYMENT_PENDING: "Order created; stock is held while the card is charged.",
  PAYMENT_UNKNOWN: "The provider did not answer. Stock stays held and the reconciler on either replica will ask the provider what happened — it never assumes failure.",
  PAID: "Charge approved; allocating the held units.",
  ALLOCATED: "Units committed at the held nodes; confirming.",
  CONFIRMED: "Paid and allocated. The units have left available stock.",
  PAYMENT_DECLINED: "No money was taken; the held units were released back to stock.",
};

/** Operator view of one order: saga state, fulfilment and the persisted event log. */
export function OrderDetail({ id }: { id: string }) {
  const { locations } = useData();
  const [dup, setDup] = useState<{ status: number; sameOrder: boolean; replica: string | null } | null>(null);
  const [dupBusy, setDupBusy] = useState(false);

  const order = useApi(() => getOrder(id, { quiet: true }), [id],
    { pollMs: 1500, stopWhen: (x: Order) => TERMINAL_ORDER.has(x.status) });
  const o = order.data;
  const terminal = o ? TERMINAL_ORDER.has(o.status) : false;
  // Restarts (and refetches once) when the saga finishes.
  const events = useApi(() => getOrderEvents(id, { quiet: true }), [id, terminal], { pollMs: terminal ? undefined : 1500 });
  const reservation = useApi(() => getReservation(o!.reservation_id, { quiet: true }), [o?.reservation_id, terminal],
    { enabled: !!o });

  if (!o && order.error) return <ErrorBox status={order.error.status} body={order.error} />;
  if (!o) return <Empty>Loading order…</Empty>;

  const duplicate = async () => {
    setDupBusy(true);
    const r = await checkout(o.reservation_id, newKey("dup"));
    const body = r.raw as Partial<Order> | null;
    setDup({ status: r.status, sameOrder: body?.order_id === o.order_id, replica: r.servedBy });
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
          <StatusSteps status={o.status} />
          <p className="explain">{EXPLAIN[o.status]}</p>
          <KV items={[
            ["Order id", <Copy text={o.order_id} />],
            ["Reservation", <a href={`#/ops/reservations/${o.reservation_id}`}>{o.reservation_id}</a>],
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
                      {e.detail && <TechDetails summary="detail"><pre className="json small">{JSON.stringify(e.detail, null, 2)}</pre></TechDetails>}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </Card>
      </div>
      <Card title={o.shipments.length ? "Where it ships from" : o.status === "PAYMENT_DECLINED" ? "Released holds" : "Held stock"}>
        <NetworkMap locations={locations} highlights={highlights} shipTo={res ? res.ship_to : null} height={460} />
      </Card>
    </div>
  );
}
