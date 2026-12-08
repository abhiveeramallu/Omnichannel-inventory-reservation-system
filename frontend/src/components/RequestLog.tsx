import { useState } from "react";
import { clearLog, useClientState } from "../api/client";
import { HttpBadge } from "./ui";

/** Every call the UI made: which replica it targeted, which one answered,
 * whether it was an idempotent replay or a failover. */
export function RequestLog() {
  const { log } = useClientState();
  const [open, setOpen] = useState(false);
  return (
    <div className={`reqlog ${open ? "open" : ""}`}>
      <button className="reqlog-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>Request log</span>
        <span className="muted">{log.length} calls</span>
        {log[0] && (
          <span className="reqlog-last">
            <HttpBadge status={log[0].status} /> <span className="mono">{log[0].method} {log[0].path}</span>
          </span>
        )}
        <span className="chev">{open ? "▾" : "▴"}</span>
      </button>
      {open && (
        <div className="reqlog-body">
          <div className="reqlog-tools">
            <button className="btn btn-ghost" onClick={clearLog}>Clear</button>
          </div>
          <table className="table compact">
            <thead>
              <tr><th>time</th><th>request</th><th>sent to</th><th>answered by</th><th>status</th><th>ms</th>
                <th>Idempotency-Key</th><th>notes</th></tr>
            </thead>
            <tbody>
              {log.map((e) => (
                <tr key={e.id}>
                  <td className="mono">{e.at.toLocaleTimeString("en-US", { hour12: false })}</td>
                  <td className="mono">{e.method} {e.path}</td>
                  <td>{e.target}</td>
                  <td>{e.servedBy ?? "—"}</td>
                  <td><HttpBadge status={e.status} /></td>
                  <td className="num">{e.ms}</td>
                  <td className="mono small">{e.key ? e.key.slice(0, 20) : ""}</td>
                  <td>
                    {e.replayed && <span className="badge badge-info">replayed</span>}{" "}
                    {e.failedOver && <span className="badge badge-warn">failover</span>}{" "}
                    {e.error && <span className="muted small">{e.error.slice(0, 60)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
