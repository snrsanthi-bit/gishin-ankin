/**
 * Bot住人（「claude/将来構想_Bot住人.md」）。自分のアカウントと人生を持つBot。
 *
 * - 本番で人間がそろわないとき、空いた席に座る（本物の試合：参加費を払い、人生のお金が動く）
 * - 人間がログインしている間は、住人だけの試合を裏で回す（1分に1試合）。採掘と相場が動き、住人も暮らしていく
 * - 試合のあとは牌譜を振り返って学び（rules の resident.ts）、ロビーで鉱石を売り買いする
 * - 人生が終わったら、学んだことも消えて、新しい人生の新人として生まれ直す
 * - 使うのは人間に見える情報だけ（試合中は BotView と自分の確認、ロビーでは自分の人生と鉱石市場）
 */
import { randomUUID } from "node:crypto";
import {
  DEFAULT_MARKET,
  DEFAULT_RESIDENT_OPTIONS,
  ORE_KINDS,
  createRng,
  newBrain,
  parseBrain,
  residentPlay,
  reviewMatch,
  shuffled,
  type Bot,
  type GameResult,
  type MarketConfig,
  type ResidentBrain,
  type ResidentOptions,
  type ResidentPlay,
  type Rng,
  type RulesConfig,
} from "@gishin-ankin/rules";
import type { LifeService } from "./life/service.ts";
import type { LifeView } from "./life/types.ts";
import { Room, type MatchSummary, type RoomConfig } from "./room.ts";
import { RESIDENT_PREFIX, type Store } from "./store/types.ts";

export type ResidentServiceOptions = {
  /** 住人の数 */
  count?: number;
  /** 生まれたときの所持金（チュートリアルを終えた人と同じくらい。万円） */
  startCash?: number;
  seed?: number;
  brain?: ResidentOptions;
  market?: MarketConfig;
  newId?: () => string;
};

/** 席に座る住人（部屋に渡す形） */
export type ResidentSeat = { id: string; bot: Bot; buysLastCheck: boolean };

export const DEFAULT_RESIDENT_COUNT = 40;
/** チュートリアル後の実質的なスタート資金（「claude/チュートリアル設計.md」） */
export const DEFAULT_RESIDENT_START_CASH = 366;

export class ResidentService {
  private readonly store: Store;
  private readonly lives: LifeService;
  private readonly rules: RulesConfig;
  private readonly count: number;
  private readonly startCash: number;
  private readonly rng: Rng;
  private readonly brainOptions: ResidentOptions;
  private readonly market: MarketConfig;
  private readonly newId: () => string;
  /** 試合に座っている（座ろうとしている）住人と、その試合で選んだ手 */
  private readonly playing = new Map<string, ResidentPlay | null>();
  private ensuring: Promise<void> | null = null;
  private backgroundRunning = false;

  constructor(store: Store, lives: LifeService, rules: RulesConfig, options: ResidentServiceOptions = {}) {
    this.store = store;
    this.lives = lives;
    this.rules = rules;
    this.count = options.count ?? DEFAULT_RESIDENT_COUNT;
    this.startCash = options.startCash ?? DEFAULT_RESIDENT_START_CASH;
    this.rng = createRng(options.seed ?? Math.floor(Math.random() * 1e9));
    this.brainOptions = options.brain ?? DEFAULT_RESIDENT_OPTIONS;
    this.market = options.market ?? DEFAULT_MARKET;
    this.newId = options.newId ?? randomUUID;
  }

  /**
   * 住人がそろっているようにする（足りなければ作る。人生が終わっていれば生まれ直させる）。
   * 同時に呼ばれても1回だけ動く。失敗したら次に呼ばれたときにやり直す
   */
  ensure(now: Date): Promise<void> {
    this.ensuring ??= this.doEnsure(now).catch((error: unknown) => {
      this.ensuring = null;
      throw error;
    });
    return this.ensuring;
  }

