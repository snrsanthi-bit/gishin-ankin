/**
 * LifeService：人生のお金を、いつ・どの順番で動かすか（設計：claude/設計_epic-life.md 4章）
 *
 * - お金の計算はルールエンジン（enterMatch・settleMatch）に任せる。ここは計算しない
 * - 保存はストアに任せる。試合の開始・終了・無効は、それぞれ1つのトランザクションで行う
 * - 二重に呼ばれても、2回目は何もしない（開始は同じ試合 id で失敗、終了・無効は状態を確かめて変える）
 * - 担保は、持っている鉱石の担保評価額の合計（決定事項6章）。本番の試合が終わるたびに採掘し、相場を計算し直す
 */
import { randomUUID } from "node:crypto";
import {
  DEFAULT_MARKET,
  ORE_KINDS,
  autoSellOrder,
  buyOre,
  buyPrice,
  enterMatch,
  isInDanger,
  marketPrice,
  mineKind,
  nextFeeOf,
  sellOre,
  sellPrice,
  settleMatch,
  type HeldOre,
  type MarketConfig,
  type OreKind,
  type RulesConfig,
} from "@gishin-ankin/rules";
import type { MatchSummary } from "../room.ts";
import type { Life, MatchKind, Ore, Tx, Store } from "../store/types.ts";
import type { LifeView, SeatPlayer, SettlementView } from "./types.ts";
import { ITEM_CATALOG, isItemId, itemDef, type ItemId } from "./items.ts";

export type { LifeView, SeatPlayer, SettlementView } from "./types.ts";

/**
 * 人生の初期資金（万円。開発仕様 LIFE_INITIAL_CASH）。チュートリアルの参加費でちょうど0になり、
 * チュートリアルの結果（と鏡の買い物）で実質的なスタート資金が決まる（「claude/チュートリアル設計.md」）
 */
export const DEFAULT_START_CASH = 100;

/** チュートリアルの段階：match＝試合をする／mirror＝ロビーで鏡を買う／null＝終わった */
export type TutorialStage = "match" | "mirror" | null;

export type LifeServiceOptions = {
  startCash?: number;
  /** 新しい人生が最初から持っている物 */
  starterItems?: readonly ItemId[];
  /** チュートリアルを済ませるまで本番に入れない（false なら、チュートリアルなしで始める） */
  tutorial?: boolean;
  newId?: () => string;
  market?: MarketConfig;
  /** 採掘する種類を決める乱数（0 以上 1 未満） */
  random?: () => number;
  /**
   * 本番で棄権した人間を記録する（棄権カウンター。standing.ts の applyForfeit）。
   * 試合後の処理と同じトランザクションで呼ぶので、試合が終わったのに棄権が数えられていない、ということが起きない
   */
  onForfeit?: (tx: Tx, accountId: string, matchId: string, now: Date) => Promise<void>;
};

/** 画面に出す鉱石の情報（ロビーの棚） */
type OreInfo = { ores: Ore[]; quote: Map<string, number>; stock: Map<string, number>; history: Map<string, number[]> };

/** 推移の線に出す相場の数 */
const HISTORY_POINTS = 20;

const isOreKind = (v: unknown): v is OreKind => typeof v === "string" && (ORE_KINDS as readonly string[]).includes(v);
const collateralSum = (ores: readonly Ore[]) => ores.reduce((sum, o) => sum + (o.collateral ?? 0), 0);
const held = (o: Ore): HeldOre => ({ id: o.id, kind: o.kind as OreKind, paid: o.paid ?? 0, collateral: o.collateral ?? 0 });

export class LifeService {
  private readonly store: Store;
  private readonly rules: RulesConfig;
  private readonly startCash: number;
  private readonly newId: () => string;
  private readonly market: MarketConfig;
  private readonly random: () => number;
  private readonly starterItems: readonly ItemId[];
  private readonly tutorial: boolean;
  private readonly onForfeit: LifeServiceOptions["onForfeit"] | null;

