/**
 * LifeService：人生のお金を、いつ・どの順番で動かすか（設計：claude/設計_epic-life.md 4章）
 *
 * - お金の計算はルールエンジン（enterMatch・settleMatch）に任せる。ここは計算しない
 * - 保存はストアに任せる。試合の開始・終了・無効は、それぞれ1つのトランザクションで行う
 * - 二重に呼ばれても、2回目は何もしない（開始は同じ試合 id で失敗、終了・無効は状態を確かめて変える）
 * - 鉱石はまだないので、担保は0として渡す
 */
import { randomUUID } from "node:crypto";
import { enterMatch, isInDanger, nextFeeOf, settleMatch, type RulesConfig } from "@gishin-ankin/rules";
import type { MatchSummary } from "../room.ts";
import type { Life, MatchKind, Tx, Store } from "../store/types.ts";
import type { LifeView, SeatPlayer, SettlementView } from "./types.ts";
import { ITEM_CATALOG, STARTER_ITEMS, isItemId, itemDef, type ItemId } from "./items.ts";

export type { LifeView, SeatPlayer, SettlementView } from "./types.ts";

/** チュートリアルができるまでの、新しい人生のスタート資金（万円）。決定：設計_epic-life 2章 */
export const DEFAULT_START_CASH = 300;

/** 担保評価の合計（鉱石を入れるまでは0） */
const COLLATERAL = 0;

export type LifeServiceOptions = {
  startCash?: number;
  newId?: () => string;
};

export class LifeService {
  private readonly store: Store;
  private readonly rules: RulesConfig;
  private readonly startCash: number;
  private readonly newId: () => string;

  constructor(store: Store, rules: RulesConfig, options: LifeServiceOptions = {}) {
    this.store = store;
    this.rules = rules;
    this.startCash = options.startCash ?? DEFAULT_START_CASH;
    this.newId = options.newId ?? randomUUID;
  }

  /** items：その人生が持っている物（listLifeItems の結果） */
  view(life: Life, items: readonly { item: string }[] = []): LifeView {
    const owned = items.map((i) => i.item).filter(isItemId);
    return {
      status: life.status,
      cash: life.cash,
      debt: life.debt,
      interestAccYen: life.interestAccYen,
      nextFee: life.nextFee,
      borrowingCap: this.rules.baseLimit + COLLATERAL,
      danger: isInDanger(this.rules, life),
      borrowNext: Math.max(0, life.nextFee - life.cash),
      matchesPlayed: life.matchesPlayed,
      inMatch: life.currentMatchId !== null,
      items: owned,
      shop: ITEM_CATALOG.map((d) => ({ ...d, owned: owned.includes(d.id) })),
    };
  }

  /** 画面に出す今の人生（持ち物を含む）。まだ一度も人生がなければ、最初の人生を作る */
  async currentView(accountId: string, now: Date): Promise<LifeView> {
    return this.store.tx(async (tx) => {
      const life = (await tx.findLatestLife(accountId)) ?? (await this.createLife(tx, accountId, now));
      return this.view(life, await tx.listLifeItems(life.id));
    });
  }

  /** 新しい人生を始めて、画面に出す形で返す */
  async startNewLifeView(accountId: string, now: Date): Promise<LifeView> {
    const life = await this.startNewLife(accountId, now);
    return this.store.tx(async (tx) => this.view(life, await tx.listLifeItems(life.id)));
  }

  /**
   * 通販で持ち物を買う（決定事項6-1）。現金でだけ買える（借りて買うことはできない）。
   * 試合中は買えない。買ったあとに次の参加費を払えなくなる買い物はできない（鉱石の売却と同じ考え方。決定事項5-3）
   */
  async buyItem(accountId: string, item: unknown, now: Date): Promise<{ ok: true; life: LifeView } | { ok: false; error: string }> {
    if (!isItemId(item)) return { ok: false, error: "その物は売っていません" };
    const def = itemDef(item);
    return this.store.tx(async (tx) => {
      const alive = await tx.findAliveLife(accountId);
      if (!alive) return { ok: false as const, error: "人生が終わっています" };
      const [life] = await tx.lockLives([alive.id]);
      if (!life || life.status !== "alive") return { ok: false as const, error: "人生が終わっています" };
      if (life.currentMatchId !== null) return { ok: false as const, error: "試合中は買えません" };
      const items = await tx.listLifeItems(life.id);
      if (items.some((i) => i.item === item)) return { ok: false as const, error: `${def.name}はもう持っています` };
      if (life.cash < def.price) return { ok: false as const, error: "現金が足りません（借りて買うことはできません）" };
      const after: Life = { ...life, cash: life.cash - def.price };
      if (entryError(this.rules, after) !== null) {
        return { ok: false as const, error: "買うと次の参加費を払えなくなります" };
      }
      await tx.updateLife(after);
      const bought = { lifeId: life.id, item, price: def.price, boughtAt: now };
      await tx.addLifeItem(bought);
      return { ok: true as const, life: this.view(after, [...items, bought]) };
    });
  }

