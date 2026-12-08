import { useEffect, useState } from "react";
import { forceNextOutcomes, getLedger, getProviderState, getStats, listOrders, setProviderRates } from "../api/services";
import type { ApiResult } from "../api/client";
import { Badge, Button, Card, Empty, ErrorBox, Stat } from "../components/ui";
import { int, money, shortId } from "../format";
import { go, useApi } from "../hooks";
import type { PaymentOutcome } from "../types";

const OUTCOMES: { value: PaymentOutcome; label: string }[] = [
  { value: "APPROVE", label: "Approve" },
  { value: "DECLINE", label: "Decline" },
  { value: "TIMEOUT_CHARGED", label: "Timeout — card WAS charged" },
  { value: "TIMEOUT_LOST", label: "Timeout — request lost (never charged)" },
];

export function PaymentsPage() {
  const state = useApi(() => getProviderState(), [], { pollMs: 2000 });
  const ledger = useApi(() => getLedger(), [], { pollMs: 3000 });
  const stats = useApi(() => getStats({ quiet: true }), [], { pollMs: 3000 });
  const orders = useApi(() => listOrders({ limit: 200 }, { quiet: true }), [], { pollMs: 3000 });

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

  const control = async (call: Promise<ApiResult<unknown>>) => {
    const r = await call;
    setErr(r.ok ? null : { status: r.status, body: r.body });
    state.refresh();
  };

  const entries = Object.entries(ledger.data ?? {});
  const approved = entries.filter(([, p]) => p.status === "APPROVED");
  const orderById = Object.fromEntries((orders.data ?? []).map((o) => [o.order_id, o]));
  const approvedCents = approved.reduce((t, [, p]) => t + p.amount_cents, 0);
  const confirmedCents = stats.data?.confirmed_revenue_cents ?? 0;
  const byStatus = stats.data?.orders_by_status ?? {};
  const inFlight = (byStatus.PAID ?? 0) + (byStatus.ALLOCATED ?? 0);
  const unknown = byStatus.PAYMENT_UNKNOWN ?? 0;
  const pendingCharge = byStatus.PAYMENT_PENDING ?? 0;
  const declined = entries.filter(([, p]) => p.status === "DECLINED").length;
  const voided = entries.filter(([, p]) => p.status === "VOIDED").length;
  const settling = inFlight + unknown + pendingCharge > 0;
  // Per-order reconciliation over the orders we can see (latest 200).
  const ledgerMap = ledger.data ?? {};
  const IN_FLIGHT = new Set(["PAYMENT_PENDING", "PAYMENT_UNKNOWN", "PAID", "ALLOCATED"]);
  const notAtProvider = (orders.data ?? []).filter((o) => o.status === "CONFIRMED" && ledgerMap[o.order_id]?.status !== "APPROVED");
  const chargedNotConfirmed = approved.filter(([id]) => orderById[id] && orderById[id].status !== "CONFIRMED"
    && !IN_FLIGHT.has(orderById[id].status));
  const match = notAtProvider.length === 0 && chargedNotConfirmed.length === 0;
  const timeout = Math.max(0, 100 - approve - decline);

  return (
    <div className="stack">
      <div className="page-head">
        <h1>Payments</h1>
        <p className="muted">The mock provider is idempotent by payment id (= order id). A timeout is never treated as a
          failure: the order goes to PAYMENT_UNKNOWN and is reconciled by asking the provider, voiding it if the
          provider never saw the charge.</p>
      </div>

      {(ledger.error || state.error) && !ledger.data && (
        <div className="alert alert-bad">Payment provider unreachable: {(ledger.error ?? state.error)!.message || (ledger.error ?? state.error)!.error}</div>
      )}
      <div className="stats">
        <Stat label="Payments at provider" value={int(entries.length)} />
        <Stat label="Approved" value={money(approvedCents)} tone="good" hint={`${approved.length} charges`} />
        <Stat label="Declined" value={int(declined)} tone={declined ? "bad" : undefined} hint={`${voided} voided by reconciliation`} />
        <Stat label="Unknown outcomes" value={int(unknown)} tone={unknown ? "warn" : undefined}
          hint={unknown ? "orders in PAYMENT_UNKNOWN, being reconciled" : "none awaiting reconciliation"} />
        <Stat label="Confirmed revenue" value={money(confirmedCents)} tone="good" hint={`${byStatus.CONFIRMED ?? 0} orders`} />
        <Stat label="Reconciliation"
          value={!match ? "mismatch" : settling ? "settling" : "match"}
          tone={!match ? "bad" : settling ? "warn" : "good"}
          hint={!match ? `${chargedNotConfirmed.length} charged but not confirmed · ${notAtProvider.length} confirmed without an approved charge`
            : settling ? `${inFlight + unknown + pendingCharge} order(s) still in flight` : "every confirmed order has exactly its approved charge"} />
      </div>
      {notAtProvider.length > 0 && chargedNotConfirmed.length === 0 && (
        <div className="alert alert-warn">
          {notAtProvider.length} confirmed order(s) are missing from the provider's ledger. The mock provider keeps its
          ledger in memory, so this is expected after it restarts; against a real provider it would need investigation.
        </div>
      )}

      <div className="alert alert-warn sim-note">
        <strong>Simulation / testing only.</strong> The controls below drive the <em>mock</em> payment provider so that
        declines and timeouts can be demonstrated. They are not part of the customer experience.
      </div>

      <div className="grid-2">
        <Card title={<>Outcome rates for new charges <Badge value="TEST" tone="warn" /></>}>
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
            <Button onClick={() => control(setProviderRates(approve / 100, decline / 100))}
              disabled={approve + decline > 100}>Apply rates</Button>
          </div>
          <p className="muted small">Applying rates also clears any queued forced outcomes.</p>
        </Card>

        <Card title={<>Force the next outcomes <Badge value="TEST" tone="warn" /></>}>
          <p className="muted small">Queued outcomes apply to the next charges in order, whoever places them (e.g. the
            next storefront checkout).</p>
          <div className="force-grid">
            {OUTCOMES.map((o) => (
              <Button key={o.value} kind="secondary" onClick={() => control(forceNextOutcomes([o.value]))}>{o.label}</Button>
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
                <tr key={id} onClick={() => go(`ops/orders/${id}`)}>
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