  constructor(store: Store, rules: RulesConfig, options: LifeServiceOptions = {}) {
    this.store = store;
    this.rules = rules;
    this.startCash = options.startCash ?? DEFAULT_START_CASH;
    this.newId = options.newId ?? randomUUID;
    this.market = options.market ?? DEFAULT_MARKET;
    this.random = options.random ?? Math.random;
    this.starterItems = options.starterItems ?? [];
    this.tutorial = options.tutorial ?? true;
    this.onForfeit = options.onForfeit ?? null;
  }

  /** チュートリアルの段階：まだ1試合もしていなければ試合から。終えたら、鏡を買うまで */
  private tutorialStage(life: Life, items: readonly { item: string }[]): TutorialStage {
    if (!this.tutorial || life.status !== "alive") return null;
    if (life.matchesPlayed === 0) return "match";
    return items.some((i) => i.item === "mirror") ? null : "mirror";
  }

  /** チュートリアルを始められるか。始められなければ理由 */
  async checkTutorial(accountId: string, now = new Date()): Promise<string | null> {
    return this.store.tx(async (tx) => {
      const life = (await tx.findLatestLife(accountId)) ?? (await this.createLife(tx, accountId, now));
      if (life.status !== "alive") return "人生が終わっています";
      if (life.currentMatchId !== null) return "試合中です";
      return this.tutorialStage(life, await tx.listLifeItems(life.id)) === "match" ? null : "チュートリアルはもう終わっています";
    });
  }

  /** items：その人生が持っている物（listLifeItems の結果）。ore：鉱石と相場（なければ持っていない扱い） */
  view(life: Life, items: readonly { item: string }[] = [], ore?: OreInfo): LifeView {
    const owned = items.map((i) => i.item).filter(isItemId);
    const ores = ore?.ores ?? [];
    const collateral = collateralSum(ores);
    const quote = (kind: OreKind) => ore?.quote.get(kind) ?? 0;
    return {
      status: life.status,
      cash: life.cash,
      debt: life.debt,
      interestAccYen: life.interestAccYen,
      nextFee: life.nextFee,
      borrowingCap: this.rules.baseLimit + collateral,
      danger: isInDanger(this.rules, life),
      borrowNext: Math.max(0, life.nextFee - life.cash),
      matchesPlayed: life.matchesPlayed,
      inMatch: life.currentMatchId !== null,
      items: owned,
      tutorial: this.tutorialStage(life, items),
      shop: ITEM_CATALOG.map((d) => ({ ...d, owned: owned.includes(d.id) })),
      collateral,
      ores: ores.map((o) => ({
        id: o.id,
        kind: o.kind as OreKind,
        paid: o.paid ?? 0,
        collateral: o.collateral ?? 0,
        sell: sellPrice(this.market, o.kind as OreKind, quote(o.kind as OreKind)),
      })),
      market: ORE_KINDS.map((kind) => {
        const k = this.market.kinds[kind];
        return {
          kind,
          name: k.name,
          price: quote(kind),
          buy: buyPrice(this.market, kind, quote(kind)),
          sell: sellPrice(this.market, kind, quote(kind)),
          collateralBp: k.collateralBp,
          buyBp: k.buyBp,
          sellBp: k.sellBp,
          stock: ore?.stock.get(kind) ?? 0,
          history: ore?.history.get(kind) ?? [],
        };
      }),
    };
  }

  /** 人生の画面に出す形（持ち物・鉱石・相場を読んでまとめる） */
  private async viewIn(tx: Tx, life: Life, now: Date): Promise<LifeView> {
    return this.view(life, await tx.listLifeItems(life.id), await this.oreInfo(tx, life, now));
  }

  private async oreInfo(tx: Tx, life: Life, now: Date): Promise<OreInfo> {
    const quote = await this.quoteOf(tx, life.id, now); // 市場がまだなければ、ここで在庫を作る
    const stock = new Map<string, number>();
    const history = new Map<string, number[]>();
    for (const kind of ORE_KINDS) {
      stock.set(kind, await tx.countOres("stock", kind));
      history.set(kind, await tx.listPriceHistory(kind, HISTORY_POINTS));
    }
    return { ores: await tx.listOwnedOres(life.id), quote, stock, history };
  }

