// Money is always stored as integer paise (1/100 of a rupee) to avoid float errors.

const MAX_MINOR = 100_000_000_00; // ₹10 crore cap per entry

/** "1,234.5" -> 123450. Returns null when the text is not a positive amount. */
export function parseAmount(input) {
  if (typeof input === "number") input = String(input);
  if (typeof input !== "string") return null;
  const clean = input.replace(/[,\s₹]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const [whole, frac = ""] = clean.split(".");
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor) || minor <= 0 || minor > MAX_MINOR) return null;
  return minor;
}

/** Split `total` paise into `n` near-equal parts; the first parts absorb the leftover paise. */
export function splitEqual(total, n) {
  if (n <= 0) return [];
  const base = Math.floor(total / n);
  const rest = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rest ? 1 : 0));
}

/**
 * Net balance per member. Positive = others owe them, negative = they owe.
 * entries: [{ paidBy, amount, shares: [{ memberId, amount }] }]
 */
export function balances(memberIds, entries) {
  const net = new Map(memberIds.map((id) => [id, 0]));
  for (const e of entries) {
    net.set(e.paidBy, (net.get(e.paidBy) ?? 0) + e.amount);
    for (const s of e.shares) net.set(s.memberId, (net.get(s.memberId) ?? 0) - s.amount);
  }
  return net;
}

/**
 * Fewest-ish payments to settle everyone: repeatedly match the biggest debtor
 * with the biggest creditor. At most (members - 1) payments.
 */
export function settleUp(net) {
  const creditors = [];
  const debtors = [];
  for (const [id, v] of net) {
    if (v > 0) creditors.push({ id, v });
    else if (v < 0) debtors.push({ id, v: -v });
  }
  const byBiggest = (a, b) => b.v - a.v || String(a.id).localeCompare(String(b.id));
  const out = [];
  while (creditors.length && debtors.length) {
    creditors.sort(byBiggest);
    debtors.sort(byBiggest);
    const c = creditors[0];
    const d = debtors[0];
    const amt = Math.min(c.v, d.v);
    out.push({ from: d.id, to: c.id, amount: amt });
    c.v -= amt;
    d.v -= amt;
    if (c.v === 0) creditors.shift();
    if (d.v === 0) debtors.shift();
  }
  return out;
}
