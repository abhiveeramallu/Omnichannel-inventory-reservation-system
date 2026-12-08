import { useMemo, useState, type ReactNode } from "react";
import { newKey, type ApiResult } from "../api/client";
import { checkout, createReservation, forceNextOutcomes, getLedger, getSkuInventory } from "../api/services";
import { Badge, Button, Card, Empty, HttpBadge } from "../components/ui";
import { useData } from "../data";
import { shortId } from "../format";
import type { ApiError, Order, Replica, Reservation } from "../types";

interface Shot {
  i: number;
  sentTo: Replica;
  result: ApiResult<unknown>;
}

const replicaFor = (i: number): Replica => (i % 2 === 0 ? "api1" : "api2");

async function availableOnline(sku: string): Promise<number> {
  const r = await getSkuInventory(sku, { quiet: true });
  return r.ok ? r.body.totals.available_online : NaN;
}

function Verdict({ pass, children }: { pass: boolean; children: ReactNode }) {
  return <div className={`alert ${pass ? "alert-good" : "alert-bad"}`}><strong>{pass ? "PASS" : "FAIL"}</strong> — {children}</div>;
}

function Shots({ shots, idOf }: { shots: Shot[]; idOf: (body: unknown) => string | undefined }) {
  return (
    <table className="table compact">
      <thead><tr><th>#</th><th>sent to</th><th>answered by</th><th>status</th><th>result</th><th className="num">ms</th></tr></thead>
      <tbody>
        {shots.map((s) => {
          const b = s.result.body as ApiError & Record<string, unknown>;
          const id = idOf(b);
          return (
            <tr key={s.i}>
              <td>{s.i + 1}</td>
              <td>{s.sentTo}</td>
              <td>{s.result.servedBy ?? "—"}</td>
              <td><HttpBadge status={s.result.status} /></td>
              <td>{id ? <span className="mono">{shortId(id)}</span> : <span className="muted">{b?.error}</span>}
                {s.result.replayed && <> <Badge value="replayed" tone="info" /></>}</td>
              <td className="num">{s.result.ms}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function SkuPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { skus } = useData();
  const sorted = useMemo(() => [...skus].sort((a, b) => a.available_online - b.available_online), [skus]);
  return (
    <select aria-label="SKU" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose a SKU (lowest stock first)…</option>
      {sorted.map((s) => (
        <option key={s.sku_id} value={s.sku_id} disabled={s.available_online === 0}>
          {s.sku_id} · {s.available_online} available online
        </option>
      ))}
    </select>
  );
}

// ------------------------------------------------------------------ 1. last unit race

function LastUnitRace() {
  const { refreshSkus } = useData();
  const [sku, setSku] = useState("");
  const [n, setN] = useState(10);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<{ before: number; after: number; shots: Shot[] } | null>(null);

  const go = async () => {
    setBusy(true);
    const before = await availableOnline(sku);
    const shots = await Promise.all(Array.from({ length: n }, async (_, i) => {
      const body = { customer_id: `racer-${i + 1}`, ship_to: { x: 500, y: 500 }, lines: [{ sku_id: sku, qty: 1 }] };
      const result: ApiResult<unknown> = await createReservation(body, newKey("race"), { replica: replicaFor(i) });
      return { i, sentTo: replicaFor(i), result };
    }));
    const after = await availableOnline(sku);
    setRun({ before, after, shots });
    refreshSkus();
    setBusy(false);
  };

  const won = run?.shots.filter((s) => s.result.status === 201).length ?? 0;
  const oos = run?.shots.filter((s) => (s.result.body as ApiError)?.error === "OUT_OF_STOCK").length ?? 0;
  const other = run ? run.shots.length - won - oos : 0;

  return (
    <Card title="1 · Race for the last units">
      <p className="muted">{n} shoppers each try to reserve 1 unit of the same SKU at the same instant, alternating
        between api1 and api2. With fewer units than shoppers, the winners must equal the units available —
        never more.</p>
      <div className="row">
        <SkuPicker value={sku} onChange={setSku} />
        <label className="inline">shoppers <input type="number" min={2} max={40} value={n} onChange={(e) => setN(Number(e.target.value))} /></label>
        <Button onClick={go} disabled={!sku || n < 2 || n > 40} busy={busy}>Start race</Button>
      </div>
      {run && (
        <>
          <Verdict pass={won <= run.before && run.after === run.before - won}>
            no oversell: {run.before} available before · {won} reserved · {oos} out of stock
            {other ? ` · ${other} other (e.g. 503 contended: safe to retry)` : ""} · {run.after} available after
          </Verdict>
          <Shots shots={run.shots} idOf={(b) => (b as Reservation)?.reservation_id} />
          <p className="muted small">The winners' holds expire on their own in 5 minutes.</p>
        </>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ 2. same key storm

function SameKeyStorm() {
  const { refreshSkus } = useData();
  const [sku, setSku] = useState("");
  const [n, setN] = useState(8);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<{ before: number; after: number; shots: Shot[]; key: string } | null>(null);

  const go = async () => {
    setBusy(true);
    const before = await availableOnline(sku);
    const key = newKey("storm");
    const body = { customer_id: "storm", ship_to: { x: 300, y: 700 }, lines: [{ sku_id: sku, qty: 1 }] };
    const shots = await Promise.all(Array.from({ length: n }, async (_, i) => ({
      i, sentTo: replicaFor(i), result: (await createReservation(body, key, { replica: replicaFor(i) })) as ApiResult<unknown>,
    })));
    const after = await availableOnline(sku);
    setRun({ before, after, shots, key });
    refreshSkus();
    setBusy(false);
  };

  const ids = new Set(run?.shots.map((s) => (s.result.body as Reservation)?.reservation_id).filter(Boolean));
  const bodies = new Set(run?.shots.filter((s) => s.result.status === 201).map((s) => JSON.stringify(s.result.body)));
  const replayed = run?.shots.filter((s) => s.result.replayed).length ?? 0;

  return (
    <Card title="2 · Same Idempotency-Key, sent many times at once">
      <p className="muted">One logical request retried {n} times concurrently on both replicas (a client retrying on
        a timeout). Exactly one reservation may exist, and every response must be identical.</p>
      <div className="row">
        <SkuPicker value={sku} onChange={setSku} />
        <label className="inline">copies <input type="number" min={2} max={30} value={n} onChange={(e) => setN(Number(e.target.value))} /></label>
        <Button onClick={go} disabled={!sku || n < 2 || n > 30} busy={busy}>Send storm</Button>
      </div>
      {run && (
        <>
          <Verdict pass={ids.size === 1 && bodies.size === 1 && run.before - run.after === 1}>
            {ids.size} distinct reservation(s) · {bodies.size} distinct response bod{bodies.size === 1 ? "y" : "ies"} ·
            {" "}{replayed} replayed · stock moved by {run.before - run.after} unit(s)
          </Verdict>
          <Shots shots={run.shots} idOf={(b) => (b as Reservation)?.reservation_id} />
        </>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ 3. duplicate checkout storm

function CheckoutStorm() {
  const { refreshSkus } = useData();
  const [sku, setSku] = useState("");
  const [n, setN] = useState(8);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<{ reservation: string; shots: Shot[]; charges: number; before: number; after: number;
    error?: string } | null>(null);

  const go = async () => {
    setBusy(true);
    const before = await availableOnline(sku);
    const res = await createReservation(
      { customer_id: "dup-checkout", ship_to: { x: 600, y: 300 }, lines: [{ sku_id: sku, qty: 1 }] }, newKey("dupres"));
    if (!res.ok) {
      setRun({ reservation: "", shots: [], charges: 0, before, after: before, error: res.body.error });
      setBusy(false);
      return;
    }
    const rid = res.body.reservation_id;
    await forceNextOutcomes(["APPROVE"]);
    const shots = await Promise.all(Array.from({ length: n }, async (_, i) => ({
      i, sentTo: replicaFor(i),
      result: (await checkout(rid, newKey("dupchk"), { replica: replicaFor(i) })) as ApiResult<unknown>,
    })));
    const lr = await getLedger();
    const ledger = lr.ok ? lr.body : {};
    const orderIds = new Set(shots.map((s) => (s.result.raw as Order | null)?.order_id).filter(Boolean));
    const charges = [...orderIds].filter((id) => ledger[id as string]).length;
    const after = await availableOnline(sku);
    setRun({ reservation: rid, shots, charges, before, after });
    refreshSkus();
    setBusy(false);
  };

  const orderIds = new Set(run?.shots.map((s) => (s.result.raw as Order | null)?.order_id).filter(Boolean));

  return (
    <Card title="3 · Duplicate checkouts of one cart">
      <p className="muted">Reserve one cart, then send {n} checkouts for it at once — each with a <em>different</em>{" "}
        Idempotency-Key, across both replicas. The database allows one order per reservation, and the payment
        attempt is claimed before charging, so there must be one order and one charge.</p>
      <div className="row">
        <SkuPicker value={sku} onChange={setSku} />
        <label className="inline">checkouts <input type="number" min={2} max={30} value={n} onChange={(e) => setN(Number(e.target.value))} /></label>
        <Button onClick={go} disabled={!sku || n < 2 || n > 30} busy={busy}>Reserve and check out ×{n}</Button>
      </div>
      {run?.error && <div className="alert alert-bad">Could not reserve: {run.error}</div>}
      {run && !run.error && (
        <>
          <Verdict pass={orderIds.size === 1 && run.charges === 1 && run.before - run.after === 1}>
            reservation <span className="mono">{shortId(run.reservation)}</span> · {orderIds.size} distinct order(s) ·
            {" "}{run.charges} charge(s) at the provider · stock {run.before} → {run.after}
          </Verdict>
          <Shots shots={run.shots} idOf={(b) => (b as Order)?.order_id} />
          {orderIds.size === 1 && <a href={`#/ops/orders/${[...orderIds][0]}`}>open the order →</a>}
        </>
      )}
    </Card>
  );
}

export function LabPage() {
  const { skus } = useData();
  return (
    <div className="stack">
      <div className="page-head">
        <h1>Concurrency lab</h1>
        <p className="muted">Experiments that try to break the system from the browser. Requests are fired in parallel
          and explicitly alternated between the two replicas.</p>
      </div>
      {!skus.length ? <Empty>Loading catalogue…</Empty> : (
        <>
          <LastUnitRace />
          <SameKeyStorm />
          <CheckoutStorm />
        </>
      )}
    </div>
  );
}
