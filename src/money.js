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
 * entries: [{ payers: [{ memberId, amount }], shares: [{ memberId, amount }] }]
 * (or the older { paidBy, amount } form for a single payer)
 */
export function balances(memberIds, entries) {
  const net = new Map(memberIds.map((id) => [id, 0]));
  for (const e of entries) {
    const payers = e.payers ?? [{ memberId: e.paidBy, amount: e.amount }];
    for (const p of payers) net.set(p.memberId, (net.get(p.memberId) ?? 0) + p.amount);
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

/**
 * Who owes whom directly, without simplifying: for every expense each person owes
 * the payer(s) their own share (split across several payers in proportion to what
 * each paid). Payments count against those debts. Each pair is then netted, so A
 * and B never owe each other at the same time. Totals match `balances`.
 */
export function pairwiseDebts(entries) {
  const owe = new Map(); // "from>to" -> amount
  const add = (from, to, amt) => {
    if (from === to || !amt) return;
    const k = `${from}>${to}`;
    owe.set(k, (owe.get(k) ?? 0) + amt);
  };
  for (const e of entries) {
    const payers = (e.payers ?? [{ memberId: e.paidBy, amount: e.amount }]).filter((p) => p.amount > 0);
    if (!payers.length) continue;
    for (const s of e.shares) {
      const parts = allocate(s.amount, payers.map((p) => p.amount));
      payers.forEach((p, i) => add(s.memberId, p.memberId, parts[i]));
    }
  }
  const out = [];
  const seen = new Set();
  for (const [k, v] of owe) {
    const [a, b] = k.split(">");
    const pair = [a, b].sort().join("|");
    if (seen.has(pair)) continue;
    seen.add(pair);
    const back = owe.get(`${b}>${a}`) ?? 0;
    const conv = (x) => (/^\d+$/.test(x) ? Number(x) : x);
    if (v > back) out.push({ from: conv(a), to: conv(b), amount: v - back });
    else if (back > v) out.push({ from: conv(b), to: conv(a), amount: back - v });
  }
  return out.sort((x, y) => y.amount - x.amount || String(x.from).localeCompare(String(y.from)));
}

/**
 * Split `total` paise in proportion to `weights` (percent, shares…) using the
 * largest-remainder method, so the parts always add up to exactly `total`.
 * Ties go to the earlier entry, so the result is deterministic.
 */
export function allocate(total, weights) {
  const sum = weights.reduce((a, w) => a + w, 0);
  if (sum <= 0) return weights.map(() => 0);
  const T = BigInt(total);
  const S = BigInt(sum);
  const parts = weights.map((w) => Number((T * BigInt(w)) / S));
  const rems = weights.map((w, i) => [(T * BigInt(w)) % S, i]);
  let left = total - parts.reduce((a, b) => a + b, 0);
  rems.sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] > b[0] ? -1 : 1));
  for (let k = 0; left > 0; k++, left--) parts[rems[k % rems.length][1]] += 1;
  return parts;
}

/** "12.5" -> 1250 (hundredths), for percents and share counts. null if invalid. */
export function parseWeight(input) {
  const s = String(input ?? "").replace(/[\s%,]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  const v = Number(w) * 100 + Number(f.padEnd(2, "0"));
  return Number.isSafeInteger(v) && v <= 100_000_00 ? v : null;
}
