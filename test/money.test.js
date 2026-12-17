import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAmount, splitEqual, balances, settleUp } from "../src/money.js";

test("parseAmount handles rupees, commas and paise", () => {
  assert.equal(parseAmount("1,234.5"), 123450);
  assert.equal(parseAmount("₹ 99"), 9900);
  assert.equal(parseAmount("0.01"), 1);
  for (const bad of ["", "abc", "-5", "0", "1.234", "1e5", null]) assert.equal(parseAmount(bad), null, String(bad));
});

test("splitEqual never loses a paisa", () => {
  assert.deepEqual(splitEqual(1000, 3), [334, 333, 333]);
  for (let total = 1; total < 500; total += 7) {
    for (let n = 1; n < 8; n++) assert.equal(splitEqual(total, n).reduce((a, b) => a + b, 0), total);
  }
});

test("settleUp clears every balance in at most n-1 payments", () => {
  const ids = [1, 2, 3, 4, 5];
  const entries = [
    { paidBy: 1, amount: 5000, shares: ids.map((m) => ({ memberId: m, amount: 1000 })) },
    { paidBy: 2, amount: 3000, shares: [{ memberId: 3, amount: 1500 }, { memberId: 4, amount: 1500 }] },
    { paidBy: 5, amount: 999, shares: [{ memberId: 1, amount: 333 }, { memberId: 2, amount: 333 }, { memberId: 5, amount: 333 }] },
  ];
  const net = balances(ids, entries);
  assert.equal([...net.values()].reduce((a, b) => a + b, 0), 0);
  const plan = settleUp(net);
  assert.ok(plan.length <= ids.length - 1);
  for (const p of plan) {
    net.set(p.from, net.get(p.from) + p.amount);
    net.set(p.to, net.get(p.to) - p.amount);
  }
  assert.ok([...net.values()].every((v) => v === 0));
});

import { allocate, parseWeight } from "../src/money.js";

test("allocate splits by weight and never loses a paisa", () => {
  assert.deepEqual(allocate(1000, [1, 1, 1]), [334, 333, 333]);
  assert.deepEqual(allocate(99900, [3333, 3333, 3334]), [33297, 33297, 33306]);
  for (let t = 1; t < 3000; t += 37) {
    for (const w of [[1], [1, 2], [150, 100, 7], [3333, 3333, 3334], [1, 0, 5]]) {
      assert.equal(allocate(t, w).reduce((a, b) => a + b, 0), t);
    }
  }
  assert.equal(allocate(100_000_000_00, [1, 2]).reduce((a, b) => a + b, 0), 100_000_000_00);
});

test("parseWeight reads percents and shares", () => {
  assert.equal(parseWeight("12.5%"), 1250);
  assert.equal(parseWeight("2"), 200);
  for (const bad of ["abc", "-1", "1.234", ""]) assert.equal(parseWeight(bad), null, bad);
});
