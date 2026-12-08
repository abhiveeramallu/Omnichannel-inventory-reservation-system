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

export function Spinner({ label = "Loading…" }: { label?: string }) {
  return <div className="loading" role="status"><span className="spinner" aria-hidden /> {label}</div>;
}

/** Loading / error / empty / content, in that order. */
export function PageState<T>({ data, loading, error, empty, emptyText = "Nothing here yet.", loadingText, onRetry, children }: {
  data: T | null; loading: boolean; error: { error: string; message: string; status: number } | null;
  empty?: (d: T) => boolean; emptyText?: ReactNode; loadingText?: string; onRetry?: () => void;
  children: (d: T) => ReactNode;
}) {
  if (data === null && loading) return <Spinner label={loadingText} />;
  if (data === null && error) {
    return (
      <div className="alert alert-bad" role="alert">
        <div className="alert-title"><HttpBadge status={error.status} /> <strong>{error.error}</strong></div>
        {error.message && <div>{error.message}</div>}
        {onRetry && <div className="row" style={{ marginTop: 8 }}><Button kind="secondary" onClick={onRetry}>Try again</Button></div>}
      </div>
    );
  }
  if (data === null) return <Spinner label={loadingText} />;
  if (empty?.(data)) return <Empty>{emptyText}</Empty>;
  return <>{children(data)}</>;
}

export function ConfirmDialog({ title, children, confirmLabel = "Confirm", onConfirm, onCancel, busy, danger }: {
  title: string; children: ReactNode; confirmLabel?: string; onConfirm: () => void; onCancel: () => void;
  busy?: boolean; danger?: boolean;
}) {
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        <div className="modal-body">{children}</div>
        <div className="row modal-actions">
          <Button kind="secondary" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button kind={danger ? "danger" : "primary"} onClick={onConfirm} busy={busy}>{confirmLabel}</Button>
        </div>
      </div>
    </div>
  );
}

/** Details an operator may want, folded away by default. */
export function TechDetails({ summary = "Technical details", children }: { summary?: string; children: ReactNode }) {
  return (
    <details className="tech">
      <summary>{summary}</summary>
      <div className="tech-body">{children}</div>
    </details>
  );
}
