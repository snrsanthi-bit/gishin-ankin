/**
 * 処分と棄権（決定事項8章「棄権のペナルティ」、10章「MVPの初期設定」、開発仕様 6-3・11章）。
 *
 * - 処分はすべて「マッチングまでの待ち時間」で表す（アカウントの削除・永久停止はしない）
 * - 警告：運営が通報を確認して決める。違反のない期間が WARNING_DECAY_DAYS 続くごとに1段階下げる。
 *   重大な違反で上がった段階は下げない
 * - 棄権カウンター：本番で棄権すると1つ上がる（違反歴とは別）。1回目は記録だけ、2回目から待ち時間。
 *   棄権のない期間が FORFEIT_DECAY_DAYS 続くごとに1段階下げる
 * - 待ち時間がつくと、その時刻まで試合を探せない（処分と棄権のうち、長いほう）
 * - 処分・棄権は本人に知らせる（次にロビーを開いたとき、1回だけ）
 * - 段階は「違反・棄権をした時点の段階」と時刻を持ち、日がたって下がる分は読むたびに計算する
 */
import type { Sanction, SanctionKind, Standing, Store, Tx } from "../store/types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export type StandingConfig = {
  warningDecayDays: number;
  forfeitDecayDays: number;
  /** 警告の段階ごとの待ち時間（分）。1段階目から。段階が表より上なら最後の値 */
  warningWaitMinutes: readonly number[];
  /** 棄権の段階ごとの待ち時間（分）。1回目から */
  forfeitWaitMinutes: readonly number[];
  /** 運営が決められる待ち時間の上限（分） */
  maxWaitMinutes: number;
};

/**
 * 初期値【暫定】。棄権は決定事項8章の「1回目は記録のみ、10分 → 30分 → 1時間」。
 * 警告の待ち時間は決めていなかったので、「1段階目は注意だけ、1時間 → 1日 → 7日」とした（運営が1件ごとに変えられる）
 */
export const DEFAULT_STANDING_CONFIG: StandingConfig = {
  warningDecayDays: 30,
  forfeitDecayDays: 7,
  warningWaitMinutes: [0, 60, 24 * 60, 7 * 24 * 60],
  forfeitWaitMinutes: [0, 10, 30, 60],
  maxWaitMinutes: 30 * 24 * 60,
};

/** 日がたって下がったあとの段階 */
export function decayedLevel(level: number, floor: number, at: Date | null, now: Date, decayDays: number): number {
  if (!at || level <= 0) return level;
  const steps = Math.floor((now.getTime() - at.getTime()) / (decayDays * DAY_MS));
  return Math.max(floor, level - Math.max(0, steps));
}

export const waitFor = (table: readonly number[], level: number): number =>
  level <= 0 || table.length === 0 ? 0 : (table[Math.min(level, table.length) - 1] ?? 0);

const emptyStanding = (accountId: string): Standing => ({
  accountId,
  warningLevel: 0,
  warningFloor: 0,
  warningAt: null,
  forfeitLevel: 0,
  forfeitAt: null,
  blockedUntil: null,
  blockedReason: null,
});

/** 本人に見せる知らせ */
export type StandingNotice = {
  kind: SanctionKind;
  level: number;
  waitMinutes: number;
  note: string | null;
  at: string;
};

/** 本人に見せる状態（/api/me） */
export type StandingView = {
  /** 試合を探せるようになる時刻（ISO）。今探せるなら null */
  blockedUntil: string | null;
  blockedReason: "warning" | "forfeit" | null;
  /** まだ見ていない知らせ */
  notices: StandingNotice[];
};

/** 運営に見せる状態 */
export type StandingDetail = {
  warningLevel: number;
  warningFloor: number;
  forfeitLevel: number;
  blockedUntil: string | null;
  blockedReason: "warning" | "forfeit" | null;
  sanctions: (Omit<Sanction, "createdAt" | "seenAt" | "accountId"> & { at: string; seen: boolean })[];
};

export type Decision = "none" | "warning" | "serious";

export class StandingService {
  private readonly store: Store;
  readonly config: StandingConfig;

  constructor(store: Store, config: StandingConfig = DEFAULT_STANDING_CONFIG) {
    this.store = store;
    this.config = config;
  }

  /** 試合を探せない理由。探せるなら null */
  async blockedMessage(accountId: string, now: Date): Promise<string | null> {
    const st = await this.store.tx((tx) => tx.getStanding(accountId));
    if (!st?.blockedUntil || st.blockedUntil <= now) return null;
    const why = st.blockedReason === "forfeit" ? "棄権が続いたため" : "運営の判断により";
    return `${why}、あと${formatWait(st.blockedUntil.getTime() - now.getTime())}は試合を探せません`;
  }

  /** 本番で棄権した。段階を上げ、2回目からは待ち時間をつける */
  async recordForfeit(accountId: string, matchId: string | null, now: Date): Promise<Sanction> {
    return this.store.tx((tx) => this.applyForfeit(tx, accountId, matchId, now));
  }