  /** いちばん新しい人生。まだ一度も人生がなければ、最初の人生を作る */
  async currentLife(accountId: string, now: Date): Promise<Life> {
    return this.store.tx(async (tx) => {
      const latest = await tx.findLatestLife(accountId);
      return latest ?? this.createLife(tx, accountId, now);
    });
  }

  /** 新しい人生を始める。生存中の人生があれば、それを返す（何度押しても1つ） */
  async startNewLife(accountId: string, now: Date): Promise<Life> {
    return this.store.tx(async (tx) => {
      const alive = await tx.findAliveLife(accountId);
      return alive ?? this.createLife(tx, accountId, now);
    });
  }

  private async createLife(tx: Tx, accountId: string, now: Date): Promise<Life> {
    const life: Life = {
      id: this.newId(),
      accountId,
      status: "alive",
      cash: this.startCash,
      debt: 0,
      interestAccYen: 0,
      nextFee: this.rules.stake,
      currentMatchId: null,
      matchesPlayed: 0,
      startedAt: now,
      endedAt: null,
    };
    await tx.createLife(life);
    for (const item of STARTER_ITEMS) await tx.addLifeItem({ lifeId: life.id, item, price: 0, boughtAt: now });
    return life;
  }

  /** 試合を探す前の確認。入れなければ理由を返す（まだ一度も人生がなければ、最初の人生を作る） */
  async checkEntry(accountId: string, now = new Date()): Promise<string | null> {
    return entryError(this.rules, await this.currentLife(accountId, now));
  }

  /**
   * 試合の開始：参加費を払い、足りない分を借りる。席の記録（入場前の状態）を残す。
   * 誰か1人でも入れなければ、何も変えずに例外
   */
  async startMatch(matchId: string, kind: MatchKind, players: readonly SeatPlayer[], now: Date): Promise<void> {
    await this.store.tx(async (tx) => {
      await tx.createMatch({
        id: matchId,
        kind,
        status: "in_progress",
        startedAt: now,
        endedAt: null,
        draw: false,
        bonusTotalYen: 0,
        remainderYen: 0,
        record: { v: 1, games: [] },
      });

      const lifeIdOf = new Map<string, string>();
      for (const p of players) {
        const life = await tx.findAliveLife(p.accountId);
        if (!life) throw new Error(`生存中の人生がありません：${p.accountId}`);
        lifeIdOf.set(p.accountId, life.id);
      }
      // 固定して読み直す（読んでから固定するまでの間に変わっていないか、ここで確かめる）
      const locked = new Map((await tx.lockLives([...lifeIdOf.values()])).map((l) => [l.id, l]));

      for (const p of players) {
        const life = locked.get(lifeIdOf.get(p.accountId) ?? "");
        const error = entryError(this.rules, life ?? null);
        if (!life || error) throw new Error(`入場できません：${p.accountId}（${error ?? "人生がありません"}）`);
        const entered = enterMatch(this.rules, life, COLLATERAL);
        await tx.updateLife({ ...life, ...entered.life, currentMatchId: matchId });
        await tx.createSeats([
          {
            matchId,
            seat: p.seat,
            accountId: p.accountId,
            lifeId: life.id,
            entry: {
              cashBefore: life.cash,
              debtBefore: life.debt,
              interestAccYenBefore: life.interestAccYen,
              fee: life.nextFee,
              borrowed: entered.borrowed,
            },
            settlement: null,
          },
        ]);
      }
    });
  }

  /**
   * 練習試合の記録を作る（お金は動かさない）。チャットを運営用に残すため。
   * 席は始まったときの持ち主で残す（Botの席は accountId が空）
   */
  async startPractice(matchId: string, seats: readonly { seat: number; accountId: string | null }[], now: Date): Promise<void> {
    await this.store.tx(async (tx) => {
      await tx.createMatch({
        id: matchId,
        kind: "practice",
        status: "in_progress",
        startedAt: now,
        endedAt: null,
        draw: false,
        bonusTotalYen: 0,
        remainderYen: 0,
        record: { v: 1, games: [] },
      });
      await tx.createSeats(
        seats.map((s) => ({ matchId, seat: s.seat, accountId: s.accountId, lifeId: null, entry: null, settlement: null })),
      );
    });
  }

  /** 練習試合の記録を閉じる（途中で人がいなくなったときも、その時点までの記録で閉じる） */
  async finishPractice(matchId: string, summary: MatchSummary, now: Date): Promise<void> {
    await this.store.tx(async (tx) => {
      await tx.closeMatch(matchId, "in_progress", "finished", {
        endedAt: now,
        draw: summary.draw,
        bonusTotalYen: summary.bonusTotalYen,
        remainderYen: summary.remainderYen,
        record: { v: 1, games: summary.games, votes: summary.votes },
      });
    });
  }