  /** 市場がまだなければ、目標在庫の数だけ在庫を作って相場を決める（最初の1回だけ） */
  private async ensureMarket(tx: Tx, now: Date): Promise<Map<string, number>> {
    const rows = await tx.listMarket();
    const prices = new Map(rows.map((r) => [r.kind, r.price]));
    for (const kind of ORE_KINDS) {
      if (prices.has(kind)) continue;
      const k = this.market.kinds[kind];
      for (let i = 0; i < k.targetStock; i++) {
        await tx.createOre({ id: this.newId(), kind, state: "stock", lifeId: null, paid: null, collateral: null, boughtAt: null, minedAt: now });
      }
      const price = marketPrice(this.market, kind, k.targetStock);
      await tx.saveMarket({ kind, price, seizedCreditMilli: 0, updatedAt: now });
      await tx.addPriceHistory(kind, price, now);
      prices.set(kind, price);
    }
    return prices;
  }

  /** 人生の取引の相場：自分の試合が終わった時点の相場。まだ試合をしていなければ今の相場 */
  private async quoteOf(tx: Tx, lifeId: string, now: Date): Promise<Map<string, number>> {
    const market = await this.ensureMarket(tx, now);
    const own = await tx.getQuote(lifeId);
    return new Map(ORE_KINDS.map((k) => [k, own.get(k) ?? market.get(k) ?? 0]));
  }

  /**
   * 本番1試合の終わりの市場の処理（開発仕様 5章）：採掘 → 差し押さえ待ちを少し戻す → 相場を計算し直す。
   * 新しい相場を返す
   */
  private async runMarket(tx: Tx, now: Date): Promise<Map<string, number>> {
    await this.ensureMarket(tx, now);
    for (let i = 0; i < this.market.minedPerMatch; i++) {
      const kind = mineKind(this.market, this.random());
      await tx.createOre({ id: this.newId(), kind, state: "stock", lifeId: null, paid: null, collateral: null, boughtAt: null, minedAt: now });
    }
    const rows = new Map((await tx.listMarket()).map((r) => [r.kind, r]));
    // 差し押さえ待ちは、種類に関係なく古い順に戻す。戻す速さの端数は銅の行に持たせる
    const first = rows.get(ORE_KINDS[0]);
    let credit = (first?.seizedCreditMilli ?? 0) + Math.round(this.market.seizedReturnPerMatch * 1000);
    while (credit >= 1000) {
      const ore = await tx.takeOre("seized", null);
      if (!ore) {
        credit = 0;
        break;
      }
      await tx.updateOre({ ...ore, state: "stock", minedAt: now });
      credit -= 1000;
    }
    const prices = new Map<string, number>();
    for (const kind of ORE_KINDS) {
      const price = marketPrice(this.market, kind, await tx.countOres("stock", kind));
      await tx.saveMarket({ kind, price, seizedCreditMilli: kind === ORE_KINDS[0] ? credit : 0, updatedAt: now });
      await tx.addPriceHistory(kind, price, now);
      prices.set(kind, price);
    }
    return prices;
  }

  /** ロビーで鉱石を買う。運営の在庫から1個、取引の相場の買値で（決定事項5-3・6章） */
  async buyOre(accountId: string, kind: unknown, now: Date): Promise<{ ok: true; life: LifeView } | { ok: false; error: string }> {
    if (!isOreKind(kind)) return { ok: false, error: "その鉱石は売っていません" };
    return this.store.tx(async (tx) => {
      const life = await this.lockAlive(tx, accountId);
      if (typeof life === "string") return { ok: false as const, error: life };
      const quote = await this.quoteOf(tx, life.id, now);
      const r = buyOre(this.market, life, kind, quote.get(kind) ?? 0);
      if (!r.ok) return r;
      const ore = await tx.takeOre("stock", kind);
      if (!ore) return { ok: false as const, error: "在庫がありません" };
      await tx.updateOre({ ...ore, state: "owned", lifeId: life.id, paid: r.paid, collateral: r.collateral, boughtAt: now });
      const after = { ...life, ...r.life };
      await tx.updateLife(after);
      return { ok: true as const, life: await this.viewIn(tx, after, now) };
    });
  }

