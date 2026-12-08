import type { ReactNode } from "react";

export function Card({ title, actions, children, className = "" }: {
  title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="card-head">
          {title && <h2>{title}</h2>}
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      <div className="card-body">{children}</div>
    </section>
  );
}

export function Stat({ label, value, hint, tone }: {
  label: string; value: ReactNode; hint?: ReactNode; tone?: "good" | "warn" | "bad" | "info";
}) {
  return (
    <div className={`stat ${tone ? `tone-${tone}` : ""}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

const TONES: Record<string, string> = {
  CONFIRMED: "good", CONSUMED: "good", APPROVED: "good", ACTIVE: "info",
  PAYMENT_PENDING: "info", PAID: "info", ALLOCATED: "info",
  PAYMENT_UNKNOWN: "warn", UNKNOWN: "warn",
  PAYMENT_DECLINED: "bad", DECLINED: "bad", VOIDED: "muted", RELEASED: "muted", EXPIRED: "muted", NONE: "muted",
};

export function Badge({ value, tone }: { value: string; tone?: string }) {
  return <span className={`badge badge-${tone ?? TONES[value] ?? "muted"}`}>{value}</span>;
}

export function HttpBadge({ status }: { status: number }) {
  const tone = status === 0 ? "bad" : status < 300 ? "good" : status === 202 ? "warn" : status < 500 ? "warn" : "bad";
  return <span className={`badge badge-${tone} mono`}>{status === 0 ? "NET ERR" : status}</span>;
}

export function Button({ children, onClick, kind = "primary", disabled, busy, type = "button", title }: {
  children: ReactNode; onClick?: () => void; kind?: "primary" | "secondary" | "ghost" | "danger";
  disabled?: boolean; busy?: boolean; type?: "button" | "submit"; title?: string;
}) {
  return (
    <button type={type} className={`btn btn-${kind}`} onClick={onClick} disabled={disabled || busy} title={title}>
      {busy && <span className="spinner" aria-hidden />}
      {children}
    </button>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function ErrorBox({ body, status }: { body: unknown; status?: number }) {
  const b = (body ?? {}) as { error?: string; message?: string; details?: unknown };
  return (
    <div className="alert alert-bad" role="alert">
      <div className="alert-title">
        {status !== undefined && <HttpBadge status={status} />} <strong>{b.error ?? "Error"}</strong>
      </div>
      {b.message && <div>{b.message}</div>}
      {b.details !== undefined && <pre className="json small">{JSON.stringify(b.details, null, 2)}</pre>}
    </div>
  );
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return <span className="mono" title={title}>{children}</span>;
}

export function Copy({ text, label }: { text: string; label?: string }) {
  return (
    <button type="button" className="copy" title={`Copy ${text}`}
      onClick={() => navigator.clipboard?.writeText(text)}>
      {label ?? text}
    </button>
  );
}

export function KV({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="kv">
      {items.map(([k, v], i) => (
        <div key={i}><dt>{k}</dt><dd>{v}</dd></div>
      ))}
    </dl>
  );
}
