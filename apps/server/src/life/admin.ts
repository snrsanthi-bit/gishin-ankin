/**
 * 運営の画面（開発仕様 12章「通報の確認」「ユーザー履歴」）。運営だけが使う。
 *
 * - 通報は「試合 × 通報された人」の単位（事案）でまとめる。数えるのは件数ではなく、通報した人の人数
 * - 事案を開くと：その試合のチャット全体（伏せ字の前も）、通報された人の過去のチャット（保存期間ぶん）、
 *   処分・棄権の履歴、受けた賞賛の数、人生の履歴
 * - 判断：違反なし／警告／重大な違反。警告と重大な違反は待ち時間をつける（standing.ts）。
 *   その事案の確認待ちの通報はまとめて対応済みにする
 * - 賞賛は見せるだけ。処分の判断の材料にはしない（決定事項10章）
 */
import { RESIDENT_PREFIX, type Store } from "../store/types.ts";
import { DEFAULT_CHAT_RETENTION_DAYS } from "./archive.ts";
import type { Decision, StandingDetail, StandingService } from "./standing.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export type ReportCase = {
  matchId: string;
  accountId: string;
  name: string;
  seat: number;
  /** 通報した人の人数 */
  reporters: number;
  status: "open" | "resolved";
  firstAt: string;
  lastAt: string;
  decision: string | null;
};

export type ChatLine = { seat: number; name: string | null; text: string; original: string | null; at: string; matchId: string };

export type CaseDetail = {
  matchId: string;
  matchKind: string;
  startedAt: string;
  endedAt: string | null;
  seats: { seat: number; name: string | null; resident: boolean; reported: boolean }[];
  chat: ChatLine[];
  reports: { from: string; status: "open" | "resolved"; decision: string | null; at: string }[];
  target: {
    accountId: string;
    name: string;
    praises: number;
    lives: { startedAt: string; endedAt: string | null; matches: number }[];
    standing: StandingDetail;
    /** 保存期間ぶんの、ほかの試合を含むチャット（新しい順） */
    recentChat: ChatLine[];
  };
};

export class AdminService {
  private readonly store: Store;
  private readonly standing: StandingService;
  private readonly retentionDays: number;

  constructor(store: Store, standing: StandingService, retentionDays = DEFAULT_CHAT_RETENTION_DAYS) {
    this.store = store;
    this.standing = standing;
    this.retentionDays = retentionDays;
  }

  /** 事案の一覧：確認待ちを先に（通報した人が多い順、古い順）、そのあと最近対応したもの */
  async cases(): Promise<ReportCase[]> {
    return this.store.tx(async (tx) => {
      const reports = [...(await tx.listReports("open", 1000)), ...(await tx.listReports("resolved", 300))];
      const byKey = new Map<string, ReportCase>();
      // 通報した人（同じ人の通報は DB の主キーで1件にしかならないが、数えるのは人数なので念のため人で数える）
      const reportersOf = new Map<string, Set<string>>();
      const names = new Map<string, string>();
      const nameOf = async (id: string) => {
        if (!names.has(id)) names.set(id, (await tx.getAccount(id))?.displayName ?? "（不明）");
        return names.get(id) ?? "";
      };
      for (const r of reports) {
        const key = `${r.matchId}\u0000${r.toAccount}`;
        const at = r.createdAt.toISOString();
        const who = reportersOf.get(key) ?? new Set<string>();
        who.add(r.fromAccount);
        reportersOf.set(key, who);
        const c = byKey.get(key);
        if (!c) {
          byKey.set(key, {
            matchId: r.matchId,
            accountId: r.toAccount,
            name: await nameOf(r.toAccount),
            seat: r.seat,
            reporters: 1,
            status: r.status,
            firstAt: at,
            lastAt: at,
            decision: r.decision,
          });
          continue;
        }
        c.reporters = who.size;
        if (r.status === "open") c.status = "open";
        if (at < c.firstAt) c.firstAt = at;
        if (at > c.lastAt) c.lastAt = at;
        c.decision ??= r.decision;
      }
      return [...byKey.values()].sort((a, b) => {
        if (a.status !== b.status) return a.status === "open" ? -1 : 1;
        if (a.status === "open") return b.reporters - a.reporters || a.firstAt.localeCompare(b.firstAt);
        return b.lastAt.localeCompare(a.lastAt);
      });
    });
  }

