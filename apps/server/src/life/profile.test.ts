import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, type GameResult } from "@gishin-ankin/rules";
import { MemoryStore } from "../store/memory.ts";
import type { MatchSummary } from "../room.ts";
import { LifeService } from "./service.ts";
import { ProfileService, keptFaith } from "./profile.ts";

const T0 = new Date(Date.UTC(2026, 0, 1));
const ACCOUNTS = ["a", "b", "c", "d"];
const seatsOf = () => ACCOUNTS.map((accountId, seat) => ({ seat, accountId }));

/** 1ゲーム分の記録。contributions は席の順、money は出す前の所持金 */
function game(contributions: number[], money: number[], allIn: boolean): GameResult {
  return {
    kind: allIn ? "allIn" : "normal",
    totalContribution: contributions.reduce((a, b) => a + b, 0),
    seats: contributions.map((c, i) => ({
      contribution: c,
      distributionYen: 0,
      bonusYen: 0,
      moneyBefore: money[i] ?? 0,
      moneyAfter: money[i] ?? 0,
    })),
    streakAfter: allIn ? 1 : 0,
    draw: false,
  };
}

test("裏切られても信じた回数：全額を出したのに崩れたゲームの次も、全額を出した", () => {
  const m = [100, 100, 100, 100];
  const games = [game([100, 100, 100, 0], m, false), game([100, 100, 100, 100], m, true), game([100, 0, 0, 0], m, false), game([0, 0, 0, 0], m, false)];
  assert.equal(keptFaith(games, 0), 1, "1ゲーム目のあと全額 → 数える。3ゲーム目のあと0円 → 数えない");
  assert.equal(keptFaith(games, 3), 0);
});

describe("ProfileService", () => {
  let store: MemoryStore;
  let lives: LifeService;
  let profiles: ProfileService;
  let n: number;

  beforeEach(async () => {
    store = new MemoryStore();
    n = 0;
    lives = new LifeService(store, DEFAULT_CONFIG, { startCash: 300, starterItems: ["mirror"], tutorial: false, newId: () => `id-${++n}`, random: () => 0 });
    profiles = new ProfileService(store);
    await store.tx(async (tx) => {
      for (const id of ACCOUNTS) await tx.createAccount({ id, discordId: `dev:${id}`, displayName: id, createdAt: T0 });
    });
    for (const id of ACCOUNTS) await lives.currentView(id, T0);
  });

  const summary = (money: number[], draw = false): MatchSummary => ({
    seats: money.map((m, seat) => ({ playerId: ACCOUNTS[seat] ?? "", seat, money: m, bot: false })),
    draw,
    bonusTotalYen: 0,
    remainderYen: 0,
    games: [game([100, 100, 100, 0], [100, 100, 100, 100], false), game([100, 100, 100, 100], [100, 100, 100, 100], true)],
    votes: [{ game: 1, hangedSeat: 3 }],
  });

  test("純資産と順位、試合の記録、実績", async () => {
    await lives.startMatch("m1", "real", seatsOf(), T0);
    await lives.finishMatch("m1", summary([150, 100, 80, 200]), new Date(T0.getTime() + 1000));
    const p = await profiles.profile("a");
    assert.ok(p);
    // a：現金 200（300 − 参加費100）＋ 持ち帰り150 ＝ 350
    assert.deepEqual([p.netWorth, p.rank, p.players, p.days, p.bestMoneyOut, p.keptFaith], [350, 2, 4, 1, 150, 1]);
    assert.ok(p.achievements.find((x) => x.id === "faith-1")?.done);
    assert.equal(p.achievements.find((x) => x.id === "days-10")?.done, false);
  });

  test("牌譜：今の人生で終えた試合の一覧と、1試合の出資額。座っていない試合は見られない", async () => {
    await lives.startMatch("m1", "real", seatsOf(), T0);
    await lives.finishMatch("m1", summary([150, 100, 80, 200]), T0);
    const list = await profiles.records("d");
    assert.deepEqual(
      list?.map((r) => [r.matchId, r.moneyOut, r.rank, r.hanged]),
      [["m1", 200, 1, true]],
    );
    const detail = await profiles.record("a", "m1");
    assert.deepEqual(detail?.contributions[0], [100, 100, 100, 0]);
    assert.deepEqual(detail?.allIn, [false, true]);
    assert.equal(detail?.mySeat, 0);
    assert.equal(await profiles.record("a", "nope"), null);
  });

  test("人生の軌跡：人生が終わったときだけ見られ、新しい人生を始めたら見られない", async () => {
    assert.equal(await profiles.trajectory("a"), null, "生きている間は見られない");
    await lives.buyItem("a", "ledger", T0);
    await lives.startMatch("m1", "real", seatsOf(), T0);
    const life = await store.tx((tx) => tx.findAliveLife("a"));
    assert.ok(life);
    await store.tx((tx) => tx.updateLife({ ...life, cash: 0, debt: 500 }));
    await lives.finishMatch("m1", summary([0, 100, 100, 100]), T0);
    const t = await profiles.trajectory("a");
    assert.ok(t);
    assert.equal(t.days, 1);
    assert.deepEqual(t.items, ["鏡", "手帳"]);
    assert.deepEqual(t.final, { cash: 0, debt: 550, nextFee: 100 });
    await lives.startNewLifeView("a", T0);
    assert.equal(await profiles.trajectory("a"), null);
  });

  test("人生が終わったら見られない", async () => {
    const life = await store.tx((tx) => tx.findAliveLife("a"));
    assert.ok(life);
    await store.tx((tx) => tx.updateLife({ ...life, status: "ended", endedAt: T0 }));
    assert.equal(await profiles.profile("a"), null);
    assert.equal(await profiles.records("a"), null);
  });
});
