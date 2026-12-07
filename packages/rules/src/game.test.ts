import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, type RulesConfig } from "./config.ts";
import { hangSeat, newMatch, payFromSeat, resolveGame, type Contribution, type MatchState } from "./game.ts";

const cfg: RulesConfig = { ...DEFAULT_CONFIG, alphaBp: 500, gammaBp: 1500, betaBp: 10000 };
const ALL = (s: MatchState): Contribution[] => s.seats.map((x) => x.money);

test("全員が全額出資すると、(α+γ) のボーナスで全員 120万になる", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [100, 100, 100, 100]);
  assert.equal(result.kind, "allIn");
  assert.deepEqual(state.seats.map((s) => s.money), [120, 120, 120, 120]);
  assert.equal(state.streak, 1);
  assert.equal(state.bonusTotalYen, 80 * 10000);
});

test("1人だけ出資しないと、その人だけ増える（囚人のジレンマ）", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [100, 100, 100, 0]);
  assert.equal(result.kind, "normal");
  // 出資者：100 − 100 + 75 + 5 = 80、非出資者：100 + 75 = 175
  assert.deepEqual(state.seats.map((s) => s.money), [80, 80, 80, 175]);
  assert.equal(state.streak, 0);
});

test("単独出資は β のボーナス", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [40, 0, 0, 0]);
  assert.equal(result.kind, "solo");
  // 出資者：100 − 40 + 10 + 40 = 110、他：110
  assert.deepEqual(state.seats.map((s) => s.money), [110, 110, 110, 110]);
});

test("誰も出資しないと、全員が所持金の5%を払い、プールにたまる", () => {
  const { state, result } = resolveGame(cfg, newMatch(cfg), [0, 0, 0, 0]);
  assert.equal(result.kind, "none");
  assert.deepEqual(state.seats.map((s) => s.money), [95, 95, 95, 95]);
  assert.deepEqual(result.seats.map((s) => s?.penaltyYen), [50_000, 50_000, 50_000, 50_000]);
  assert.equal(state.poolYen, 200_000);
  assert.equal(state.bonusTotalYen, 0);
});

test("罰は各自の所持金に対する割合", () => {
  let s = newMatch(cfg);
  s = resolveGame(cfg, s, [100, 100, 100, 0]).state; // [80, 80, 80, 175]
  const { state } = resolveGame(cfg, s, [0, 0, 0, 0]);
  // 80 × 0.95 ＝ 76、175 × 0.95 ＝ 166.25 → 166
  assert.deepEqual(state.seats.map((x) => x.money), [76, 76, 76, 166]);
});

test("プールは、次に出資した人へ出資比率で、自分の出資額まで配られる", () => {
  let s = newMatch(cfg);
  s = resolveGame(cfg, s, [0, 0, 0, 0]).state; // 全員95、プール20万
  // 1人だけ10万：山分け2.5ずつ、β 10、プールから10（出資額まで）。残り10万は持ち越し
  const r = resolveGame(cfg, s, [10, 0, 0, 0]);
  assert.equal(r.result.seats[0]?.poolYen, 100_000);
  assert.deepEqual(r.state.seats.map((x) => x.money), [107, 97, 97, 97]); // 95−10+2.5+10+10 ＝ 107.5
  assert.equal(r.state.poolYen, 100_000);
  assert.equal(r.state.bonusTotalYen, 100_000, "プールの受け取りはボーナス総額に入らない");
  const r2 = resolveGame(cfg, r.state, [30, 10, 0, 0]);
  assert.deepEqual(r2.result.seats.map((x) => x?.poolYen), [75_000, 25_000, 0, 0]);
  assert.equal(r2.state.poolYen, 0);
});

test("吊られた席が0円：出資した人が過半数なら、取り分は freeRiderShareBp 倍（半分にした場合）", () => {
  const half = { ...cfg, freeRiderShareBp: 5000 };
  const s = hangSeat(newMatch(half), 3);
  const { state } = resolveGame(half, s, [100, 100, 100, 0]);
  // 重み 1:1:1:0.5 で300万を分ける。出資者：300÷3.5 ＝ 85.7 ＋ 5 → 90、吊られた0円の人：100 ＋ 42.8 → 142
  assert.deepEqual(state.seats.map((x) => x.money), [90, 90, 90, 142]);
  assert.equal(state.seats[3]?.hanged, true, "吊られた印は残る");
});

