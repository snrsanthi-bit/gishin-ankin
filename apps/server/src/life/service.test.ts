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
    lives = new LifeService(store, DEFAULT_CONFIG, { startCash: 300, starterItems: ["mirror"], tutorial: false, newId: () => `life-${++n}` });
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
    const { shop, market, ...view } = await lives.currentView("a", T0);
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
      tutorial: null,
      collateral: 0,
      ores: [],
    });
    assert.deepEqual(
      market.map((m) => [m.kind, m.price, m.buy, m.sell, m.stock]),
      [
        ["copper", 25, 26, 23, 36],
        ["silver", 50, 55, 45, 18],
        ["gold", 100, 120, 80, 6],
      ],
      "市場は最初に目標在庫の数だけ在庫を作り、相場は基準価格から始まる",
    );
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

  describe("チュートリアル（本来の設定：初期資金100万、何も持たずに始まる）", () => {
    let t: LifeService;
    beforeEach(() => {
      t = new LifeService(store, DEFAULT_CONFIG, { newId: () => `t-${++n}`, random: () => 0 });
    });

    test("新しい人生は100万で、まずチュートリアル。終えたら鏡を買うまで本番に入れない", async () => {
      const v = await t.currentView("z", T0).catch(() => null);
      assert.equal(v, null, "アカウントがなければ作れない（前提の確認）");
      await store.tx((tx) => tx.createAccount({ id: "z", discordId: "dev:z", displayName: "z", createdAt: T0 }));
      const first = await t.currentView("z", T0);
      assert.deepEqual([first.cash, first.items, first.tutorial], [100, [], "match"]);
      assert.equal(await t.checkEntry("z", T0), "先にチュートリアルを遊んでください");
      assert.equal(await t.checkTutorial("z", T0), null);

      // チュートリアルの試合（参加費100万を払って、Drawで396万を持ち帰る）
      await t.startMatch("tut", "tutorial", [{ seat: 0, accountId: "z" }], T0);
      const out = await t.finishMatch(
        "tut",
        { seats: [{ playerId: "z", seat: 0, money: 396, bot: false }], draw: true, bonusTotalYen: 0, remainderYen: 0, games: [], votes: [] },
        T0,
      );
      assert.equal(out?.get("z")?.cash, 396);
      const after = await t.currentView("z", T0);
      assert.equal(after.tutorial, "mirror");
      assert.equal(await t.checkTutorial("z", T0), "チュートリアルはもう終わっています");
      assert.equal(await t.checkEntry("z", T0), "先にパソコン（通販）で鏡を買ってください");

      const bought = await t.buyItem("z", "mirror", T0);
      assert.ok(bought.ok);
      assert.deepEqual([bought.life.cash, bought.life.tutorial], [366, null]);
      assert.equal(await t.checkEntry("z", T0), null);
    });
  });

  describe("鉱石市場", () => {
    test("買うと現金が減り、担保評価額のぶん借入の上限が上がる。在庫が1個減る", async () => {
      const r = await lives.buyOre("a", "gold", T0);
      assert.ok(r.ok);
      assert.equal(r.life.cash, 180);
      assert.equal(r.life.collateral, 144);
      assert.equal(r.life.borrowingCap, 444);
      assert.deepEqual(
        r.life.ores.map((o) => [o.kind, o.paid, o.collateral, o.sell]),
        [["gold", 120, 144, 80]],
      );
      assert.equal(r.life.market.find((m) => m.kind === "gold")?.stock, 5);
    });

    test("売ると代金を受け取り（借金があれば先に返済）、在庫に戻る", async () => {
      const bought = await lives.buyOre("a", "silver", T0);
      assert.ok(bought.ok);
      await setMoney("a", { debt: 20 });
      const r = await lives.sellOre("a", bought.life.ores[0]?.id, T0);
      assert.ok(r.ok);
      // 売値45：20を返済して、25が現金に
      assert.deepEqual([r.life.cash, r.life.debt, r.life.ores.length], [245 + 25, 0, 0]);
      assert.equal(r.life.market.find((m) => m.kind === "silver")?.stock, 18);
    });

    test("種類だけ指定して売ると、その種類のうち損の少ないものから売る", async () => {
      await lives.buyOre("a", "copper", T0);
      await lives.buyOre("a", "gold", T0);
      const r = await lives.sellOre("a", undefined, T0, "gold");
      assert.ok(r.ok);
      assert.deepEqual(r.life.ores.map((o) => o.kind), ["copper"]);
      assert.equal((await lives.sellOre("a", undefined, T0, "silver")).ok, false, "持っていない種類は売れない");
    });

    test("持っていない鉱石は売れない。売っていない種類は買えない。在庫が0なら買えない", async () => {
      assert.equal((await lives.sellOre("a", "nope", T0)).ok, false);
      assert.equal((await lives.buyOre("a", "platinum", T0)).ok, false);
      await setMoney("a", { cash: 10000 });
      for (let i = 0; i < 6; i++) assert.ok((await lives.buyOre("a", "gold", T0)).ok);
      assert.deepEqual(await lives.buyOre("a", "gold", T0), { ok: false, error: "在庫がありません" });
    });

    test("担保があれば、限度額を超えた借金でも次の試合に入れる。担保内は金利が低い", async () => {
      await lives.buyOre("a", "gold", T0); // 担保 144
      await setMoney("a", { cash: 0, debt: 340 });
      assert.equal(await lives.checkEntry("a", T0), null, "340＋100 ≦ 300＋144");
      await setMoney("a", { cash: 0, debt: 350 });
      assert.equal(await lives.checkEntry("a", T0), "参加費を払えません", "350＋100 ＞ 300＋144");
    });

    test("本番が終わると1個採掘され、相場が計算し直される。生き残った人はその相場で取引する", async () => {
      const l = new LifeService(store, DEFAULT_CONFIG, { startCash: 300, starterItems: ["mirror"], tutorial: false, newId: () => `x-${++n}`, random: () => 0 });
      await l.currentView("a", T0);
      await l.startMatch("m1", "real", seatsOf(), T0);
      await l.finishMatch("m1", summary([100, 100, 100, 100]), T0);
      const v = await l.currentView("a", T0);
      const copper = v.market.find((m) => m.kind === "copper");
      // 在庫 36 → 37 で、相場 ⌊25×36÷37⌋ ＝ 24
      assert.deepEqual([copper?.stock, copper?.price], [37, 24]);
      assert.deepEqual(copper?.history, [25, 24], "相場の推移：最初の相場と、試合のあとの相場");
    });

    test("人生が終わると、持っていた鉱石は差し押さえ。少しずつ在庫に戻る", async () => {
      await lives.buyOre("a", "gold", T0);
      // 次の参加費を払えない状態で試合を終える
      await lives.startMatch("m1", "real", seatsOf(), T0);
      await setMoney("a", { cash: 0, debt: 500 });
      const out = await lives.finishMatch("m1", summary([0, 100, 100, 100]), T0);
      assert.equal(out?.get("a")?.lifeEnded, true);
      const seized = await store.tx((tx) => tx.countOres("seized", "gold"));
      assert.equal(seized, 1);
    });
  });

  describe("持ち物（通販）", () => {
    test("現金で買うと、所持金が減って部屋に置かれる。同じ物は2つ買えない", async () => {
      await setMoney("a", { cash: 1200 });
      const r = await lives.buyItem("a", "cat", T0);
      assert.ok(r.ok);
      assert.equal(r.life.cash, 200);
      assert.deepEqual(r.life.items, ["mirror", "cat"]);
      assert.equal((await lifeOf("a")).cash, 200);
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
      // 借金280、次の参加費100、現金500：椅子（500万）を買うと現金0で、参加費をまるごと借りることになり 280+100 > 300
      await setMoney("a", { cash: 500, debt: 280 });
      assert.deepEqual(await lives.buyItem("a", "chair", T0), { ok: false, error: "買うと次の参加費を払えなくなります" });
      // 手帳（10万）なら、現金490で 280+0 ≦ 300
      assert.ok((await lives.buyItem("a", "ledger", T0)).ok);
    });

    test("試合中は買えない", async () => {
      await lives.startMatch("m1", "real", seatsOf(), T0);
      assert.deepEqual(await lives.buyItem("a", "ledger", T0), { ok: false, error: "試合中は買えません" });
    });

    test("新しい人生は、前の人生の持ち物を持っていない（鏡だけ）", async () => {
      await lives.buyItem("a", "ledger", T0);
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
