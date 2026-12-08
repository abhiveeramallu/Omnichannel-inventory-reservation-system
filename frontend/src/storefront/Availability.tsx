export function Availability({ available }: { available: number }) {
  if (available <= 0) return <span className="avail avail-out">Out of stock</span>;
  if (available < 5) return <span className="avail avail-low">Only {available} left online</span>;
  return <span className="avail avail-in">In stock · {available} available</span>;
}