  private async doEnsure(now: Date): Promise<void> {
    const accounts = await this.store.tx((tx) => tx.listResidentAccounts());
    const used = new Set(accounts.map((a) => a.discordId));
    let n = 1;
    for (let made = accounts.length; made < this.count; made++) {
      while (used.has(`${RESIDENT_PREFIX}${n}`)) n++;
      const id = this.newId();
      await this.store.tx((tx) => tx.createAccount({ id, discordId: `${RESIDENT_PREFIX}${n}`, displayName: `住人${n}`, createdAt: now }));
      used.add(`${RESIDENT_PREFIX}${n}`);
    }
    for (const a of await this.store.tx((tx) => tx.listResidentAccounts())) {
      if (!this.playing.has(a.id)) await this.reborn(a.id, now);
    }
  }

  /** 人生が終わっていたら新しい人生を始める。頭が今の人生のものでなければ、生まれ直す */
  private async reborn(accountId: string, now: Date): Promise<ResidentBrain> {
    const life = await this.lives.startResidentLife(accountId, this.startCash, now);
    const saved = parseBrain(await this.store.tx((tx) => tx.getResidentBrain(accountId)));
    if (saved && saved.lifeId === life.id) return saved;
    const brain = newBrain(this.rng, life.id, this.brainOptions);
    await this.store.tx((tx) => tx.putResidentBrain(accountId, brain, now));
    return brain;
  }

  /** 試合に座れる住人の数（テスト・確認用） */
  get busyCount(): number {
    return this.playing.size;
  }

  /**
   * 試合に座る住人を n 人選ぶ（空いていて、次の参加費を払える住人から無作為に）。足りなければ、選べた分だけ。
   * 選んだ住人は、release か afterMatch まで、ほかの試合には選ばれない
   */
  async pick(n: number, now: Date): Promise<ResidentSeat[]> {
    await this.ensure(now);
    const accounts = shuffled(await this.store.tx((tx) => tx.listResidentAccounts()), this.rng);
    const out: ResidentSeat[] = [];
    for (const a of accounts) {
      if (out.length >= n) break;
      if (this.playing.has(a.id)) continue;
      this.playing.set(a.id, null);
      try {
        const view = await this.lives.currentView(a.id, now);
        if (view.status !== "alive" || view.inMatch || !canEnter(view)) {
          this.playing.delete(a.id);
          continue;
        }
        const brain = await this.reborn(a.id, now);
        const play = residentPlay(brain, { cash: view.cash, debt: view.debt, nextFee: view.nextFee }, this.rng, this.brainOptions);
        this.playing.set(a.id, play);
        out.push({ id: a.id, bot: play.bot, buysLastCheck: play.buysLastCheck });
      } catch (error) {
        this.playing.delete(a.id);
        throw error;
      }
    }
    return out;
  }

  /** 選んだが座らなかった住人を戻す（試合を始められなかったときなど） */
  release(ids: readonly string[]): void {
    for (const id of ids) this.playing.delete(id);
  }

  /**
   * 試合のあと（人生のお金の処理が済んでから）：住人ごとに牌譜を振り返って学び、ロビーで鉱石を売り買いする。
   * 人生が終わった住人は、新しい人生で生まれ直す
   */
  async afterMatch(summary: MatchSummary, now: Date): Promise<void> {
    for (const s of summary.seats) {
      if (!s.resident || !this.playing.has(s.playerId)) continue;
      const play = this.playing.get(s.playerId) ?? null;
      try {
        await this.learn(s.playerId, summary.games, s.seat, play, now);
        const view = await this.lives.currentView(s.playerId, now);
        if (view.status === "ended") await this.reborn(s.playerId, now);
        else await this.visitLobby(s.playerId, view, now);
      } catch (error) {
        console.error(error);
      } finally {
        this.playing.delete(s.playerId);
      }
    }
  }

  private async learn(accountId: string, games: readonly GameResult[], seat: number, play: ResidentPlay | null, now: Date): Promise<void> {
    if (!play) return;
    const brain = parseBrain(await this.store.tx((tx) => tx.getResidentBrain(accountId)));
    if (!brain) return;
    const next = reviewMatch(brain, this.rules, games, seat, { late: play.late, patience: play.patience }, this.rng, this.brainOptions);
    await this.store.tx((tx) => tx.putResidentBrain(accountId, next, now));
  }