  /** 事案の中身。なければ null */
  async caseDetail(matchId: string, accountId: string, now: Date): Promise<CaseDetail | null> {
    return this.store.tx(async (tx) => {
      const match = await tx.getMatch(matchId);
      const target = await tx.getAccount(accountId);
      const reports = await tx.listReportsAbout(matchId, accountId);
      if (!match || !target || reports.length === 0) return null;
      const names = new Map<string, string>();
      const residents = new Set<string>();
      const nameOf = async (id: string | null) => {
        if (id === null) return null;
        if (!names.has(id)) {
          const a = await tx.getAccount(id);
          names.set(id, a?.displayName ?? "（不明）");
          if (a?.discordId.startsWith(RESIDENT_PREFIX)) residents.add(id);
        }
        return names.get(id) ?? null;
      };
      const seats = [];
      for (const s of await tx.getSeats(matchId)) {
        const name = await nameOf(s.accountId);
        seats.push({ seat: s.seat, name, resident: s.accountId !== null && residents.has(s.accountId), reported: s.accountId === accountId });
      }
      const line = async (m: { seat: number; accountId: string | null; text: string; original: string | null; createdAt: Date; matchId: string }) => ({
        seat: m.seat,
        name: await nameOf(m.accountId),
        text: m.text,
        original: m.original,
        at: m.createdAt.toISOString(),
        matchId: m.matchId,
      });
      const chat = [];
      for (const m of await tx.listChatMessages(matchId)) chat.push(await line(m));
      const recentChat = [];
      const since = new Date(now.getTime() - this.retentionDays * DAY_MS);
      for (const m of await tx.listChatOfAccount(accountId, since, 300)) recentChat.push(await line(m));
      const reportLines = [];
      for (const r of reports) {
        reportLines.push({ from: (await nameOf(r.fromAccount)) ?? "", status: r.status, decision: r.decision, at: r.createdAt.toISOString() });
      }
      return {
        matchId,
        matchKind: match.kind,
        startedAt: match.startedAt.toISOString(),
        endedAt: match.endedAt?.toISOString() ?? null,
        seats,
        chat,
        reports: reportLines,
        target: {
          accountId,
          name: target.displayName,
          praises: await tx.countPraisesTo(accountId),
          lives: (await tx.listLivesOfAccount(accountId)).map((l) => ({
            startedAt: l.startedAt.toISOString(),
            endedAt: l.endedAt?.toISOString() ?? null,
            matches: l.matchesPlayed,
          })),
          standing: await this.standing.detail(tx, accountId, now),
          recentChat,
        },
      };
    });
  }

  /**
   * 判断する。確認待ちの通報がなければ（もう誰かが対応した）理由を返す。
   * 2人の運営が同じ事案を同時に判断しても、処分は1回だけ：最初に通報された人の段階を固定（lockStanding）してから
   * 確認待ちかを読むので、あとの判断は先の判断が終わるまで待ち、終わったあとの状態（対応済み）を読む。
   * by：判断した運営の名前（通報の記録の判断の欄に残す）
   */
  async decide(
    input: { matchId: string; accountId: string; decision: Decision; waitMinutes?: number | null; note?: string | null; by?: string | null },
    now: Date,
  ): Promise<string | null> {
    return this.store.tx(async (tx) => {
      await tx.lockStanding(input.accountId);
      const open = (await tx.listReportsAbout(input.matchId, input.accountId)).filter((r) => r.status === "open");
      if (open.length === 0) return "確認待ちの通報はありません（もう対応済みです）";
      const sanction = await this.standing.decide(tx, input, now);
      const what = sanction
        ? `${sanction.kind === "serious" ? "重大な違反" : "警告"}（段階${sanction.level}、待ち時間${sanction.waitMinutes}分）${sanction.note ? `：${sanction.note}` : ""}`
        : "違反なし";
      const text = input.by ? `${what}［判断：${input.by}］` : what;
      // 段階を固定しているので、ここで0件になることはないはず。なったら処分ごと取り消す（トランザクションを戻す）
      if ((await tx.resolveReports(input.matchId, input.accountId, text, now)) === 0) {
        throw new Error("通報を対応済みにできませんでした");
      }
      return null;
    });
  }
}
