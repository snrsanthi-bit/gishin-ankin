import { test } from "node:test";
import assert from "node:assert/strict";
import { botViewOf } from "./bots.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { hangSeat, newMatch, resolveGame, type Contribution, type GameResult, type MatchState } from "./game.ts";
import { nextFeeOf } from "./life.ts";
import { createRng } from "./random.ts";
import { LATE_OPTIONS, PATIENCE_OPTIONS, newBrain, parseBrain, replayPayoff, residentPlay, reviewMatch, type ResidentBrain } from "./resident.ts";

const cfg = DEFAULT_CONFIG;
const wealth = { cash: 300, debt: 0, nextFee: 100 };

/** 住人だけで1試合（投票なし）。牌譜と、各席の住人の選んだ手を返す */
function playMatch(brains: ResidentBrain[], rng: () => number): { games: GameResult[]; plays: { late: number; patience: number }[]; draw: boolean } {
  const plays = brains.map((b) => residentPlay(b, wealth, rng));
  let state: MatchState = newMatch(cfg, brains.length);
  const games: GameResult[] = [];
  while (!state.finished) {
    const inputs: Contribution[] = plays.map((p, i) => p.bot.decide(botViewOf(cfg, state, i, games.at(-1) ?? null)));
    const r = resolveGame(cfg, state, inputs);
    state = r.state;
    games.push(r.result);
  }
  return { games, plays: plays.map((p) => ({ late: p.late, patience: p.patience })), draw: state.draw };
}

test("生まれた頭は保存して読み戻せる。形がおかしければ読まない（生まれ直させる）", () => {
  const b = newBrain(createRng(1), "life-1");
  assert.deepEqual(parseBrain(JSON.parse(JSON.stringify(b))), b);
  assert.equal(parseBrain(null), null);
  assert.equal(parseBrain({ ...b, late: [1, 2] }), null);
  assert.equal(parseBrain({ ...b, v: 1 }), null, "古い形の頭は読まない（性格を引き直す）");
  assert.equal(b.late.length, LATE_OPTIONS.length);
  assert.equal(b.patience.length, PATIENCE_OPTIONS.length);
});

test("住人の動き：抜けどきのゲームからは0円。吊られたら出す。見限ったらその試合は出さない", () => {
  const rng = createRng(2);
  const brain = { ...newBrain(rng, null), greed: 0, forgive: 1, moodVol: 0, biasGreed: 0, biasForgive: 0 };
  // 抜けどきを8ゲーム目に固定
  const late8 = { ...brain, late: LATE_OPTIONS.map((o) => (o === 8 ? 1000 : 0)), patience: PATIENCE_OPTIONS.map((o) => (o === 99 ? 1000 : 0)) };
  const p = residentPlay(late8, wealth, rng);
  assert.equal(p.late, 8);
  const base = { gamesPerMatch: 10, drawStreak: 5, money: 100, streak: 0, isTop: false, streakBroken: false, myLastAllIn: true, lastKind: "allIn" as const, hanged: false, othersHanged: 0 };
  assert.equal(p.bot.decide({ ...base, game: 6 }), 100);
  assert.equal(p.bot.decide({ ...base, game: 7 }), 0, "8ゲーム目から0円");
  assert.equal(p.bot.decide({ ...base, game: 8, hanged: true }), 100, "吊られていたら出す");
  // 見限り1回：崩れたら、その試合はもう出さない
  const give = { ...brain, patience: PATIENCE_OPTIONS.map((o) => (o === 1 ? 1000 : 0)), late: LATE_OPTIONS.map((o) => (o === 99 ? 1000 : 0)) };
  const q = residentPlay(give, wealth, rng);
  assert.equal(q.bot.decide({ ...base, game: 1 }), 100);
  assert.equal(q.bot.decide({ ...base, game: 2, streakBroken: true, lastKind: "normal" }), 0);
  assert.equal(q.bot.decide({ ...base, game: 3, streakBroken: false, lastKind: "allIn" }), 0, "見限ったら戻らない");
});