  /** ロビーで鉱石を売る。代金は借金があれば先に返済に充てる。次の参加費を払えなくなる売却はできない */
  async sellOre(accountId: string, oreId: unknown, now: Date, kind?: unknown): Promise<{ ok: true; life: LifeView } | { ok: false; error: string }> {
    if (typeof oreId !== "string" && !isOreKind(kind)) return { ok: false, error: "その鉱石は持っていません" };
    return this.store.tx(async (tx) => {
      const life = await this.lockAlive(tx, accountId);
      if (typeof life === "string") return { ok: false as const, error: life };
      const ores = await tx.listOwnedOres(life.id);
      const quote = await this.quoteOf(tx, life.id, now);
      // 種類だけ指定されたら、その種類のうち「失う担保 ÷ 得る現金」が最も小さいものを売る（決定事項6章）
      const prices = { copper: 0, silver: 0, gold: 0, ...Object.fromEntries(quote) } as Record<OreKind, number>;
      const ore =
        typeof oreId === "string"
          ? ores.find((o) => o.id === oreId)
          : ores.find((o) => o.id === autoSellOrder(this.market, ores.filter((x) => x.kind === kind).map(held), prices)[0]?.id);
      if (!ore) return { ok: false as const, error: "その鉱石は持っていません" };
      const r = sellOre(this.rules, this.market, life, held(ore), quote.get(ore.kind) ?? 0, collateralSum(ores));
      if (!r.ok) return r;
      await tx.updateOre({ ...ore, state: "stock", lifeId: null, paid: null, collateral: null, boughtAt: null, minedAt: now });
      const after = { ...life, ...r.life };
      await tx.updateLife(after);
      return { ok: true as const, life: await this.viewIn(tx, after, now) };
    });
  }

  /** 生きていて、試合に入っていない人生を固定して読む。だめなら理由 */
  private async lockAlive(tx: Tx, accountId: string): Promise<Life | string> {
    const alive = await tx.findAliveLife(accountId);
    if (!alive) return "人生が終わっています";
    const [life] = await tx.lockLives([alive.id]);
    if (!life || life.status !== "alive") return "人生が終わっています";
    if (life.currentMatchId !== null) return "試合中は売り買いできません";
    return life;
  }

  /** 画面に出す今の人生（持ち物を含む）。まだ一度も人生がなければ、最初の人生を作る */
  async currentView(accountId: string, now: Date): Promise<LifeView> {
    return this.store.tx(async (tx) => {
      const life = (await tx.findLatestLife(accountId)) ?? (await this.createLife(tx, accountId, now));
      return this.viewIn(tx, life, now);
    });
  }

  /** 新しい人生を始めて、画面に出す形で返す */
  async startNewLifeView(accountId: string, now: Date): Promise<LifeView> {
    const life = await this.startNewLife(accountId, now);
    return this.store.tx(async (tx) => this.viewIn(tx, life, now));
  }

