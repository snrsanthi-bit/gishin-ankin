import { test } from "node:test";
import assert from "node:assert/strict";
import { borrowFor, clockwise, elapsed, skyStage, feeBreakdown, man, parseAmount, remainingSec, seatLabel, seatShape, signedMan, waitLeft, waitText } from "./format.ts";

test("円を万円で表示する", () => {
  assert.equal(man(750000), "75万");
  assert.equal(man(775000), "77.5万");
  assert.equal(man(1250), "0.13万");
  assert.equal(man(0), "0万");
});

test("自分を先頭に時計回りで並べる", () => {
  const seats = [0, 1, 2, 3].map((seat) => ({ seat }));
  assert.deepEqual(clockwise(seats, 2).map((s) => s.seat), [2, 3, 0, 1]);
  assert.deepEqual(clockwise(seats, 0).map((s) => s.seat), [0, 1, 2, 3]);
  assert.equal(seatLabel(2), "P3");
});

test("残り時間は切り上げ、0未満にならない", () => {
  assert.equal(remainingSec(10_000, 0), 10);
  assert.equal(remainingSec(10_000, 9_001), 1);
  assert.equal(remainingSec(10_000, 20_000), 0);
  assert.equal(remainingSec(null, 0), null);
});

test("入力欄の読み取り", () => {
  assert.equal(parseAmount(" 30 ", 100), 30);
  assert.equal(parseAmount("101", 100), null);
  assert.equal(parseAmount("1.5", 100), null);
  assert.equal(parseAmount("", 100), null);
  assert.equal(signedMan(147), "+147万");
  assert.equal(signedMan(-23), "−23万");
});

test("席ごとの形", () => {
  assert.deepEqual([0, 1, 2, 3].map(seatShape), ["●", "▲", "■", "◆"]);
});

test("参加費の内訳と、借りる額", () => {
  assert.deepEqual(feeBreakdown(100), { stake: 100, surcharge: 0 });
  assert.deepEqual(feeBreakdown(183), { stake: 100, surcharge: 83 });
  assert.equal(borrowFor(183, 233), 0);
  assert.equal(borrowFor(183, 50), 133);
});

test("窓の外の空：借りていなければ昼、上限に近づくほど夜", () => {
  assert.equal(skyStage(0, 300), 0);
  assert.equal(skyStage(1, 300), 1);
  assert.equal(skyStage(99, 300), 1);
  assert.equal(skyStage(100, 300), 2);
  assert.equal(skyStage(199, 300), 2);
  assert.equal(skyStage(200, 300), 3);
  assert.equal(skyStage(330, 300), 3);
  assert.equal(skyStage(10, 0), 3);
});

test("経過時間", () => {
  assert.equal(elapsed(0), "0:00");
  assert.equal(elapsed(35_900), "0:35");
  assert.equal(elapsed(725_000), "12:05");
  assert.equal(elapsed(-5), "0:00");
});

test("待ち時間を分・時間・日で出す", () => {
  assert.equal(waitText(0), "");
  assert.equal(waitText(10), "10分");
  assert.equal(waitText(9.2), "10分");
  assert.equal(waitText(90), "2時間");
  assert.equal(waitText(7 * 24 * 60), "7日");
  const now = Date.parse("2026-12-09T00:00:00Z");
  assert.equal(waitLeft("2026-12-09T00:30:00Z", now), "あと30分");
  assert.equal(waitLeft("2026-12-08T23:00:00Z", now), null);
  assert.equal(waitLeft(null, now), null);
});
