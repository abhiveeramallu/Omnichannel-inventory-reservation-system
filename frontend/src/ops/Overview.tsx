import { getStats, health, listOrders, listReservations } from "../api/services";
import { Badge, Card, Empty, ErrorBox, Stat } from "../components/ui";
import { ago, int, money, remaining, shortId } from "../format";
import { go, useApi, useNow, usePoll } from "../hooks";

const ORDER_STATES = ["PAYMENT_PENDING", "PAYMENT_UNKNOWN", "PAID", "ALLOCATED", "CONFIRMED", "PAYMENT_DECLINED"];
const RES_STATES = ["ACTIVE", "CONFIRMED", "CONSUMED", "RELEASED", "EXPIRED"];
const PAY_STATES = ["NONE", "APPROVED", "UNKNOWN", "DECLINED", "VOIDED"];

function ServiceCard({ name, target, role }: { name: string; target: "api1" | "api2" | "provider"; role: string }) {
  const { data } = usePoll(() => health(target), 2000);
  const up = data?.up;
  return (
    <div className={`service ${data === null ? "" : up ? "up" : "down"}`}>
      <div className="service-head"><i /> <strong>{name}</strong></div>
      <div className="muted small">{role}</div>
      <div className="service-meta">
        {data === null ? "checking…" : up ? <>healthy · {data.ms} ms{data.replica ? ` · id ${data.replica}` : ""}</> : "unreachable"}
      </div>
    </div>
  );
}

function StatusBars({ counts, order }: { counts: Record<string, number>; order: string[] }) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) return <Empty>None yet.</Empty>;
  return (
    <div className="bars">
      {order.filter((s) => counts[s]).map((s) => (
        <div key={s} className="bar-row">
          <Badge value={s} />
          <div className="bar"><span className={`bar-fill fill-${s}`} style={{ width: `${(100 * counts[s]) / total}%` }} /></div>
          <span className="num">{int(counts[s])}</span>
        </div>
      ))}
    </div>
  );
}

export function OverviewPage() {
  const now = useNow();
  const stats = useApi(() => getStats({ quiet: true }), [], { pollMs: 2500 });
  const orders = useApi(() => listOrders({ limit: 8 }, { quiet: true }), [], { pollMs: 2500 });
  const reservations = useApi(() => listReservations({ limit: 8 }, { quiet: true }), [], { pollMs: 2500 });
  const s = stats.data;
  const unknown = s?.orders_by_status.PAYMENT_UNKNOWN ?? 0;

  return (
    <div className="stack">
      <div className="page-head">
        <h1>Overview</h1>
        <p className="muted">Two stateless API replicas share one PostgreSQL database. Stock moves with atomic,
          row-level conditional updates; checkout is a saga driven by whichever replica holds its lease.</p>
      </div>

      <div className="services">
        <ServiceCard name="api1" target="api1" role="API replica" />
        <ServiceCard name="api2" target="api2" role="API replica" />
        <ServiceCard name="payment provider" target="provider" role="mock bank (idempotent by payment id)" />
      </div>

      {stats.error && !s && <ErrorBox status={stats.error.status} body={stats.error} />}
      <div className="stats">
        <Stat label="On hand" value={s ? int(s.inventory.on_hand) : "—"} hint="units across all nodes" />
        <Stat label="Available online" value={s ? int(s.inventory.available_online) : "—"} tone="good"
          hint="on hand − reserved − safety stock" />
        <Stat label="Reserved" value={s ? int(s.inventory.reserved) : "—"} tone="info" hint="held by carts and sagas" />
        <Stat label="Safety stock" value={s ? int(s.inventory.safety_stock) : "—"} hint="never sold online" />
        <Stat label="Confirmed revenue" value={s ? money(s.confirmed_revenue_cents) : "—"} tone="good" />
        <Stat label="Unknown payments" value={s ? int(unknown) : "—"} tone={unknown ? "warn" : undefined}
          hint={unknown ? "reconciler is resolving these" : "none pending"} />
      </div>

      <div className="grid-3">
        <Card title="Orders by status" actions={<a href="#/ops/orders">all orders →</a>}>
          <StatusBars counts={s?.orders_by_status ?? {}} order={ORDER_STATES} />
        </Card>
        <Card title="Reservations by status" actions={<a href="#/ops/reservations">all reservations →</a>}>
          <StatusBars counts={s?.reservations_by_status ?? {}} order={RES_STATES} />
        </Card>
        <Card title="Payments by status" actions={<a href="#/ops/payments">reconciliation →</a>}>
          <StatusBars counts={s?.payments_by_status ?? {}} order={PAY_STATES} />
        </Card>
      </div>

      <div className="grid-2">
        <Card title="Latest orders">
          {!orders.data?.length ? <Empty>No orders yet. <a href="#/shop">Place one in the storefront</a>.</Empty> : (
            <table className="table clickable">
              <thead><tr><th>Order</th><th>Status</th><th className="num">Amount</th><th>Updated</th></tr></thead>
              <tbody>
                {orders.data.map((o) => (
                  <tr key={o.order_id} onClick={() => go(`ops/orders/${o.order_id}`)}>
                    <td className="mono">{shortId(o.order_id)}</td>
                    <td><Badge value={o.status} /></td>
                    <td className="num">{money(o.amount_cents)}</td>
                    <td className="muted">{ago(o.updated_at, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="Latest reservations">
          {!reservations.data?.length ? <Empty>No reservations yet.</Empty> : (
            <table className="table clickable">
              <thead><tr><th>Reservation</th><th>Status</th><th className="num">Units</th><th>Expires</th></tr></thead>
              <tbody>
                {reservations.data.map((r) => (
                  <tr key={r.reservation_id} onClick={() => go(`ops/reservations/${r.reservation_id}`)}>
                    <td className="mono">{shortId(r.reservation_id)}</td>
                    <td><Badge value={r.status} /></td>
                    <td className="num">{r.units}</td>
                    <td className="muted">{r.status === "ACTIVE" ? `in ${remaining(r.expires_at, now)}` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  );
}