  /**
   * 棄権を記録する（呼んだ側のトランザクションの中で）。試合後の処理（LifeService.finishMatch）と同じトランザクションで呼び、
   * 試合は終わったのに棄権が数えられていない、ということが起きないようにする
   */
  async applyForfeit(tx: Tx, accountId: string, matchId: string | null, now: Date): Promise<Sanction> {
    const st = await tx.lockStanding(accountId);
    const level = decayedLevel(st.forfeitLevel, 0, st.forfeitAt, now, this.config.forfeitDecayDays) + 1;
    const wait = waitFor(this.config.forfeitWaitMinutes, level);
    const next: Standing = { ...st, forfeitLevel: level, forfeitAt: now };
    await tx.putStanding(block(next, wait, "forfeit", now));
    return tx.addSanction({ accountId, kind: "forfeit", level, waitMinutes: wait, matchId, note: null, createdAt: now, seenAt: null });
  }

  /**
   * 運営が通報を確認して決める。違反なしなら通報を閉じるだけ。
   * 警告・重大な違反なら段階を上げて待ち時間をつける（waitMinutes を渡せば、表の値の代わりにそれを使う）。
   * 段階は lockStanding で固定してから読む（呼ぶ側が、その前に lockStanding していてもよい）
   */
  async decide(
    tx: Tx,
    input: { accountId: string; matchId: string | null; decision: Decision; waitMinutes?: number | null; note?: string | null },
    now: Date,
  ): Promise<Sanction | null> {
    if (input.decision === "none") return null;
    const st = await tx.lockStanding(input.accountId);
    const current = decayedLevel(st.warningLevel, st.warningFloor, st.warningAt, now, this.config.warningDecayDays);
    const level = current + 1;
    const wait = clampWait(input.waitMinutes ?? waitFor(this.config.warningWaitMinutes, level), this.config.maxWaitMinutes);
    const floor = input.decision === "serious" ? level : Math.min(st.warningFloor, level);
    const next: Standing = { ...st, warningLevel: level, warningFloor: floor, warningAt: now };
    await tx.putStanding(block(next, wait, "warning", now));
    const note = input.note?.trim() ? input.note.trim().slice(0, 200) : null;
    return tx.addSanction({
      accountId: input.accountId,
      kind: input.decision,
      level,
      waitMinutes: wait,
      matchId: input.matchId,
      note,
      createdAt: now,
      seenAt: null,
    });
  }

  /** 本人に見せる状態 */
  async view(accountId: string, now: Date): Promise<StandingView> {
    return this.store.tx(async (tx) => {
      const st = await tx.getStanding(accountId);
      const unseen = (await tx.listSanctions(accountId)).filter((x) => x.seenAt === null);
      const blocked = st?.blockedUntil && st.blockedUntil > now ? st : null;
      return {
        blockedUntil: blocked?.blockedUntil?.toISOString() ?? null,
        blockedReason: blocked?.blockedReason ?? null,
        notices: unseen.map((x) => ({ kind: x.kind, level: x.level, waitMinutes: x.waitMinutes, note: x.note, at: x.createdAt.toISOString() })),
      };
    });
  }

  async markSeen(accountId: string, now: Date): Promise<void> {
    await this.store.tx((tx) => tx.markSanctionsSeen(accountId, now));
  }

  /** 運営に見せる状態（段階は日がたって下がったあとのもの） */
  async detail(tx: Tx, accountId: string, now: Date): Promise<StandingDetail> {
    const st = (await tx.getStanding(accountId)) ?? emptyStanding(accountId);
    const sanctions = await tx.listSanctions(accountId);
    const blocked = st.blockedUntil && st.blockedUntil > now;
    return {
      warningLevel: decayedLevel(st.warningLevel, st.warningFloor, st.warningAt, now, this.config.warningDecayDays),
      warningFloor: st.warningFloor,
      forfeitLevel: decayedLevel(st.forfeitLevel, 0, st.forfeitAt, now, this.config.forfeitDecayDays),
      blockedUntil: blocked ? (st.blockedUntil?.toISOString() ?? null) : null,
      blockedReason: blocked ? st.blockedReason : null,
      sanctions: sanctions.map((x) => ({
        id: x.id,
        kind: x.kind,
        level: x.level,
        waitMinutes: x.waitMinutes,
        matchId: x.matchId,
        note: x.note,
        at: x.createdAt.toISOString(),
        seen: x.seenAt !== null,
      })),
    };
  }
}

/** 待ち時間をつける（すでについている待ち時間のほうが長ければ、そのまま） */
function block(st: Standing, waitMinutes: number, reason: "warning" | "forfeit", now: Date): Standing {
  if (waitMinutes <= 0) return st;
  const until = new Date(now.getTime() + waitMinutes * MINUTE_MS);
  if (st.blockedUntil && st.blockedUntil >= until) return st;
  return { ...st, blockedUntil: until, blockedReason: reason };
}

function clampWait(minutes: number, max: number): number {
  if (!Number.isFinite(minutes)) return 0;
  return Math.min(max, Math.max(0, Math.floor(minutes)));
}

/** 残り時間を「12分」「3時間」「2日」のように */
export function formatWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE_MS));
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return `${hours}時間`;
  return `${Math.ceil(hours / 24)}日`;
}
