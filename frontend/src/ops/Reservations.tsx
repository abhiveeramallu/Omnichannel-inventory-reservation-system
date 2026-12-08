import { useState } from "react";
import { getReservation, listReservations } from "../api/services";
import { Badge, Card, PageState } from "../components/ui";
import { ago, remaining, shortId } from "../format";
import { go, useApi, useNow } from "../hooks";
import { ReservationDetail } from "./ReservationDetail";

const FILTERS = ["ALL", "ACTIVE", "CONFIRMED", "CONSUMED", "RELEASED", "EXPIRED"];

function Detail({ id }: { id: string }) {
  const r = useApi(() => getReservation(id, { quiet: true }), [id], { pollMs: 3000 });
  return (
    <PageState data={r.data} loading={r.loading} error={r.error} onRetry={r.refresh} loadingText="Loading reservation…">
      {(res) => <ReservationDetail reservation={res} />}
    </PageState>
  );
}

export function ReservationsPage({ id }: { id?: string }) {
  const now = useNow();
  const [filter, setFilter] = useState("ALL");
  const [lookup, setLookup] = useState("");
  const [customer, setCustomer] = useState("");
  const list = useApi(() => listReservations({ limit: 200, status: filter === "ALL" ? undefined : filter,
    customer_id: customer.trim() || undefined }, { quiet: true }), [filter, customer], { pollMs: 3000, enabled: !id });

  return (
    <div className="stack">
      <div className="page-head">
        <h1>{id ? <><a href="#/ops/reservations">Reservations</a> / <span className="mono">{shortId(id)}</span></> : "Reservations"}</h1>
        {!id && <p className="muted">ACTIVE holds expire on their own after 5 minutes: a background worker on each replica
          releases them (SELECT … FOR UPDATE SKIP LOCKED), with no API call needed.</p>}
      </div>
      {id ? <Detail id={id} /> : (
        <Card title="Recent reservations" actions={
          <div className="row">
            <form className="row" onSubmit={(e) => { e.preventDefault(); if (lookup.trim()) go(`ops/reservations/${lookup.trim()}`); }}>
              <input placeholder="Look up reservation id" value={lookup} onChange={(e) => setLookup(e.target.value)} />
            </form>
            <input aria-label="Filter by customer" placeholder="Customer ID" value={customer} onChange={(e) => setCustomer(e.target.value)} />
            <div className="seg">
              {FILTERS.map((f) => (
                <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>{f.toLowerCase()}</button>
              ))}
            </div>
          </div>}>
          <PageState data={list.data} loading={list.loading} error={list.error} onRetry={list.refresh}
            empty={(d) => d.length === 0} emptyText={`No reservations${filter !== "ALL" ? ` with status ${filter}` : ""}${customer ? ` for ${customer}` : ""}.`}>
            {(rows) => (
            <table className="table clickable">
              <thead><tr><th>Reservation</th><th>Customer</th><th>Status</th><th className="num">Units</th>
                <th className="num">Shipments</th><th>Created</th><th>Expires</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.reservation_id} onClick={() => go(`ops/reservations/${r.reservation_id}`)}>
                    <td className="mono">{shortId(r.reservation_id)}</td>
                    <td>{r.customer_id}</td>
                    <td><Badge value={r.status} /></td>
                    <td className="num">{r.units}</td>
                    <td className="num">{r.shipments ?? "—"}</td>
                    <td className="muted">{ago(r.created_at, now)}</td>
                    <td className={r.status === "ACTIVE" ? "" : "muted"}>
                      {r.status === "ACTIVE" ? `in ${remaining(r.expires_at, now)}` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            )}
          </PageState>
        </Card>
      )}
    </div>
  );
}