test("吊ったら立て直す：見限ったあとでも、ほかの席が吊られたら、もう一度出す", () => {
  const rng = createRng(4);
  const brain = { ...newBrain(rng, null), greed: 0, forgive: 0, moodVol: 0, biasGreed: 0, biasForgive: 0 };
  const give = { ...brain, patience: PATIENCE_OPTIONS.map((o) => (o === 1 ? 1000 : 0)), late: LATE_OPTIONS.map((o) => (o === 99 ? 1000 : 0)) };
  const p = residentPlay(give, wealth, rng);
  const base = { gamesPerMatch: 10, drawStreak: 5, money: 100, streak: 0, isTop: false, myLastAllIn: true, hanged: false, othersHanged: 0 };
  assert.equal(p.bot.decide({ ...base, game: 1, streakBroken: true, lastKind: "normal" }), 0, "崩れたので見限る");
  assert.equal(p.bot.decide({ ...base, game: 2, streakBroken: true, lastKind: "normal" }), 0);
  assert.equal(p.bot.decide({ ...base, game: 3, streakBroken: true, lastKind: "normal", othersHanged: 1 }), 100, "怪しい席が吊られたので立て直す");
  assert.equal(p.bot.decide({ ...base, game: 4, streakBroken: false, lastKind: "allIn", othersHanged: 1 }), 100);
  assert.equal(p.bot.decide({ ...base, game: 5, streakBroken: true, lastKind: "normal", othersHanged: 1 }), 0, "また崩れたら見限る");
});

test("振り返り：実際に選んだ手で計算し直すと、実際の損得と同じになる", () => {
  // 自分は8ゲーム目から抜け、ほかの人は1ゲーム目だけ1人が0円（連続が崩れ、Drawにならない）
  let state = newMatch(cfg, 4);
  const games: GameResult[] = [];
  while (!state.finished) {
    const g = state.gamesPlayed;
    const inputs = state.seats.map((s, i) => (i === 0 ? (g + 1 >= 8 ? 0 : s.money) : i === 1 && g === 0 ? 0 : s.money));
    const r = resolveGame(cfg, state, inputs);
    state = r.state;
    games.push(r.result);
  }
  const fee = nextFeeOf(cfg, { money: 0, draw: state.draw, bonusTotalYen: state.bonusTotalYen, remainderYen: state.remainderYen }).fee;
  assert.equal(replayPayoff(cfg, games, 0, 8, 99), (state.seats[0]?.money ?? 0) - fee);
});

test("振り返り：全員が出し続けてDrawになった牌譜では、抜けどきの差は出ない（Drawの前に抜けどきが来ない）", () => {
  let state = newMatch(cfg, 4);
  const games: GameResult[] = [];
  while (!state.finished) {
    const r = resolveGame(cfg, state, state.seats.map((s) => s.money));
    state = r.state;
    games.push(r.result);
  }
  assert.equal(state.draw, true);
  const p99 = replayPayoff(cfg, games, 0, 99, 99);
  assert.equal(replayPayoff(cfg, games, 0, 7, 99), p99);
  assert.ok(p99 > 0);
});

test("住人どうしで暮らすと、協力が育ってDrawが起き、手応えは数字のまま（壊れない）", () => {
  const rng = createRng(7);
  const brains = Array.from({ length: 12 }, (_, i) => newBrain(rng, `l${i}`));
  let draws = 0;
  const N = 600;
  for (let m = 0; m < N; m++) {
    const idx = [...brains.keys()].sort(() => rng() - 0.5).slice(0, 4);
    const table = idx.map((i) => brains[i] as ResidentBrain);
    const r = playMatch(table, rng);
    if (r.draw) draws++;
    idx.forEach((bi, seat) => {
      brains[bi] = reviewMatch(brains[bi] as ResidentBrain, cfg, r.games, seat, r.plays[seat] ?? { late: 99, patience: 99 }, rng);
    });
  }
  assert.ok(draws / N > 0.2, `Draw ${draws}/${N}`);
  for (const b of brains) {
    assert.ok([...b.late, ...b.patience].every(Number.isFinite));
    assert.ok(b.matches > 0);
  }
});

test("吊られている席の住人は、BotView でそれが分かる", () => {
  const s = hangSeat(newMatch(cfg, 4), 2);
  assert.equal(botViewOf(cfg, s, 2, null).hanged, true);
  assert.equal(botViewOf(cfg, s, 1, null).hanged, false);
});
