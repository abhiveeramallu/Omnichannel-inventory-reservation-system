import { useEffect, useState } from "react";
import { api, pay } from "../api";
import { OUTCOMES } from "../components/ReservationView";
import { Badge, Button, Card, Empty, ErrorBox, Stat } from "../components/ui";
import { int, money, shortId } from "../format";
import { go, usePoll } from "../hooks";
import type { ApiError, Ledger, OrderSummary, PaymentOutcome, ProviderState, Stats } from "../types";

export function PaymentsPage() {
  const state = usePoll(async () => (await pay<ProviderState>("GET", "/_control", undefined, true)).body, 2000);
  const ledger = usePoll(async () => (await pay<Ledger>("GET", "/_ledger", undefined, true)).body ?? {}, 3000);
  const stats = usePoll(async () => (await api<Stats>("GET", "/stats", { quiet: true })).body, 3000);
  const orders = usePoll(async () => (await api<OrderSummary[]>("GET", "/orders?limit=200", { quiet: true })).body ?? [], 3000);

  const [approve, setApprove] = useState(80);
  const [decline, setDecline] = useState(15);
  const [err, setErr] = useState<{ status: number; body: unknown } | null>(null);
  const [synced, setSynced] = useState(false);

  useEffect(() => {
    if (state.data && !synced) {
      setApprove(Math.round(state.data.approve_rate * 100));
      setDecline(Math.round(state.data.decline_rate * 100));
      setSynced(true);
    }
  }, [state.data, synced]);

  const control = async (body: unknown) => {
    const r = await pay<ProviderState | ApiError>("POST", "/_control", body);
    setErr(r.ok ? null : { status: r.status, body: r.body });
    state.refresh();
  };

  const entries = Object.entries(ledger.data ?? {});
  const approved = entries.filter(([, p]) => p.status === "APPROVED");
  const approvedCents = approved.reduce((t, [, p]) => t + p.amount_cents, 0);
  const confirmedCents = stats.data?.confirmed_revenue_cents ?? 0;
  const inFlight = (stats.data?.orders_by_status.PAID ?? 0) + (stats.data?.orders_by_status.ALLOCATED ?? 0);
  const orderById = Object.fromEntries((orders.data ?? []).map((o) => [o.order_id, o]));
  const timeout = Math.max(0, 100 - approve - decline);

  return (
    <div className="stack">
      <div className="page-head">
        <h1>Payments</h1>
        <p className="muted">The mock provider is idempotent by payment id (= order id). A timeout is never treated as a
          failure: the order goes to PAYMENT_UNKNOWN and is reconciled by asking the provider, voiding it if the
          provider never saw the charge.</p>
      </div>

      <div className="stats">
        <Stat label="Payments recorded" value={int(entries.length)} />
        <Stat label="Approved" value={money(approvedCents)} tone="good" hint={`${approved.length} charges`} />
        <Stat label="Confirmed orders" value={money(confirmedCents)} tone="good" hint={`${stats.data?.orders_by_status.CONFIRMED ?? 0} orders`} />
        <Stat label="Money ↔ orders"
          value={approvedCents === confirmedCents ? "match" : inFlight ? "settling" : "mismatch"}
          tone={approvedCents === confirmedCents ? "good" : inFlight ? "warn" : "bad"}
          hint={approvedCents === confirmedCents ? "every approved charge is a confirmed order"
            : inFlight ? `${inFlight} paid order(s) still being allocated` : "investigate"} />
      </div>

      <div className="grid-2">
        <Card title="Outcome rates for new charges">
          <div className="form">
            <label htmlFor="ap">Approve %</label>
            <input id="ap" type="number" min={0} max={100} value={approve} onChange={(e) => setApprove(Number(e.target.value))} />
            <label htmlFor="de">Decline %</label>
            <input id="de" type="number" min={0} max={100} value={decline} onChange={(e) => setDecline(Number(e.target.value))} />
            <label>Timeout %</label>
            <div className="muted">{timeout}% (half charged, half lost)</div>
          </div>
          <div className="row spread">
            <span className="muted small">Current: {state.data ? `${Math.round(state.data.approve_rate * 100)}% / ${Math.round(state.data.decline_rate * 100)}%` : "…"}
              {state.data ? ` · timeouts hang ${state.data.timeout_delay_seconds}s` : ""}</span>
            <Button onClick={() => control({ approve_rate: approve / 100, decline_rate: decline / 100 })}
              disabled={approve + decline > 100}>Apply rates</Button>
          </div>
          <p className="muted small">Applying rates also clears any queued forced outcomes.</p>
        </Card>

        <Card title="Force the next outcomes">
          <div className="force-grid">
            {OUTCOMES.filter((o) => o.value).map((o) => (
              <Button key={o.value} kind="secondary" onClick={() => control({ force: [o.value as PaymentOutcome] })}>
                {o.label.replace("Force: ", "")}
              </Button>
            ))}
          </div>
          <h3>Queue</h3>
          {!state.data?.forced.length ? <Empty>Nothing queued — new charges use the rates.</Empty> : (
            <ol className="queue">{state.data.forced.map((f, i) => <li key={i}><Badge value={f} tone="info" /></li>)}</ol>
          )}
        </Card>
      </div>
      {err && <ErrorBox status={err.status} body={err.body} />}

      <Card title="Provider ledger" actions={<span className="muted small">source of truth the reconciler asks</span>}>
        {!entries.length ? <Empty>No payments yet.</Empty> : (
          <table className="table clickable">
            <thead><tr><th>Payment id (= order id)</th><th>Provider status</th><th className="num">Amount</th><th>Order status</th></tr></thead>
            <tbody>
              {entries.slice(-100).reverse().map(([id, p]) => (
                <tr key={id} onClick={() => go(`orders/${id}`)}>
                  <td className="mono">{shortId(id)}</td>
                  <td><Badge value={p.status} /></td>
                  <td className="num">{money(p.amount_cents)}</td>
                  <td>{orderById[id] ? <Badge value={orderById[id].status} /> : <span className="muted">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {entries.length > 100 && <p className="muted small">Showing the latest 100 of {entries.length}.</p>}
      </Card>
    </div>
  );
}
