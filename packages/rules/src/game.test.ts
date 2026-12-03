import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, type RulesConfig } from "./config.ts";
import { newMatch, resolveGame, type Contribution, type MatchState } from "./game.ts";

const cfg: RulesConfig = { ...DEFAULT_CONFIG, alphaBp: 500, gammaBp: 1500, betaBp: 2500, freeRiderShareBp: 5000, idlePenaltyBp: 500 };
const ALL = (s: MatchState): Contribution[] => s.seats.map((x) => x.money);

test("全員が全額出資すると、(α+γ) のボーナスで全員 120万になる", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [100, 100, 100, 100]);
  assert.equal(result.kind, "allIn");
  assert.deepEqual(state.seats.map((s) => s.money), [120, 120, 120, 120]);
  assert.equal(state.streak, 1);
  assert.equal(state.bonusTotalYen, 80 * 10000);
});

test("3人が出資して1人が0円なら、0円の人が得をする（取り分は半分でも）", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [100, 100, 100, 0]);
  assert.equal(result.kind, "normal");
  // 重み 1:1:1:0.5 で300万を分ける。出資者：300÷3.5 ＝ 85.7 ＋ ボーナス5 ＝ 90.7 → 90、0円の人：100 ＋ 42.8 → 142
  assert.deepEqual(state.seats.map((s) => s.money), [90, 90, 90, 142]);
  assert.equal(state.streak, 0);
});

test("2人ずつなら、出資した人は返金＋α で、ほぼとんとん", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [100, 100, 0, 0]);
  assert.equal(result.kind, "few");
  assert.deepEqual(state.seats.map((s) => s.money), [105, 105, 100, 100]);
  assert.deepEqual(result.seats.map((s) => s?.distributionYen), [1_000_000, 1_000_000, 0, 0]);
});

test("1人だけ出資したら、返金＋β で、その人だけが得をする", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [40, 0, 0, 0]);
  assert.equal(result.kind, "solo");
  // 出資者：100 − 40 ＋ 40（返金） ＋ 10（β） ＝ 110、ほかは何も入らない
  assert.deepEqual(state.seats.map((s) => s.money), [110, 100, 100, 100]);
});

test("誰も出資しないと、全員が所持金の5%を払う", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [0, 0, 0, 0]);
  assert.equal(result.kind, "none");
  assert.deepEqual(state.seats.map((s) => s.money), [95, 95, 95, 95]);
  assert.deepEqual(result.seats.map((s) => s?.penaltyYen), [50_000, 50_000, 50_000, 50_000]);
  assert.equal(state.bonusTotalYen, 0);
});

test("罰は各自の所持金に対する割合（多く持っている人ほど多く払う）", () => {
  let s = newMatch(cfg);
  s = resolveGame(cfg, s, [100, 100, 100, 0]).state; // [90, 90, 90, 142]
  const { state } = resolveGame(cfg, s, [0, 0, 0, 0]);
  // 90 × 0.95 ＝ 85.5 → 85、142 × 0.95 ＝ 134.9 → 134
  assert.deepEqual(state.seats.map((x) => x.money), [85, 85, 85, 134]);
});

test("入力は所持金の範囲に丸め、未入力は0円として扱う", () => {
  const { result } = resolveGame(cfg, newMatch(cfg), [999, -5, null, 10.7]);
  assert.deepEqual(result.seats.map((s) => s?.contribution), [100, 0, 0, 10]);
});

test("1万円未満は切り捨てて端数の積立に入る", () => {
  // 単独出資10万：返金10＋β 2.5万 → 102.5 → 102、0.5万（5,000円）を切り捨て
  const { state } = resolveGame(cfg, newMatch(cfg), [10, 0, 0, 0]);
  assert.deepEqual(state.seats.map((s) => s.money), [102, 100, 100, 100]);
  assert.equal(state.remainderYen, 5000);
});

test("5連続で全員が全額出資すると Draw になり、平均にそろえて試合終了", () => {
  let s = newMatch(cfg);
  // 1ゲーム目だけ差をつける
  s = resolveGame(cfg, s, [100, 100, 100, 0]).state;
  for (let i = 0; i < 4; i++) {
    s = resolveGame(cfg, s, ALL(s)).state;
    assert.equal(s.draw, false);
  }
  s = resolveGame(cfg, s, ALL(s)).state;
  assert.equal(s.draw, true);
  assert.equal(s.finished, true);
  const m = s.seats.map((x) => x.money);
  assert.ok(m.every((x) => x === m[0]), "全員同じ額になる");
});

test("所持金0の席があると全員協力にならない", () => {
  let s = newMatch(cfg);
  s = resolveGame(cfg, s, [100, 0, 0, 0]).state; // 単独出資
  const seat0 = s.seats[0];
  assert.ok(seat0);
  seat0.money = 0;
  const { result } = resolveGame(cfg, s, ALL(s));
  assert.notEqual(result.kind, "allIn");
});

