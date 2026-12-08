/** Consistent local placeholder per SKU (the catalogue has no images). */
const HUES = [24, 200, 152, 262, 38, 340, 188, 12, 220, 96];

export function ProductImage({ sku, name, size = "md" }: { sku: string; name: string; size?: "sm" | "md" }) {
  let h = 0;
  for (const ch of sku) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = HUES[h % HUES.length];
  // "Item 32" -> "I32": initials of words, numbers kept whole.
  const initials = name.split(/\s+/).filter(Boolean).map((w) => (/^\d+$/.test(w) ? w : w[0])).join("").slice(0, 4).toUpperCase()
    || sku.slice(-3);
  return (
    <div className={`product-img product-img-${size}`} aria-hidden
      style={{ background: `linear-gradient(135deg, hsl(${hue} 45% 92%), hsl(${hue} 35% 84%))`, color: `hsl(${hue} 35% 32%)` }}>
      <span>{initials}</span>
      <small>{sku}</small>
    </div>
  );
}