test("吊られた席が0円：今の設定（0）では、出資した人が過半数でも取り分なし。出資すれば今までどおり", () => {
  const s = hangSeat(newMatch(DEFAULT_CONFIG), 3);
  const zero = resolveGame(DEFAULT_CONFIG, s, [100, 100, 100, 0]).state;
  // 重み 1:1:1:0 で300万を分ける：出資者 100 ＋ ボーナス5 → 105、吊られた0円の人は 100 のまま
  assert.deepEqual(zero.seats.map((x) => x.money), [105, 105, 105, 100]);
  const paid = resolveGame(DEFAULT_CONFIG, s, [100, 100, 100, 100]).state;
  assert.deepEqual(paid.seats.map((x) => x.money), [120, 120, 120, 120]);
});

test("吊られた席が0円：出資した人が半数以下なら、取り分なし（ほかの0円の人は普通にもらう）", () => {
  const s = hangSeat(newMatch(cfg), 3);
  const { state, result } = resolveGame(cfg, s, [100, 100, 0, 0]);
  // 重み 1:1:1:0 で200万を分ける → 66.6万ずつ
  assert.deepEqual(result.seats.map((x) => x?.distributionYen), [666_666, 666_666, 666_666, 0]);
  assert.deepEqual(state.seats.map((x) => x.money), [71, 71, 166, 100]);
});

test("吊られた席でも、出資すれば今までどおり分けてもらえる", () => {
  const s = hangSeat(newMatch(cfg), 3);
  const a = resolveGame(cfg, s, [100, 100, 100, 100]).state;
  const b = resolveGame(cfg, newMatch(cfg), [100, 100, 100, 100]).state;
  assert.deepEqual(a.seats.map((x) => x.money), b.seats.map((x) => x.money));
});

test("入力は所持金の範囲に丸め、未入力は0円として扱う", () => {
  const { result } = resolveGame(cfg, newMatch(cfg), [999, -5, null, 10.7]);
  assert.deepEqual(result.seats.map((s) => s?.contribution), [100, 0, 0, 10]);
});

test("1万円未満は切り捨てて端数の積立に入る", () => {
  // S = 10 → 1人あたり 2.5万。各席 0.5万（5,000円）ずつ切り捨て
  const { state } = resolveGame(cfg, newMatch(cfg), [10, 0, 0, 0]);
  // 単独出資なので出資者は +10（β×10）。分配 2.5万 → 全員 0.5万の端数
  assert.deepEqual(state.seats.map((s) => s.money), [102, 102, 102, 102]);
  assert.equal(state.remainderYen, 4 * 5000);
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
  for (let i = 0; i < 3; i++) s = resolveGame(cfg, s, [0, 0, 0, null]).state;
  assert.equal(s.seats[3]?.forfeited, true);
  const before = s.seats[3]?.money;
  // 誰も出資しないゲームが3回続いたので、罰で 100 → 95 → 90 → 85。プールは 20＋19＋18 ＝ 57万
  const { state, result } = resolveGame(cfg, s, [80, 80, 80, 50]);
  assert.equal(result.seats[3], null);
  assert.equal(state.seats[3]?.money, before, "棄権した席の所持金は動かない");
  assert.equal(result.kind, "normal");
  // 残り3人で分配：S = 240 → 80ずつ。出資者：85 − 80 + 80 + 4 ＋ プール19 ＝ 108
  assert.deepEqual(state.seats.slice(0, 3).map((x) => x.money), [108, 108, 108]);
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

test("チュートリアルの台本（γ=0.15）の結果が設計書の試算と一致する", () => {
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
  assert.deepEqual(mine.slice(0, 4), [120, 96, 196, 168]);
  assert.equal(s.draw, true);
  assert.equal(mine.at(-1), 318);
});

test("試合内所持金から払える。足りなければ払えない。ほかの席は変わらない", () => {
  const s = payFromSeat(newMatch(cfg), 1, 20);
  assert.deepEqual(
    s.seats.map((x) => x.money),
    [100, 80, 100, 100],
  );
  assert.throws(() => payFromSeat(s, 1, 81));
  assert.throws(() => payFromSeat(s, 1, 1.5));
});