  /**
   * 試合の終了：席ごとに試合後の処理（利息・返済・次の参加費・人生終了の判定）をして保存する。
   * もう終わっている（または無効にした）試合なら null
   */
  async finishMatch(matchId: string, summary: MatchSummary, now: Date): Promise<Map<string, SettlementView> | null> {
    return this.store.tx(async (tx) => {
      const changed = await tx.closeMatch(matchId, "in_progress", "finished", {
        endedAt: now,
        draw: summary.draw,
        bonusTotalYen: summary.bonusTotalYen,
        remainderYen: summary.remainderYen,
        record: { v: 1, games: summary.games, votes: summary.votes },
      });
      if (!changed) return null;

      const seats = await tx.getSeats(matchId);
      const lives = new Map(
        (await tx.lockLives(seats.flatMap((s) => (s.lifeId ? [s.lifeId] : [])))).map((l) => [l.id, l]),
      );
      const fee = nextFeeOf(this.rules, { money: 0, ...summary });
      const out = new Map<string, SettlementView>();

      for (const seat of seats) {
        const life = seat.lifeId ? lives.get(seat.lifeId) : undefined;
        if (!life || !seat.accountId) continue;
        const moneyOut = summary.seats.find((s) => s.seat === seat.seat)?.money ?? 0;
        const result = settleMatch(this.rules, life, { money: moneyOut, ...summary }, COLLATERAL);
        const bonusReceivedYen = summary.games.reduce((sum, g) => sum + (g.seats[seat.seat]?.bonusYen ?? 0), 0);

        await tx.updateLife({
          ...life,
          ...result.life,
          currentMatchId: null,
          matchesPlayed: life.matchesPlayed + 1,
          status: result.lifeEnded ? "ended" : "alive",
          endedAt: result.lifeEnded ? now : null,
        });
        await tx.setSeatSettlement(matchId, seat.seat, {
          moneyOut,
          bonusReceivedYen,
          interestAdded: result.interestAdded,
          repaid: result.repaid,
          nextFee: result.life.nextFee,
          lifeEnded: result.lifeEnded,
          cashAfter: result.life.cash,
          debtAfter: result.life.debt,
          interestAccYenAfter: result.life.interestAccYen,
        });
        out.set(seat.accountId, {
          moneyOut,
          interestAdded: result.interestAdded,
          repaid: result.repaid,
          nextFee: result.life.nextFee,
          surcharge: fee.surcharge,
          discount: fee.discount,
          lifeEnded: result.lifeEnded,
          cash: result.life.cash,
          debt: result.life.debt,
          interestAccYen: result.life.interestAccYen,
        });
      }
      return out;
    });
  }

  /**
   * 試合の無効（障害などで続けられない）：入場前の状態に戻す。利息も人生終了の判定もしない。
   * もう終わっている（または無効にした）試合なら false
   */
  async voidMatch(matchId: string, now: Date): Promise<boolean> {
    return this.store.tx(async (tx) => {
      const match = await tx.getMatch(matchId);
      if (!match) return false;
      const changed = await tx.closeMatch(matchId, "in_progress", "void", {
        endedAt: now,
        draw: false,
        bonusTotalYen: match.bonusTotalYen,
        remainderYen: match.remainderYen,
        record: match.record,
      });
      if (!changed) return false;
      const seats = await tx.getSeats(matchId);
      const lives = new Map(
        (await tx.lockLives(seats.flatMap((s) => (s.lifeId ? [s.lifeId] : [])))).map((l) => [l.id, l]),
      );
      for (const seat of seats) {
        const life = seat.lifeId ? lives.get(seat.lifeId) : undefined;
        if (!life || !seat.entry) continue;
        await tx.updateLife({
          ...life,
          cash: seat.entry.cashBefore,
          debt: seat.entry.debtBefore,
          interestAccYen: seat.entry.interestAccYenBefore,
          currentMatchId: life.currentMatchId === matchId ? null : life.currentMatchId,
        });
      }
      return true;
    });
  }

  /** サーバーの起動時：終わっていない本番・チュートリアルの試合をすべて無効にする。無効にした数を返す */
  async voidUnfinished(now: Date): Promise<number> {
    const ids = await this.store.tx((tx) => tx.listMatchIds("in_progress", ["real", "practice", "tutorial"]));
    let n = 0;
    for (const id of ids) if (await this.voidMatch(id, now)) n++;
    return n;
  }
}

/** 入れない理由（入れるなら null） */
function entryError(rules: RulesConfig, life: Life | null): string | null {
  if (!life || life.status !== "alive") return "人生が終わっています。新しい人生を始めてください";
  if (life.currentMatchId !== null) return "別の試合に入っています";
  if (life.debt + Math.max(0, life.nextFee - life.cash) > rules.baseLimit + COLLATERAL) {
    return "参加費を払えません";
  }
  return null;
}
