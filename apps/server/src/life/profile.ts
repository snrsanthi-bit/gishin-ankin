/**
 * プロフィール（鏡）と牌譜（手帳）（決定事項10章「プロフィール」・7-1、開発仕様 10章）。
 *
 * - どちらも本人だけが見る。今の人生の記録だけで、人生が終わったら見られない（過去の人生の記録は見せない）
 * - 純資産 ＝ 現金 ＋ 鉱石の時価（相場）− 借金。順位は生存中の人生すべての中で数える
 * - 実績は「生き方」を称えるもの。わざと破産して得られる実績は作らない
 */
import type { GameResult } from "@gishin-ankin/rules";
import type { Life, Match, MatchSeat, Ore, Store, Tx } from "../store/types.ts";
import { ITEM_CATALOG } from "./items.ts";
import type { AchievementView, ProfileView, RecordDetailView, RecordSummaryView, TrajectoryView } from "./types.ts";

/** 純資産（万円） */
function netWorth(life: Life, ores: readonly Ore[], prices: ReadonlyMap<string, number>): number {
  return life.cash + ores.reduce((sum, o) => sum + (prices.get(o.kind) ?? 0), 0) - life.debt;
}

/**
 * 裏切られても信じた回数：全額を出したのに全員協力にならなかったゲーム（誰かが出し渋った）の、
 * 次のゲームでもまた全額を出した回数
 */
export function keptFaith(games: readonly GameResult[], seat: number): number {
  let n = 0;
  for (let i = 0; i + 1 < games.length; i++) {
    const g = games[i];
    const next = games[i + 1];
    const mine = g?.seats[seat];
    const mineNext = next?.seats[seat];
    if (!g || !mine || !mineNext) continue;
    const allInMine = (s: { contribution: number; moneyBefore: number }) => s.moneyBefore > 0 && s.contribution === s.moneyBefore;
    if (allInMine(mine) && g.kind !== "allIn" && allInMine(mineNext)) n++;
  }
  return n;
}

type Stats = { days: number; draws: number; bestNetWorth: number; bestMoneyOut: number; keptFaith: number };

/** 実績の一覧。閾値はあとで足してよい（設定ではなく、ここに並べる） */
function achievements(s: Stats): AchievementView[] {
  const steps = (id: string, label: (n: number) => string, value: number, levels: number[]): AchievementView[] =>
    levels.map((n) => ({ id: `${id}-${n}`, name: label(n), done: value >= n }));
  return [
    ...steps("days", (n) => `${n}日を生き延びた`, s.days, [10, 30, 100]),
    ...steps("draw", (n) => (n === 1 ? "初めてのDraw" : `Drawを${n}回`), s.draws, [1, 5, 20]),
    ...steps("faith", (n) => (n === 1 ? "裏切られても信じた" : `裏切られても${n}回信じた`), s.keptFaith, [1, 10]),
    ...steps("worth", (n) => `純資産${n}万に届いた`, s.bestNetWorth, [1000, 5000]),
  ];
}

export class ProfileService {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private async prices(tx: Tx): Promise<Map<string, number>> {
    return new Map((await tx.listMarket()).map((m) => [m.kind, m.price]));
  }

  /** 終わった試合の席と試合（人生のお金が動いた試合だけ） */
  private async finishedSeats(tx: Tx, lifeId: string): Promise<{ seat: MatchSeat; match: Match }[]> {
    const out: { seat: MatchSeat; match: Match }[] = [];
    for (const seat of await tx.listSeatsOfLife(lifeId)) {
      const match = await tx.getMatch(seat.matchId);
      if (match && match.status === "finished" && seat.settlement) out.push({ seat, match });
    }
    return out;
  }

  /** プロフィール。生存中の人生がなければ null */
  async profile(accountId: string): Promise<ProfileView | null> {
    return this.store.tx(async (tx) => {
      const life = await tx.findAliveLife(accountId);
      if (!life) return null;
      const prices = await this.prices(tx);
      const allOres = await tx.listAllOwnedOres();
      const oresOf = (id: string) => allOres.filter((o) => o.lifeId === id);
      const mine = netWorth(life, oresOf(life.id), prices);
      const others = (await tx.listAliveLives()).map((l) => netWorth(l, oresOf(l.id), prices));
      const rank = 1 + others.filter((w) => w > mine).length;
      return { rank, players: others.length, praises: await tx.countPraisesTo(accountId), ...(await this.lifeRecord(tx, life, mine)) };
    });
  }

