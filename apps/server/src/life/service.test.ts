import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { DEFAULT_CONFIG, type GameResult } from "@gishin-ankin/rules";
import type { MatchSummary } from "../room.ts";
import { MemoryStore } from "../store/memory.ts";
import type { Life } from "../store/types.ts";
import { LifeService } from "./service.ts";

const T0 = new Date("2026-11-30T00:00:00Z");
const ACCOUNTS = ["a", "b", "c", "d"];
const seatsOf = (ids = ACCOUNTS) => ids.map((accountId, seat) => ({ seat, accountId }));

/** 試合の結果のまとめ。money は席の順 */
function summary(money: number[], over: Partial<MatchSummary> = {}): MatchSummary {
  return {
    seats: money.map((m, seat) => ({ playerId: ACCOUNTS[seat] ?? "", seat, money: m, bot: false })),
    draw: false,
    bonusTotalYen: 0,
    remainderYen: 0,
    games: [],
    votes: [],
    ...over,
  };
}

describe("LifeService", () => {
  let store: MemoryStore;
  let lives: LifeService;
  let n: number;

  beforeEach(async () => {
    store = new MemoryStore();
    n = 0;
    lives = new LifeService(store, DEFAULT_CONFIG, { newId: () => `life-${++n}` });
    await store.tx(async (tx) => {
      for (const id of ACCOUNTS) await tx.createAccount({ id, discordId: `dev:${id}`, displayName: id, createdAt: T0 });
    });
    for (const id of ACCOUNTS) await lives.currentLife(id, T0);
  });

  const lifeOf = async (accountId: string): Promise<Life> => {
    const life = await store.tx((tx) => tx.findLatestLife(accountId));
    assert.ok(life);
    return life;
  };
  const setMoney = (accountId: string, money: Partial<Life>) =>
    store.tx(async (tx) => {
      const life = await tx.findAliveLife(accountId);
      assert.ok(life);
      await tx.updateLife({ ...life, ...money });
    });

  test("初めての人には最初の人生を作る（300万、次の参加費100万）。2回目は同じ人生", async () => {
    const life = await lifeOf("a");
    assert.equal(life.cash, 300);
    assert.equal(life.debt, 0);
    assert.equal(life.nextFee, 100);
    assert.equal((await lives.currentLife("a", T0)).id, life.id);
    const { shop, ...view } = await lives.currentView("a", T0);
    assert.deepEqual(view, {
      status: "alive",
      cash: 300,
      debt: 0,
      interestAccYen: 0,
      nextFee: 100,
      borrowingCap: 300,
      danger: false,
      borrowNext: 0,
      matchesPlayed: 0,
      inMatch: false,
      items: ["mirror"],
    });
    assert.deepEqual(
      shop.map((s) => [s.id, s.owned]),
      [
        ["mirror", true],
        ["ledger", false],
        ["chair", false],
        ["cat", false],
      ],
    );
  });

  describe("持ち物（通販）", () => {
    test("現金で買うと、所持金が減って部屋に置かれる。同じ物は2つ買えない", async () => {
      const r = await lives.buyItem("a", "cat", T0);
      assert.ok(r.ok);
      assert.equal(r.life.cash, 150);
      assert.deepEqual(r.life.items, ["mirror", "cat"]);
      assert.equal((await lifeOf("a")).cash, 150);
      const again = await lives.buyItem("a", "cat", T0);
      assert.deepEqual(again, { ok: false, error: "猫はもう持っています" });
    });

    test("売っていない物は買えない", async () => {
      assert.equal((await lives.buyItem("a", "ore-gold", T0)).ok, false);
    });

    test("借りて買うことはできない", async () => {
      await setMoney("a", { cash: 100 });
      assert.deepEqual(await lives.buyItem("a", "cat", T0), { ok: false, error: "現金が足りません（借りて買うことはできません）" });
    });

    test("買うと次の参加費を払えなくなる買い物はできない", async () => {
      // 借金280、次の参加費100、現金150：猫を買うと現金0で、参加費をまるごと借りることになり 280+100 > 300
      await setMoney("a", { cash: 150, debt: 280 });
      assert.deepEqual(await lives.buyItem("a", "cat", T0), { ok: false, error: "買うと次の参加費を払えなくなります" });
      // 手帳（10万）なら、現金140で 280+0 ≦ 300
      assert.ok((await lives.buyItem("a", "ledger", T0)).ok);
    });

    test("試合中は買えない", async () => {
      await lives.startMatch("m1", "real", seatsOf(), T0);
      assert.deepEqual(await lives.buyItem("a", "ledger", T0), { ok: false, error: "試合中は買えません" });
    });

    test("新しい人生は、前の人生の持ち物を持っていない（鏡だけ）", async () => {
      await lives.buyItem("a", "cat", T0);
      const life = await lifeOf("a");
      await store.tx((tx) => tx.updateLife({ ...life, status: "ended", endedAt: T0 }));
      const next = await lives.startNewLifeView("a", T0);
      assert.deepEqual(next.items, ["mirror"]);
    });
  });

  test("試合の開始：参加費を払い、入場前の状態を席に残す", async () => {
    await lives.startMatch("m1", "real", seatsOf(), T0);
    const a = await lifeOf("a");
    assert.equal(a.cash, 200);
    assert.equal(a.currentMatchId, "m1");
    assert.equal(await lives.checkEntry("a"), "別の試合に入っています");
    const seats = await store.tx((tx) => tx.getSeats("m1"));
    assert.deepEqual(seats[0]?.entry, { cashBefore: 300, debtBefore: 0, interestAccYenBefore: 0, fee: 100, borrowed: 0 });
  });

  test("現金が足りなければ、足りない分を借りる", async () => {
    await setMoney("a", { cash: 30 });
    await lives.startMatch("m1", "real", seatsOf(), T0);
    const a = await lifeOf("a");
    assert.equal(a.cash, 0);
    assert.equal(a.debt, 70);
    const [seat] = await store.tx((tx) => tx.getSeats("m1"));
    assert.equal(seat?.entry?.borrowed, 70);
  });

  test("同じ試合を2回開始しても、参加費は1回しか払わない", async () => {
    await lives.startMatch("m1", "real", seatsOf(), T0);
    await assert.rejects(lives.startMatch("m1", "real", seatsOf(), T0));
    assert.equal((await lifeOf("a")).cash, 200);
  });

  test("1人でも入れなければ、誰も払わず、試合も作らない", async () => {
    await lives.startMatch("m1", "real", seatsOf(["a", "b"]), T0);
    await assert.rejects(lives.startMatch("m2", "real", seatsOf(["c", "d", "a"]), T0), /別の試合/);
    assert.equal((await lifeOf("c")).cash, 300);
    assert.equal(await store.tx((tx) => tx.getMatch("m2")), null);
  });

  test("試合の終了：持ち帰り・次の参加費を反映し、試合から出る。2回目は何もしない", async () => {
    await lives.startMatch("m1", "real", seatsOf(), T0);
    const game: GameResult = {
      kind: "normal",
      totalContribution: 100,
      seats: [
        { contribution: 100, distributionYen: 250_000, bonusYen: 50_000, moneyBefore: 100, moneyAfter: 30 },
        { contribution: 0, distributionYen: 250_000, bonusYen: 0, moneyBefore: 100, moneyAfter: 125 },
        { contribution: 0, distributionYen: 250_000, bonusYen: 0, moneyBefore: 100, moneyAfter: 125 },
        { contribution: 0, distributionYen: 250_000, bonusYen: 0, moneyBefore: 100, moneyAfter: 125 },
      ],
      streakAfter: 0,
      draw: false,
    };
    // ボーナス総額 120万 → 上乗せ 30万、端数 8万 → 割引 2万 → 次の参加費 128万
    const result = await lives.finishMatch(
      "m1",
      summary([30, 125, 125, 125], { bonusTotalYen: 1_200_000, remainderYen: 80_000, games: [game] }),
      T0,
    );
    assert.ok(result);
    assert.deepEqual(result.get("a"), {
      moneyOut: 30,
      interestAdded: 0,
      repaid: 0,
      nextFee: 128,
      surcharge: 30,
      discount: 2,
      lifeEnded: false,
      cash: 230,
      debt: 0,
      interestAccYen: 0,
    });
    const a = await lifeOf("a");
    assert.equal(a.cash, 230);
    assert.equal(a.nextFee, 128);
    assert.equal(a.matchesPlayed, 1);
    assert.equal(a.currentMatchId, null);
    const [seat] = await store.tx((tx) => tx.getSeats("m1"));
    assert.equal(seat?.settlement?.bonusReceivedYen, 50_000);
    assert.equal((await store.tx((tx) => tx.getMatch("m1")))?.status, "finished");

    assert.equal(await lives.finishMatch("m1", summary([30, 125, 125, 125]), T0), null);
    assert.equal((await lifeOf("a")).cash, 230);
  });

  test("借金には利息がつき、持ち帰ったお金で自動で返す", async () => {
    await setMoney("a", { cash: 30 });
    await lives.startMatch("m1", "real", seatsOf(), T0);
    const r = await lives.finishMatch("m1", summary([100, 100, 100, 100], { draw: true }), T0);
    // 借金 70 → 利息 7 → 77。持ち帰り 100 から 77 を返して、現金 23
    assert.deepEqual(
      { interestAdded: r?.get("a")?.interestAdded, repaid: r?.get("a")?.repaid, cash: r?.get("a")?.cash, debt: r?.get("a")?.debt },
      { interestAdded: 7, repaid: 77, cash: 23, debt: 0 },
    );
  });

  test("次の参加費を払えなくなったら人生終了。新しい人生を始められる", async () => {
    await setMoney("a", { cash: 0, debt: 200 });
    await lives.startMatch("m1", "real", seatsOf(), T0);
    // 借金 300 → 利息 30 → 330。持ち帰り 0。330 + 100 > 300 → 人生終了
    const r = await lives.finishMatch("m1", summary([0, 133, 133, 134]), T0);
    assert.equal(r?.get("a")?.lifeEnded, true);
    const ended = await lifeOf("a");
    assert.equal(ended.status, "ended");
    assert.deepEqual(ended.endedAt, T0);
    assert.match((await lives.checkEntry("a")) ?? "", /人生が終わっています/);

    const next = await lives.startNewLife("a", T0);
    assert.notEqual(next.id, ended.id);
    assert.equal(next.cash, 300);
    assert.equal(next.debt, 0);
    assert.equal((await lives.startNewLife("a", T0)).id, next.id, "何度押しても1つ");
    assert.equal((await lives.currentLife("a", T0)).id, next.id);
    assert.equal(await lives.checkEntry("a"), null);
  });

  test("まだ人生がない人が試合を探したら、最初の人生を作って入れる", async () => {
    await store.tx((tx) => tx.createAccount({ id: "e", discordId: "dev:e", displayName: "e", createdAt: T0 }));
    assert.equal(await lives.checkEntry("e"), null);
    assert.equal((await lifeOf("e")).cash, 300);
  });

  test("参加費を払えない人生は、入る前に断る", async () => {
    await setMoney("a", { cash: 0, debt: 250 });
    assert.equal(await lives.checkEntry("a"), "参加費を払えません");
  });

  test("試合の無効：入場前の状態に戻す。2回目・終了後は何もしない", async () => {
    await setMoney("a", { cash: 30, debt: 5, interestAccYen: 4000 });
    await lives.startMatch("m1", "real", seatsOf(), T0);
    assert.equal(await lives.voidMatch("m1", T0), true);
    const a = await lifeOf("a");
    assert.deepEqual(
      { cash: a.cash, debt: a.debt, acc: a.interestAccYen, inMatch: a.currentMatchId, played: a.matchesPlayed },
      { cash: 30, debt: 5, acc: 4000, inMatch: null, played: 0 },
    );
    assert.equal(await lives.voidMatch("m1", T0), false);
    assert.equal(await lives.finishMatch("m1", summary([100, 100, 100, 100]), T0), null);
    assert.equal((await lifeOf("a")).cash, 30);
  });

  test("起動時に、終わっていない試合をまとめて無効にする（何度呼んでも二重に戻さない）", async () => {
    await lives.startMatch("m1", "real", seatsOf(["a", "b"]), T0);
    await lives.startMatch("m2", "real", seatsOf(["c", "d"]), T0);
    await lives.finishMatch("m2", summary([100, 100], { draw: true }), T0);
    assert.equal(await lives.voidUnfinished(T0), 1);
    assert.equal(await lives.voidUnfinished(T0), 0);
    assert.equal((await lifeOf("a")).cash, 300);
    assert.equal((await lifeOf("c")).cash, 300); // m2 は終わっているので、払い戻しはない（200 + 持ち帰り 100）
  });
});
