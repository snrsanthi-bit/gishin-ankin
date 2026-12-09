/**
 * ストアの契約テスト。メモリ版と PostgreSQL 版に同じテストを流し、同じふるまいをすることを確かめる
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { AdminService } from "../life/admin.ts";
import { StandingService } from "../life/standing.ts";
import { StoreConflictError, type Account, type Life, type Match, type MatchSeat, type Store } from "./types.ts";

export type StoreFactory = {
  /** 空のストアを用意する */
  open(): Promise<Store>;
  /** 後片づけ */
  dispose(store: Store): Promise<void>;
};

const T0 = new Date("2026-11-28T00:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

const account = (n: number): Account => ({
  id: `acc-${n}`,
  discordId: `discord-${n}`,
  displayName: `name-${n}`,
  createdAt: T0,
});

const life = (n: number, over: Partial<Life> = {}): Life => ({
  id: `life-${n}`,
  accountId: `acc-${n}`,
  status: "alive",
  cash: 300,
  debt: 0,
  interestAccYen: 0,
  nextFee: 100,
  currentMatchId: null,
  matchesPlayed: 0,
  startedAt: T0,
  endedAt: null,
  ...over,
});

const match = (id: string, over: Partial<Match> = {}): Match => ({
  id,
  kind: "real",
  status: "in_progress",
  startedAt: T0,
  endedAt: null,
  draw: false,
  bonusTotalYen: 0,
  remainderYen: 0,
  record: { v: 1, games: [] },
  ...over,
});

const lifeSeat = (matchId: string, n: number): MatchSeat => ({
  matchId,
  seat: n - 1,
  accountId: `acc-${n}`,
  lifeId: `life-${n}`,
  entry: { cashBefore: 300, debtBefore: 0, interestAccYenBefore: 0, fee: 100, borrowed: 0 },
  settlement: null,
});

const conflict = (error: unknown) => error instanceof StoreConflictError;

export function storeContract(name: string, factory: StoreFactory): void {
  describe(`ストアの契約：${name}`, () => {
    let store: Store;

    beforeEach(async () => {
      store = await factory.open();
    });
    afterEach(async () => {
      await factory.dispose(store);
    });

    /** アカウント1〜n と、その生存中の人生を作る */
    const seed = (n: number) =>
      store.tx(async (tx) => {
        for (let i = 1; i <= n; i++) {
          await tx.createAccount(account(i));
          await tx.createLife(life(i));
        }
      });

    describe("アカウント", () => {
      test("作って、id と Discord の id で探せる", async () => {
        await store.tx((tx) => tx.createAccount(account(1)));
        const [byId, byDiscord, none] = await store.tx(async (tx) => [
          await tx.getAccount("acc-1"),
          await tx.findAccountByDiscordId("discord-1"),
          await tx.findAccountByDiscordId("discord-9"),
        ]);
        assert.deepEqual(byId, account(1));
        assert.deepEqual(byDiscord, account(1));
        assert.equal(none, null);
      });

      test("同じ Discord の id のアカウントは2つ作れない", async () => {
        await store.tx((tx) => tx.createAccount(account(1)));
        await assert.rejects(
          store.tx((tx) => tx.createAccount({ ...account(2), discordId: "discord-1" })),
          conflict,
        );
      });

      test("名前を変えられる", async () => {
        await store.tx((tx) => tx.createAccount(account(1)));
        await store.tx((tx) => tx.updateAccountName("acc-1", "新しい名前"));
        const a = await store.tx((tx) => tx.getAccount("acc-1"));
        assert.equal(a?.displayName, "新しい名前");
      })
      test("Bot住人のアカウントだけを作った順に並べ、頭を保存して読み戻せる", async () => {
        await store.tx(async (tx) => {
          await tx.createAccount(account(1));
          await tx.createAccount({ ...account(3), discordId: "resident:2", createdAt: at(2) });
          await tx.createAccount({ ...account(2), discordId: "resident:1", createdAt: at(1) });
        });
        const residents = await store.tx((tx) => tx.listResidentAccounts());
        assert.deepEqual(residents.map((r) => r.discordId), ["resident:1", "resident:2"]);
        assert.equal(await store.tx((tx) => tx.getResidentBrain("acc-2")), null);
        await store.tx((tx) => tx.putResidentBrain("acc-2", { v: 1, late: [1, 2] }, at(3)));
        await store.tx((tx) => tx.putResidentBrain("acc-2", { v: 1, late: [3, 4] }, at(4)));
        assert.deepEqual(await store.tx((tx) => tx.getResidentBrain("acc-2")), { v: 1, late: [3, 4] });
      });
    });

    describe("ログイン状態", () => {
      test("期限内のセッションだけ見つかり、期限切れはまとめて消せる", async () => {
        await store.tx(async (tx) => {
          await tx.createAccount(account(1));
          await tx.createSession({ tokenHash: "h1", accountId: "acc-1", createdAt: T0, expiresAt: at(10) });
          await tx.createSession({ tokenHash: "h2", accountId: "acc-1", createdAt: T0, expiresAt: at(30) });
        });
        const [before, after] = await store.tx(async (tx) => [
          await tx.findSession("h1", at(5)),
          await tx.findSession("h1", at(10)),
        ]);
        assert.equal(before?.accountId, "acc-1");
        assert.equal(after, null);

        assert.equal(await store.tx((tx) => tx.deleteExpiredSessions(at(20))), 1);
        assert.notEqual(await store.tx((tx) => tx.findSession("h2", at(20))), null);

        await store.tx((tx) => tx.deleteSession("h2"));
        assert.equal(await store.tx((tx) => tx.findSession("h2", at(20))), null);
      });

      test("ないアカウントのセッションは作れない", async () => {
        await assert.rejects(
          store.tx((tx) => tx.createSession({ tokenHash: "h", accountId: "acc-9", createdAt: T0, expiresAt: at(1) })),
          conflict,
        );
      });
    });

    describe("人生", () => {
      test("作って読み、書き換えられる", async () => {
        await seed(1);
        const read = await store.tx((tx) => tx.getLife("life-1"));
        assert.deepEqual(read, life(1));

        await store.tx((tx) => tx.updateLife({ ...life(1), cash: 120, debt: 30, interestAccYen: 5000, matchesPlayed: 1 }));
        const alive = await store.tx((tx) => tx.findAliveLife("acc-1"));
        assert.deepEqual(alive, { ...life(1), cash: 120, debt: 30, interestAccYen: 5000, matchesPlayed: 1 });
      });

      test("持ち物：人生ごとに持ち、同じ物は2つ持てない。買った順に読める", async () => {
        await seed(2);
        const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
        await store.tx(async (tx) => {
          await tx.addLifeItem({ lifeId: "life-1", item: "mirror", price: 0, boughtAt: t(1) });
          await tx.addLifeItem({ lifeId: "life-1", item: "cat", price: 150, boughtAt: t(2) });
          await tx.addLifeItem({ lifeId: "life-2", item: "ledger", price: 10, boughtAt: t(3) });
        });
        const items = await store.tx((tx) => tx.listLifeItems("life-1"));
        assert.deepEqual(
          items.map((i) => [i.item, i.price]),
          [
            ["mirror", 0],
            ["cat", 150],
          ],
        );
        await assert.rejects(
          store.tx((tx) => tx.addLifeItem({ lifeId: "life-1", item: "cat", price: 150, boughtAt: t(4) })),
          conflict,
        );
        await assert.rejects(
          store.tx((tx) => tx.addLifeItem({ lifeId: "nobody", item: "cat", price: 150, boughtAt: t(4) })),
          conflict,
        );
      });

      test("鉱石：在庫から取り出して持ち、差し押さえられる。相場と取引の相場を書ける", async () => {
        await seed(1);
        const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
        const stock = (id: string, kind: string, s: number) => ({
          id,
          kind,
          state: "stock" as const,
          lifeId: null,
          paid: null,
          collateral: null,
          boughtAt: null,
          minedAt: t(s),
        });
        await store.tx(async (tx) => {
          await tx.createOre(stock("o2", "gold", 2));
          await tx.createOre(stock("o1", "gold", 1));
          await tx.createOre(stock("o3", "copper", 3));
        });
        assert.equal(await store.tx((tx) => tx.countOres("stock", "gold")), 2);
        const taken = await store.tx(async (tx) => {
          const ore = await tx.takeOre("stock", "gold");
          assert.ok(ore);
          await tx.updateOre({ ...ore, state: "owned", lifeId: "life-1", paid: 120, collateral: 144, boughtAt: t(5) });
          return ore.id;
        });
        assert.equal(taken, "o1", "古い順に取り出す");
        const owned = await store.tx((tx) => tx.listOwnedOres("life-1"));
        assert.deepEqual(owned.map((o) => [o.id, o.paid, o.collateral]), [["o1", 120, 144]]);
        await assert.rejects(
          store.tx((tx) => tx.updateOre({ ...stock("o2", "gold", 2), state: "owned" })),
          conflict,
          "持っている鉱石には人生と値段が要る",
        );
        assert.equal(await store.tx((tx) => tx.seizeOres("life-1")), 1);
        assert.equal(await store.tx((tx) => tx.countOres("seized", "gold")), 1);
        assert.deepEqual(await store.tx((tx) => tx.listOwnedOres("life-1")), []);

        await store.tx(async (tx) => {
          await tx.saveMarket({ kind: "gold", price: 100, seizedCreditMilli: 0, updatedAt: t(1) });
          await tx.saveMarket({ kind: "gold", price: 90, seizedCreditMilli: 500, updatedAt: t(2) });
          await tx.setQuote("life-1", new Map([["gold", 90], ["copper", 25]]));
        });
        const market = await store.tx((tx) => tx.listMarket());
        assert.deepEqual(market.map((m) => [m.kind, m.price, m.seizedCreditMilli]), [["gold", 90, 500]]);
        const quote = await store.tx((tx) => tx.getQuote("life-1"));
        assert.deepEqual([quote.get("gold"), quote.get("copper")], [90, 25]);
      });

      test("賞賛・通報：同じ試合で同じ相手へは1回まで。自分には送れない", async () => {
        await seed(2);
        const t = new Date(Date.UTC(2026, 0, 1));
        await store.tx((tx) =>
          tx.createMatch(match("mr")),
        );
        const praise = { matchId: "mr", fromAccount: "acc-1", toAccount: "acc-2", createdAt: t };
        await store.tx((tx) => tx.addPraise(praise));
        await assert.rejects(store.tx((tx) => tx.addPraise(praise)), conflict);
        await assert.rejects(store.tx((tx) => tx.addPraise({ ...praise, toAccount: "acc-1" })), conflict);
        assert.equal(await store.tx((tx) => tx.countPraisesTo("acc-2")), 1);
        const report = { matchId: "mr", fromAccount: "acc-1", toAccount: "acc-2", seat: 1, status: "open" as const, decision: null, createdAt: t, resolvedAt: null };
        await store.tx((tx) => tx.addReport(report));
        await assert.rejects(store.tx((tx) => tx.addReport(report)), conflict);
      });

      test("生存中の人生は、1アカウントにつき1つだけ", async () => {
        await seed(1);
        await assert.rejects(
          store.tx((tx) => tx.createLife(life(1, { id: "life-1b" }))),
          conflict,
        );
      });

      test("前の人生が終わっていれば、新しい人生を作れる", async () => {
        await seed(1);
        await store.tx(async (tx) => {
          await tx.updateLife({ ...life(1), status: "ended", endedAt: at(60) });
          await tx.createLife(life(1, { id: "life-1b", startedAt: at(61) }));
        });
        const alive = await store.tx((tx) => tx.findAliveLife("acc-1"));
        assert.equal(alive?.id, "life-1b");
      });

      test("いちばん新しい人生（終わったものを含む）を探せる", async () => {
        assert.equal(await store.tx((tx) => tx.findLatestLife("acc-1")), null);
        await seed(1);
        await store.tx(async (tx) => {
          await tx.updateLife({ ...life(1), status: "ended", endedAt: at(60) });
        });
        assert.equal((await store.tx((tx) => tx.findLatestLife("acc-1")))?.status, "ended");
        await store.tx((tx) => tx.createLife(life(1, { id: "life-1b", startedAt: at(61) })));
        assert.equal((await store.tx((tx) => tx.findLatestLife("acc-1")))?.id, "life-1b");
      });

      test("終わった人生は試合に入っていられない", async () => {
        await seed(1);
        await store.tx((tx) => tx.createMatch(match("m1")));
        await assert.rejects(
          store.tx((tx) =>
            tx.updateLife({ ...life(1), status: "ended", endedAt: at(1), currentMatchId: "m1" }),
          ),
          conflict,
        );
      });

      test("ない試合には入れない", async () => {
        await seed(1);
        await assert.rejects(
          store.tx((tx) => tx.updateLife({ ...life(1), currentMatchId: "nope" })),
          conflict,
        );
      });

      test("お金はマイナスにできない", async () => {
        await seed(1);
        await assert.rejects(store.tx((tx) => tx.updateLife({ ...life(1), cash: -1 })), conflict);
      });

      test("固定して読むと id の順に返り、ない id は含まない", async () => {
        await seed(3);
        const lives = await store.tx((tx) => tx.lockLives(["life-3", "life-1", "life-9", "life-1"]));
        assert.deepEqual(
          lives.map((l) => l.id),
          ["life-1", "life-3"],
        );
      });

      test("同じ人生を同時に書き換えても、取りこぼさない", async () => {
        await seed(1);
        const addOne = () =>
          store.tx(async (tx) => {
            const [l] = await tx.lockLives(["life-1"]);
            assert.ok(l);
            await new Promise((resolve) => setTimeout(resolve, 20));
            await tx.updateLife({ ...l, cash: l.cash + 1 });
          });
        await Promise.all([addOne(), addOne(), addOne()]);
        const l = await store.tx((tx) => tx.getLife("life-1"));
        assert.equal(l?.cash, 303);
      });
    });

    describe("トランザクション", () => {
      test("途中で失敗したら、何も書かれない", async () => {
        await assert.rejects(
          store.tx(async (tx) => {
            await tx.createAccount(account(1));
            await tx.createLife(life(1));
            throw new Error("わざと失敗");
          }),
          /わざと失敗/,
        );
        assert.equal(await store.tx((tx) => tx.getAccount("acc-1")), null);
      });

      test("制約違反で失敗したら、それまでの書き込みも戻る", async () => {
        await seed(1);
        await assert.rejects(
          store.tx(async (tx) => {
            await tx.updateLife({ ...life(1), cash: 999 });
            await tx.createAccount({ ...account(2), discordId: "discord-1" });
          }),
          conflict,
        );
        const l = await store.tx((tx) => tx.getLife("life-1"));
        assert.equal(l?.cash, 300);
      });
    });

    describe("試合", () => {
      test("同じ id の試合は2回作れない（試合の開始を二重にしない）", async () => {
        await store.tx((tx) => tx.createMatch(match("m1")));
        await assert.rejects(store.tx((tx) => tx.createMatch(match("m1"))), conflict);
      });

      test("終了は、進行中のときだけ1回だけできる", async () => {
        await store.tx((tx) => tx.createMatch(match("m1")));
        const close = {
          endedAt: at(30),
          draw: true,
          bonusTotalYen: 1_234_567,
          remainderYen: 89_999,
          record: { v: 1 as const, games: [] },
        };
        assert.equal(await store.tx((tx) => tx.closeMatch("m1", "in_progress", "finished", close)), true);
        assert.equal(await store.tx((tx) => tx.closeMatch("m1", "in_progress", "finished", close)), false);
        assert.equal(await store.tx((tx) => tx.closeMatch("m1", "in_progress", "void", close)), false);
        assert.equal(await store.tx((tx) => tx.closeMatch("nope", "in_progress", "void", close)), false);

        const m = await store.tx((tx) => tx.getMatch("m1"));
        assert.deepEqual(m, { ...match("m1"), ...close, status: "finished" });
      });

      test("牌譜をそのまま保存して読める", async () => {
        const record = {
          v: 1 as const,
          games: [
            {
              kind: "normal" as const,
              totalContribution: 150,
              seats: [
                { contribution: 100, distributionYen: 375_000, bonusYen: 50_000, moneyBefore: 100, moneyAfter: 42 },
                null,
                { contribution: 50, distributionYen: 375_000, bonusYen: 25_000, moneyBefore: 100, moneyAfter: 90 },
                { contribution: 0, distributionYen: 375_000, bonusYen: 0, moneyBefore: 100, moneyAfter: 137 },
              ],
              streakAfter: 0,
              draw: false,
            },
          ],
        };
        await store.tx((tx) => tx.createMatch(match("m1", { record })));
        const m = await store.tx((tx) => tx.getMatch("m1"));
        assert.deepEqual(m?.record, record);
      });

      test("状態と種類で試合の id を探せる", async () => {
        await store.tx(async (tx) => {
          await tx.createMatch(match("a"));
          await tx.createMatch(match("b", { kind: "practice" }));
          await tx.createMatch(match("c", { kind: "tutorial" }));
          await tx.createMatch(match("d", { status: "finished", endedAt: at(1) }));
        });
        const ids = await store.tx((tx) => tx.listMatchIds("in_progress", ["real", "tutorial"]));
        assert.deepEqual(ids, ["a", "c"]);
      });

      test("進行中なのに終了時刻がある試合は作れない", async () => {
        await assert.rejects(store.tx((tx) => tx.createMatch(match("m1", { endedAt: at(1) }))), conflict);
      });
    });

    describe("試合の席", () => {
      test("人生の席・練習の席・Botの席を作って読める", async () => {
        await seed(2);
        await store.tx(async (tx) => {
          await tx.createMatch(match("m1"));
          await tx.createSeats([
            lifeSeat("m1", 1),
            { matchId: "m1", seat: 1, accountId: "acc-2", lifeId: null, entry: null, settlement: null },
            { matchId: "m1", seat: 2, accountId: null, lifeId: null, entry: null, settlement: null },
          ]);
        });
        const seats = await store.tx((tx) => tx.getSeats("m1"));
        assert.deepEqual(seats, [
          lifeSeat("m1", 1),
          { matchId: "m1", seat: 1, accountId: "acc-2", lifeId: null, entry: null, settlement: null },
          { matchId: "m1", seat: 2, accountId: null, lifeId: null, entry: null, settlement: null },
        ]);
      });

      test("試合後の処理の結果を書ける", async () => {
        await seed(1);
        await store.tx(async (tx) => {
          await tx.createMatch(match("m1"));
          await tx.createSeats([lifeSeat("m1", 1)]);
        });
        const settlement = {
          moneyOut: 137,
          bonusReceivedYen: 75_000,
          interestAdded: 0,
          repaid: 0,
          nextFee: 112,
          lifeEnded: false,
          cashAfter: 337,
          debtAfter: 0,
          interestAccYenAfter: 0,
        };
        await store.tx((tx) => tx.setSeatSettlement("m1", 0, settlement));
        const [seat] = await store.tx((tx) => tx.getSeats("m1"));
        assert.deepEqual(seat, { ...lifeSeat("m1", 1), settlement });
      });

      test("同じ席・同じ人生は、1つの試合に2回入れない", async () => {
        await seed(2);
        await store.tx(async (tx) => {
          await tx.createMatch(match("m1"));
          await tx.createSeats([lifeSeat("m1", 1)]);
        });
        await assert.rejects(store.tx((tx) => tx.createSeats([{ ...lifeSeat("m1", 2), seat: 0 }])), conflict);
        await assert.rejects(store.tx((tx) => tx.createSeats([{ ...lifeSeat("m1", 1), seat: 3 }])), conflict);
      });

      test("人生の席には入場の記録が要り、人生のない席には入れられない", async () => {
        await seed(1);
        await store.tx((tx) => tx.createMatch(match("m1")));
        await assert.rejects(store.tx((tx) => tx.createSeats([{ ...lifeSeat("m1", 1), entry: null }])), conflict);
        await assert.rejects(
          store.tx((tx) => tx.createSeats([{ ...lifeSeat("m1", 1), lifeId: null }])),
          conflict,
        );
        await assert.rejects(
          store.tx((tx) => tx.createSeats([{ ...lifeSeat("m1", 1), accountId: null }])),
          conflict,
        );
      });

      test("人生のない席には、試合後の処理の結果を書けない", async () => {
        await seed(1);
        await store.tx(async (tx) => {
          await tx.createMatch(match("m1"));
          await tx.createSeats([{ matchId: "m1", seat: 0, accountId: "acc-1", lifeId: null, entry: null, settlement: null }]);
        });
        await assert.rejects(
          store.tx((tx) =>
            tx.setSeatSettlement("m1", 0, {
              moneyOut: 1,
              bonusReceivedYen: 0,
              interestAdded: 0,
              repaid: 0,
              nextFee: 100,
              lifeEnded: false,
              cashAfter: 1,
              debtAfter: 0,
              interestAccYenAfter: 0,
            }),
          ),
          conflict,
        );
      });
    });

    describe("チャット", () => {
      test("保存して試合ごとに読める", async () => {
        await seed(1);
        await store.tx((tx) => tx.createMatch(match("m1")));
        const saved = await store.tx(async (tx) => [
          await tx.addChatMessage({ matchId: "m1", seat: 0, accountId: "acc-1", text: "よろしく", original: null, createdAt: at(1) }),
          await tx.addChatMessage({ matchId: "m1", seat: 0, accountId: "acc-1", text: "＊＊＊", original: "死ね", createdAt: at(2) }),
        ]);
        assert.ok(saved[0] && saved[1] && saved[0].id < saved[1].id);
        const list = await store.tx((tx) => tx.listChatMessages("m1"));
        assert.deepEqual(list, saved);
      });

      test("保存期間を過ぎたものを消す。印のある試合の分は、印の期限まで残す", async () => {
        await seed(1);
        await store.tx(async (tx) => {
          for (const id of ["old", "held", "heldExpired", "heldForever", "new"]) await tx.createMatch(match(id));
          const add = (matchId: string, minutes: number) =>
            tx.addChatMessage({ matchId, seat: 0, accountId: "acc-1", text: "x", original: null, createdAt: at(minutes) });
          await add("old", 0);
          await add("held", 0);
          await add("held", 100); // 印のある試合は、新しいものも含めて全部残す
          await add("heldExpired", 0);
          await add("heldForever", 0);
          await add("new", 100);
          await tx.addChatHold({ matchId: "held", reason: "report", holdUntil: at(1000), createdAt: at(1) });
          await tx.addChatHold({ matchId: "heldExpired", reason: "report", holdUntil: at(50), createdAt: at(1) });
          await tx.addChatHold({ matchId: "heldForever", reason: "sanction", holdUntil: null, createdAt: at(1) });
        });

        const removed = await store.tx((tx) => tx.deleteExpiredChat(at(10), at(60)));
        assert.equal(removed, 2); // old と heldExpired
        const counts = await store.tx(async (tx) => {
          const out: Record<string, number> = {};
          for (const id of ["old", "held", "heldExpired", "heldForever", "new"]) {
            out[id] = (await tx.listChatMessages(id)).length;
          }
          return out;
        });
        assert.deepEqual(counts, { old: 0, held: 2, heldExpired: 0, heldForever: 1, new: 1 });
      });

      test("アカウントごとに、期間内のものを新しい順に読める", async () => {
        await seed(2);
        await store.tx(async (tx) => {
          await tx.createMatch(match("m1"));
          await tx.createMatch(match("m2"));
          await tx.addChatMessage({ matchId: "m1", seat: 0, accountId: "acc-1", text: "古い", original: null, createdAt: at(1) });
          await tx.addChatMessage({ matchId: "m1", seat: 1, accountId: "acc-2", text: "ほかの人", original: null, createdAt: at(2) });
          await tx.addChatMessage({ matchId: "m2", seat: 0, accountId: "acc-1", text: "中", original: null, createdAt: at(3) });
          await tx.addChatMessage({ matchId: "m2", seat: 0, accountId: "acc-1", text: "新しい", original: "元", createdAt: at(4) });
        });
        const list = await store.tx((tx) => tx.listChatOfAccount("acc-1", at(1), 10));
        assert.deepEqual(list.map((m) => [m.matchId, m.text, m.original]), [["m2", "新しい", "元"], ["m2", "中", null]]);
        assert.equal((await store.tx((tx) => tx.listChatOfAccount("acc-1", at(0), 1))).length, 1);
      });
    });

    describe("処分と棄権", () => {
      test("通報を状態ごとに新しい順に読み、事案ごとに対応済みにできる", async () => {
        await seed(3);
        await store.tx(async (tx) => {
          await tx.createMatch(match("m1"));
          const r = (from: number, to: number, minutes: number) => ({
            matchId: "m1",
            fromAccount: `acc-${from}`,
            toAccount: `acc-${to}`,
            seat: to - 1,
            status: "open" as const,
            decision: null,
            createdAt: at(minutes),
            resolvedAt: null,
          });
          await tx.addReport(r(1, 3, 1));
          await tx.addReport(r(2, 3, 2));
          await tx.addReport(r(3, 1, 3));
        });
        const open = await store.tx((tx) => tx.listReports("open", 10));
        assert.deepEqual(open.map((r) => [r.fromAccount, r.toAccount]), [["acc-3", "acc-1"], ["acc-2", "acc-3"], ["acc-1", "acc-3"]]);
        assert.deepEqual((await store.tx((tx) => tx.listReportsAbout("m1", "acc-3"))).map((r) => r.fromAccount), ["acc-1", "acc-2"]);
        assert.equal(await store.tx((tx) => tx.resolveReports("m1", "acc-3", "警告", at(10))), 2);
        assert.equal(await store.tx((tx) => tx.resolveReports("m1", "acc-3", "警告", at(11))), 0, "2回目は何も変えない");
        const resolved = await store.tx((tx) => tx.listReports("resolved", 10));
        assert.deepEqual(resolved.map((r) => [r.fromAccount, r.decision, r.resolvedAt?.getTime()]), [
          ["acc-2", "警告", at(10).getTime()],
          ["acc-1", "警告", at(10).getTime()],
        ]);
        assert.equal((await store.tx((tx) => tx.listReports(null, 2))).length, 2);
      });

      test("段階を書いて読み、書き換えられる。下がらない段階は段階を超えられない", async () => {
        await seed(1);
        assert.equal(await store.tx((tx) => tx.getStanding("acc-1")), null);
        const st = {
          accountId: "acc-1",
          warningLevel: 2,
          warningFloor: 1,
          warningAt: at(1),
          forfeitLevel: 0,
          forfeitAt: null,
          blockedUntil: at(60),
          blockedReason: "warning" as const,
        };
        await store.tx((tx) => tx.putStanding(st));
        assert.deepEqual(await store.tx((tx) => tx.getStanding("acc-1")), st);
        const next = { ...st, forfeitLevel: 1, forfeitAt: at(5), blockedUntil: null, blockedReason: null };
        await store.tx((tx) => tx.putStanding(next));
        assert.deepEqual(await store.tx((tx) => tx.getStanding("acc-1")), next);
        await assert.rejects(store.tx((tx) => tx.putStanding({ ...st, warningFloor: 3 })), conflict);
        await assert.rejects(store.tx((tx) => tx.putStanding({ ...st, accountId: "acc-9" })), conflict);
      });

      test("段階を固定して読む：行がなければ空の行を作る。同時に2つ書き換えても取りこぼさない", async () => {
        await seed(1);
        const first = await store.tx((tx) => tx.lockStanding("acc-1"));
        assert.deepEqual([first.warningLevel, first.forfeitLevel, first.blockedUntil], [0, 0, null]);
        // 2つのトランザクションが、固定して読む → 少し待つ → 1つ上げて書く。固定しなければ両方が0を読み、1で終わる
        const raise = () =>
          store.tx(async (tx) => {
            const st = await tx.lockStanding("acc-1");
            await new Promise((r) => setTimeout(r, 30));
            await tx.putStanding({ ...st, warningLevel: st.warningLevel + 1 });
          });
        await Promise.all([raise(), raise()]);
        assert.equal((await store.tx((tx) => tx.getStanding("acc-1")))?.warningLevel, 2);
        await assert.rejects(store.tx((tx) => tx.lockStanding("acc-9")), conflict);
      });

      test("2人の運営が同じ事案を同時に判断しても、処分は1回だけ（段階は1つしか上がらない）", async () => {
        await seed(3);
        await store.tx(async (tx) => {
          await tx.createMatch(match("m1"));
          for (const from of [1, 2]) {
            await tx.addReport({ matchId: "m1", fromAccount: `acc-${from}`, toAccount: "acc-3", seat: 2, status: "open", decision: null, createdAt: at(from), resolvedAt: null });
          }
        });
        const admin = new AdminService(store, new StandingService(store));
        const results = await Promise.all([
          admin.decide({ matchId: "m1", accountId: "acc-3", decision: "warning", by: "運営A" }, at(10)),
          admin.decide({ matchId: "m1", accountId: "acc-3", decision: "warning", by: "運営B" }, at(10)),
        ]);
        assert.equal(results.filter((r) => r === null).length, 1, "どちらか一方だけが判断できる");
        assert.match(results.find((r) => r !== null) ?? "", /対応済み/);
        assert.equal((await store.tx((tx) => tx.getStanding("acc-3")))?.warningLevel, 1);
        assert.equal((await store.tx((tx) => tx.listSanctions("acc-3"))).length, 1);
        const cases = await admin.cases();
        assert.deepEqual(cases.map((c) => [c.reporters, c.status]), [[2, "resolved"]]);
        assert.match(cases[0]?.decision ?? "", /^警告（段階1、待ち時間0分）［判断：運営[AB]］$/);
      });

      test("処分の記録を足して古い順に読み、知らせを見たことにできる", async () => {
        await seed(2);
        await store.tx((tx) => tx.createMatch(match("m1")));
        const a = await store.tx((tx) =>
          tx.addSanction({ accountId: "acc-1", kind: "forfeit", level: 1, waitMinutes: 0, matchId: "m1", note: null, createdAt: at(1), seenAt: null }),
        );
        const b = await store.tx((tx) =>
          tx.addSanction({ accountId: "acc-1", kind: "warning", level: 2, waitMinutes: 60, matchId: null, note: "暴言", createdAt: at(2), seenAt: null }),
        );
        assert.ok(a.id < b.id);
        assert.deepEqual(await store.tx((tx) => tx.listSanctions("acc-1")), [a, b]);
        assert.deepEqual(await store.tx((tx) => tx.listSanctions("acc-2")), []);
        await store.tx((tx) => tx.markSanctionsSeen("acc-1", at(3)));
        assert.deepEqual((await store.tx((tx) => tx.listSanctions("acc-1"))).map((x) => x.seenAt?.getTime()), [at(3).getTime(), at(3).getTime()]);
        await assert.rejects(
          store.tx((tx) => tx.addSanction({ ...a, matchId: "nothing" })),
          conflict,
        );
      });

      test("アカウントの人生を始まった順に読める", async () => {
        await seed(1);
        await store.tx(async (tx) => {
          const first = (await tx.getLife("life-1"))!;
          await tx.updateLife({ ...first, status: "ended", endedAt: at(5) });
          await tx.createLife(life(1, { id: "life-1b", startedAt: at(6) }));
        });
        assert.deepEqual((await store.tx((tx) => tx.listLivesOfAccount("acc-1"))).map((l) => [l.id, l.status]), [
          ["life-1", "ended"],
          ["life-1b", "alive"],
        ]);
      });
    });
  });
}