  /**
   * 人生の軌跡（決定事項10章）：人生が終わったとき、記録を消す前に1回だけ見せる。
   * いちばん新しい人生が終わっていれば、その軌跡。新しい人生を始めたら見られない
   */
  async trajectory(accountId: string): Promise<TrajectoryView | null> {
    return this.store.tx(async (tx) => {
      const life = await tx.findLatestLife(accountId);
      if (!life || life.status !== "ended") return null;
      // 鉱石は差し押さえ済みなので、最後の純資産は 現金 − 借金
      const record = await this.lifeRecord(tx, life, life.cash - life.debt);
      const owned = new Set((await tx.listLifeItems(life.id)).map((i) => i.item));
      return {
        ...record,
        startedAt: life.startedAt.toISOString(),
        endedAt: (life.endedAt ?? life.startedAt).toISOString(),
        final: { cash: life.cash, debt: life.debt, nextFee: life.nextFee },
        items: ITEM_CATALOG.filter((d) => owned.has(d.id)).map((d) => d.name),
      };
    });
  }

  /** 人生の記録（プロフィールと軌跡で共通）。current は今の純資産 */
  private async lifeRecord(tx: Tx, life: Life, current: number): Promise<Omit<ProfileView, "rank" | "players" | "praises">> {
    const mine = current;
    {
      const seats = await this.finishedSeats(tx, life.id);
      // 試合ごとの純資産（鉱石は記録していないので、現金 − 借金）。今の純資産も最後に足す
      const history = seats.map(({ seat, match }) => ({
        at: (match.endedAt ?? match.startedAt).toISOString(),
        netWorth: (seat.settlement?.cashAfter ?? 0) - (seat.settlement?.debtAfter ?? 0),
      }));
      const stats: Stats = {
        days: life.matchesPlayed,
        draws: seats.filter(({ match }) => match.draw).length,
        bestNetWorth: Math.max(mine, ...history.map((h) => h.netWorth)),
        bestMoneyOut: Math.max(0, ...seats.map(({ seat }) => seat.settlement?.moneyOut ?? 0)),
        keptFaith: seats.reduce((sum, { seat, match }) => sum + keptFaith(match.record.games, seat.seat), 0),
      };
      return {
        netWorth: mine,
        ...stats,
        achievements: achievements(stats),
        history,
      };
    }
  }

  /** 牌譜の一覧（今の人生で終えた試合。新しい順） */
  async records(accountId: string): Promise<RecordSummaryView[] | null> {
    return this.store.tx(async (tx) => {
      const life = await tx.findAliveLife(accountId);
      if (!life) return null;
      const out: RecordSummaryView[] = [];
      for (const { seat, match } of await this.finishedSeats(tx, life.id)) {
        const others = await tx.getSeats(match.id);
        const money = seat.settlement?.moneyOut ?? 0;
        out.push({
          matchId: match.id,
          at: (match.endedAt ?? match.startedAt).toISOString(),
          kind: match.kind,
          draw: match.draw,
          moneyOut: money,
          rank: 1 + others.filter((s) => (s.settlement?.moneyOut ?? -1) > money).length,
          hanged: (match.record.votes ?? []).some((v) => v.hangedSeat === seat.seat),
        });
      }
      return out.reverse();
    });
  }

  /** 牌譜（1試合）。今の人生で座った試合だけ見られる。席番号と出資額だけで、アカウントとは結びつけない */
  async record(accountId: string, matchId: string): Promise<RecordDetailView | null> {
    return this.store.tx(async (tx) => {
      const life = await tx.findAliveLife(accountId);
      if (!life) return null;
      const found = (await this.finishedSeats(tx, life.id)).find(({ match }) => match.id === matchId);
      if (!found) return null;
      const { seat, match } = found;
      const games = match.record.games;
      return {
        matchId: match.id,
        at: (match.endedAt ?? match.startedAt).toISOString(),
        draw: match.draw,
        mySeat: seat.seat,
        seats: games[0]?.seats.length ?? 4,
        contributions: games.map((g) => g.seats.map((s) => (s ? s.contribution : null))),
        allIn: games.map((g) => g.kind === "allIn"),
        votes: match.record.votes ?? [],
      };
    });
  }
}