  /**
   * 通販で持ち物を買う（決定事項6-1）。現金でだけ買える（借りて買うことはできない）。
   * 試合中は買えない。買ったあとに次の参加費を払えなくなる買い物はできない（鉱石の売却と同じ考え方。決定事項5-3）
   */
  async buyItem(accountId: string, item: unknown, now: Date): Promise<{ ok: true; life: LifeView } | { ok: false; error: string }> {
    if (!isItemId(item)) return { ok: false, error: "その物は売っていません" };
    const def = itemDef(item);
    return this.store.tx(async (tx) => {
      const life = await this.lockAlive(tx, accountId);
      if (typeof life === "string") return { ok: false as const, error: life === "試合中は売り買いできません" ? "試合中は買えません" : life };
      const items = await tx.listLifeItems(life.id);
      if (items.some((i) => i.item === item)) return { ok: false as const, error: `${def.name}はもう持っています` };
      if (life.cash < def.price) return { ok: false as const, error: "現金が足りません（借りて買うことはできません）" };
      const after: Life = { ...life, cash: life.cash - def.price };
      if (entryError(this.rules, after, collateralSum(await tx.listOwnedOres(life.id))) !== null) {
        return { ok: false as const, error: "買うと次の参加費を払えなくなります" };
      }
      await tx.updateLife(after);
      const bought = { lifeId: life.id, item, price: def.price, boughtAt: now };
      await tx.addLifeItem(bought);
      return { ok: true as const, life: await this.viewIn(tx, after, now) };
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

  /**
   * Bot住人の新しい人生を始める。チュートリアルの代わりに、チュートリアルを終えた人と同じくらいの所持金と鏡を持って生まれる。
   * 生存中の人生があれば、それを返す
   */
  async startResidentLife(accountId: string, cash: number, now: Date): Promise<Life> {
    return this.store.tx(async (tx) => {
      const alive = await tx.findAliveLife(accountId);
      if (alive) return alive;
      const life = await this.createLife(tx, accountId, now);
      const after: Life = { ...life, cash };
      await tx.updateLife(after);
      if (!(await tx.listLifeItems(life.id)).some((i) => i.item === "mirror")) {
        await tx.addLifeItem({ lifeId: life.id, item: "mirror", price: 0, boughtAt: now });
      }
      return after;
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
    for (const item of this.starterItems) await tx.addLifeItem({ lifeId: life.id, item, price: 0, boughtAt: now });
    return life;
  }

  /** 試合を探す前の確認。入れなければ理由を返す（まだ一度も人生がなければ、最初の人生を作る） */
  async checkEntry(accountId: string, now = new Date()): Promise<string | null> {
    return this.store.tx(async (tx) => {
      const life = (await tx.findLatestLife(accountId)) ?? (await this.createLife(tx, accountId, now));
      const stage = this.tutorialStage(life, await tx.listLifeItems(life.id));
      if (stage === "match") return "先にチュートリアルを遊んでください";
      if (stage === "mirror") return "先にパソコン（通販）で鏡を買ってください";
      return entryError(this.rules, life, collateralSum(await tx.listOwnedOres(life.id)));
    });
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
        const collateral = life ? collateralSum(await tx.listOwnedOres(life.id)) : 0;
        const error = entryError(this.rules, life ?? null, collateral);
        if (!life || error) throw new Error(`入場できません：${p.accountId}（${error ?? "人生がありません"}）`);
        const entered = enterMatch(this.rules, life, collateral);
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
      // 本番の試合が終わるたびに、市場を動かす（採掘・差し押さえ待ちを戻す・相場の計算し直し）。
      // 生き残った人は、この新しい相場で次の試合に入るまで取引できる
      const kind = (await tx.getMatch(matchId))?.kind;
      const prices = kind === "real" ? await this.runMarket(tx, now) : null;

      for (const seat of seats) {
        const life = seat.lifeId ? lives.get(seat.lifeId) : undefined;
        if (!life || !seat.accountId) continue;
        const moneyOut = summary.seats.find((s) => s.seat === seat.seat)?.money ?? 0;
        // 担保はロビーでの売買の前の値（持っている鉱石の担保評価額の合計）
        const result = settleMatch(this.rules, life, { money: moneyOut, ...summary }, collateralSum(await tx.listOwnedOres(life.id)));
        // 人生が終わったら、鉱石は差し押さえ（少しずつ運営の在庫に戻る）
        if (result.lifeEnded) await tx.seizeOres(life.id);
        else if (prices) await tx.setQuote(life.id, prices);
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
      // 本番で棄権した人間（住人・Botは除く）の棄権カウンターを上げる。チュートリアルは数えない
      if (kind === "real" && this.onForfeit) {
        for (const s of summary.seats) {
          if (s.forfeited && !s.bot) await this.onForfeit(tx, s.playerId, matchId, now);
        }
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
function entryError(rules: RulesConfig, life: Life | null, collateral: number): string | null {
  if (!life || life.status !== "alive") return "人生が終わっています。新しい人生を始めてください";
  if (life.currentMatchId !== null) return "別の試合に入っています";
  if (life.debt + Math.max(0, life.nextFee - life.cash) > rules.baseLimit + collateral) {
    return "参加費を払えません";
  }
  return null;
}