test("3ゲーム続けて不在で棄権。以降は残った人数で分配する", () => {
  let s = newMatch(cfg);
  // 誰も出資しないゲームが3回続くので、全員が罰で 100 → 95 → 90 → 85
  for (let i = 0; i < 3; i++) s = resolveGame(cfg, s, [0, 0, 0, null]).state;
  assert.equal(s.seats[3]?.forfeited, true);
  const before = s.seats[3]?.money;
  const { state, result } = resolveGame(cfg, s, [80, 80, 80, 50]);
  assert.equal(result.seats[3], null);
  assert.equal(state.seats[3]?.money, before, "棄権した席の所持金は動かない");
  assert.equal(result.kind, "normal");
  // 残り3人で分配：S = 240 → 80ずつ。出資者：85 − 80 + 80 + 4 = 89。
  // さらに3回分の罰がたまったプール（20＋19＋18 ＝ 57万）を出資比率で受け取る（19万ずつ）→ 108
  assert.deepEqual(state.seats.slice(0, 3).map((x) => x.money), [108, 108, 108]);
  assert.equal(state.poolYen, 0);
});

test("棄権者がいても、残った全員の全額出資で全員協力・Drawになる", () => {
  let s = newMatch(cfg);
  for (let i = 0; i < 3; i++) s = resolveGame(cfg, s, [0, 0, 0, null]).state;
  for (let i = 0; i < 5; i++) s = resolveGame(cfg, s, [...ALL(s).slice(0, 3), 0]).state;
  assert.equal(s.draw, true);
});

test("規定のゲーム数で試合が終わる", () => {
  let s = newMatch(cfg);
  for (let i = 0; i < cfg.gamesPerMatch; i++) s = resolveGame(cfg, s, [10, 0, 10, 0]).state;
  assert.equal(s.finished, true);
  assert.throws(() => resolveGame(cfg, s, [0, 0, 0, 0]));
});

// 2026-12-04 の分け方の変更で数字が変わった（チュートリアル設計の試算は作り直しが要る）
test("チュートリアルの台本（γ=0.15）：裏切り・仕返しを挟んでも Draw で終わる", () => {
  // 席0 = 自分、席1 = 2ゲーム目に裏切るBot
  let s = newMatch(cfg);
  const mine: number[] = [];
  const step = (inputs: Contribution[]) => {
    s = resolveGame(cfg, s, inputs).state;
    mine.push(s.seats[0]?.money ?? -1);
  };
  step(ALL(s)); // 1：全員が全額出資
  step([s.seats[0]!.money, 0, s.seats[2]!.money, s.seats[3]!.money]); // 2：Botが0円
  step([0, s.seats[1]!.money, s.seats[2]!.money, s.seats[3]!.money]); // 3：自分が0円
  step(ALL(s)); // 4：全員が全額出資
  for (let i = 0; i < 4 && !s.finished; i++) step(ALL(s)); // 5〜8
  assert.deepEqual(mine.slice(0, 4), [120, 108, 163, 160]);
  assert.equal(s.draw, true);
  assert.equal(mine.at(-1), 316);
});

test("誰も出資しなかった罰はプールにたまり、次に出資した人へ出資額まで配られる", () => {
  let s = newMatch(cfg);
  s = resolveGame(cfg, s, [0, 0, 0, 0]).state;
  assert.equal(s.poolYen, 4 * 50_000, "5万ずつ、4人で20万");
  // 1人だけ10万出す：返金10＋β2.5＋プールから10（自分の出資額まで）。残りの10万は持ち越し
  const r = resolveGame(cfg, s, [10, 0, 0, 0]);
  assert.equal(r.result.seats[0]?.poolYen, 100_000);
  assert.deepEqual(r.state.seats.map((x) => x.money), [95 + 2 + 10, 95, 95, 95]); // 95−10+10+2.5+10 ＝ 107.5 → 107
  assert.equal(r.state.poolYen, 100_000);
  // 次に2人が出せば、出資比率で残りを分ける
  const r2 = resolveGame(cfg, r.state, [30, 10, 0, 0]);
  assert.deepEqual(r2.result.seats.map((x) => x?.poolYen), [75_000, 25_000, 0, 0]);
  assert.equal(r2.state.poolYen, 0);
});

test("プールの受け取りはボーナス総額（次の参加費の上乗せ分）に入らない", () => {
  let s = newMatch(cfg);
  s = resolveGame(cfg, s, [0, 0, 0, 0]).state;
  const { state } = resolveGame(cfg, s, [10, 0, 0, 0]);
  assert.equal(state.bonusTotalYen, 25_000, "単独の β（10万 × 0.25）だけ");
});
