/** Order progress: Pending -> Paid -> Allocated -> Confirmed, with the failure branches. */
const STEPS = [
  { id: "PAYMENT_PENDING", label: "Payment pending" },
  { id: "PAID", label: "Paid" },
  { id: "ALLOCATED", label: "Allocated" },
  { id: "CONFIRMED", label: "Confirmed" },
];
const RANK: Record<string, number> = { PAYMENT_PENDING: 0, PAYMENT_UNKNOWN: 0, PAID: 1, ALLOCATED: 2, CONFIRMED: 3 };

export function StatusSteps({ status }: { status: string }) {
  const declined = status === "PAYMENT_DECLINED";
  const unknown = status === "PAYMENT_UNKNOWN";
  const rank = RANK[status] ?? 0;
  return (
    <ol className="steps" aria-label="Order progress">
      {STEPS.map((s, i) => {
        let cls = i < rank || status === "CONFIRMED" ? "done" : i === rank ? "current" : "todo";
        let label = s.label;
        if (i === 0 && unknown) { cls = "warn"; label = "Verifying payment"; }
        if (i === 0 && declined) { cls = "bad"; label = "Payment declined"; }
        if (declined && i > 0) cls = "todo";
        return (
          <li key={s.id} className={`step step-${cls}`} aria-current={cls === "current" || cls === "warn" ? "step" : undefined}>
            <span className="step-dot" aria-hidden>{cls === "done" ? "✓" : cls === "bad" ? "✕" : i + 1}</span>
            <span className="step-label">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}