  /**
   * ロビー：鉱石を売り買いする（1回に1つまで）。人間と同じ条件（自分の人生と、取引の相場）だけを見る。
   * - 買う：借金がなく、買っても参加費3回分の現金が残り、相場が基準価格以下（割安か普通）の種類があれば、ときどき1個買う。
   *   疑い深い住人ほど保険（担保）を持ちたがり、相場が基準より安いほど買いやすい（下がりすぎる前に買い支えが入る）
   * - 売る：買った値段より2割以上高く売れる鉱石があれば、ときどき売る（利益を確定する）
   */
  private async visitLobby(accountId: string, view: LifeView, now: Date): Promise<void> {
    const brain = parseBrain(await this.store.tx((tx) => tx.getResidentBrain(accountId)));
    if (!brain) return;
    const profitable = view.ores.filter((o) => o.sell >= Math.ceil(o.paid * 1.2));
    if (profitable.length > 0 && this.rng() < 0.5) {
      const ore = profitable[Math.floor(this.rng() * profitable.length)];
      if (ore) await this.lives.sellOre(accountId, ore.id, now);
      return;
    }
    if (view.debt > 0) return;
    const cheap = view.market
      .filter((m) => m.stock > 0 && m.price <= this.market.kinds[m.kind].basePrice && view.cash - m.buy >= view.nextFee * 3)
      .sort((a, b) => a.price / this.market.kinds[a.kind].basePrice - b.price / this.market.kinds[b.kind].basePrice);
    const pickKind = cheap[0];
    if (!pickKind || !ORE_KINDS.includes(pickKind.kind)) return;
    const cheapness = 1 - pickKind.price / this.market.kinds[pickKind.kind].basePrice;
    if (this.rng() < Math.min(0.95, 0.15 + 0.3 * brain.suspicion + 1.5 * cheapness)) await this.lives.buyOre(accountId, pickKind.kind, now);
  }

  /**
   * 住人だけの試合を1つ、その場で最後まで回す（時計は進めず、試合の中の時間だけを進める）。
   * 4人そろわなければ何もしない。前の試合がまだ終わっていなければ何もしない
   */
  async runBackground(roomConfig: RoomConfig, now: Date, matchId: string = this.newId()): Promise<MatchSummary | null> {
    if (this.backgroundRunning) return null;
    this.backgroundRunning = true;
    let seats: ResidentSeat[] = [];
    try {
      seats = await this.pick(roomConfig.players, now);
      if (seats.length < roomConfig.players) {
        this.release(seats.map((s) => s.id));
        return null;
      }
      // 確定は早めに（誰も待っていないので）。投票の受付などの時間はそのまま
      const room = new Room(
        { ...roomConfig, botConfirmMinMs: 1_000, botConfirmMaxMs: 20_000, botQuickMs: 0, revealDelayMs: 0 },
        Math.floor(this.rng() * 1e9),
        "real",
      );
      const t0 = now.getTime();
      const added = room.addResidents(seats, t0);
      if (!added.ok) throw new Error(added.error);
      const players = room.seatAssignments().map((a) => ({ seat: a.seat, accountId: a.playerId }));
      await this.lives.startMatch(matchId, "real", players, now);
      let t = t0;
      const limit = t0 + roomConfig.rules.gamesPerMatch * (roomConfig.thinkMs + 60_000);
      while (room.phase === "playing" && t < limit) {
        t += 500;
        room.tick(t);
      }
      const summary = room.summary();
      if (!summary || room.phase !== "finished") throw new Error("裏の試合が終わりませんでした");
      await this.lives.finishMatch(matchId, summary, now);
      await this.afterMatch(summary, now);
      return summary;
    } catch (error) {
      this.release(seats.map((s) => s.id));
      throw error;
    } finally {
      this.backgroundRunning = false;
    }
  }
}

/** 次の参加費を払えるか（現金と、残りの借入枠で） */
function canEnter(view: LifeView): boolean {
  return view.debt + Math.max(0, view.nextFee - view.cash) <= view.borrowingCap;
}

