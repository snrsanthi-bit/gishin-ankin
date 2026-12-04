import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "./config.ts";
import { DEFAULT_MARKET as M, autoSellOrder, buyOre, collateralOf, marketPrice, mineKind, sellOre } from "./market.ts";

const life = (cash: number, debt = 0, nextFee = 100) => ({ cash, debt, interestAccYen: 0, nextFee });

test("相場：在庫が目標どおりなら基準価格。減ると上がり、増えると下がる。下限・上限で止まる", () => {
  assert.equal(marketPrice(M, "copper", 36), 25);
  assert.equal(marketPrice(M, "copper", 18), 50);
  assert.equal(marketPrice(M, "copper", 72), 12);
  assert.equal(marketPrice(M, "copper", 0), 100, "在庫0は上限（基準の4倍）");
  assert.equal(marketPrice(M, "copper", 10000), 6, "下限は基準の4分の1（1万円未満切り捨て）");
  assert.equal(marketPrice(M, "gold", 6), 100);
});

test("担保評価額は買値 × 担保率を切り捨て（例：25万の銅 × 110% → 27万）", () => {
  assert.equal(collateralOf(M, "copper", 25), 27);
  assert.equal(collateralOf(M, "gold", 120), 144);
});

test("買う：現金でだけ。買値は相場 × 買値倍率", () => {
  const r = buyOre(M, life(100), "silver", 50);
  assert.ok(r.ok);
  assert.equal(r.paid, 55);
  assert.equal(r.collateral, 63);
  assert.equal(r.life.cash, 45);
  assert.equal(buyOre(M, life(10), "silver", 50).ok, false);
});

test("売る：代金は先に返済に充てる。次の参加費が払えなくなる売却はできない", () => {
  const ore = { id: "o1", kind: "gold" as const, paid: 120, collateral: 144 };
  // 借金 100、売値 80 → 80 を返済、現金はそのまま
  const r = sellOre(DEFAULT_CONFIG, M, life(200, 100), ore, 100, 144);
  assert.ok(r.ok);
  assert.deepEqual([r.received, r.repaid, r.life.cash, r.life.debt], [80, 80, 200, 20]);
  // 借金 350（担保で耐えている）、現金0：売ると借金 270＋参加費100 ＞ 300 で払えない
  assert.deepEqual(sellOre(DEFAULT_CONFIG, M, life(0, 350), ore, 100, 144), {
    ok: false,
    error: "売ると次の参加費を払えなくなります",
  });
});

test("自動で売る順番：失う担保 ÷ 得る現金 が小さいものから", () => {
  const ores = [
    { id: "g", kind: "gold" as const, paid: 120, collateral: 144 },
    { id: "c", kind: "copper" as const, paid: 26, collateral: 28 },
  ];
  const order = autoSellOrder(M, ores, { copper: 25, silver: 50, gold: 100 });
  assert.deepEqual(order.map((o) => o.id), ["c", "g"]);
});

test("採掘：出現割合どおり（銅60%・銀30%・金10%）", () => {
  assert.equal(mineKind(M, 0), "copper");
  assert.equal(mineKind(M, 0.59), "copper");
  assert.equal(mineKind(M, 0.6), "silver");
  assert.equal(mineKind(M, 0.9), "gold");
  assert.equal(mineKind(M, 0.9999), "gold");
});
