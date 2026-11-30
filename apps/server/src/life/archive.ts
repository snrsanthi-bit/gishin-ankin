/**
 * チャットの運営用の記録と、毎日の片づけ（設計：claude/設計_epic-life.md 3-4）
 * - 伏せ字にしたときだけ、元の文章を残す（電話番号などを必要以上に持たない）
 * - 保存期間（初期値180日）を過ぎたチャットと、期限切れのセッションを消す。印のある試合のチャットは残す
 */
import type { Store } from "../store/types.ts";

export const DEFAULT_CHAT_RETENTION_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ChatToSave = {
  matchId: string;
  seat: number;
  accountId: string | null;
  text: string;
  original: string;
  masked: boolean;
  at: Date;
};

export class Archive {
  private readonly store: Store;
  private readonly retentionDays: number;

  constructor(store: Store, retentionDays = DEFAULT_CHAT_RETENTION_DAYS) {
    this.store = store;
    this.retentionDays = retentionDays;
  }

  async saveChat(c: ChatToSave): Promise<void> {
    await this.store.tx((tx) =>
      tx.addChatMessage({
        matchId: c.matchId,
        seat: c.seat,
        accountId: c.accountId,
        text: c.text,
        original: c.masked ? c.original : null,
        createdAt: c.at,
      }),
    );
  }

  /** 毎日の片づけ。消した数を返す */
  async cleanup(now: Date): Promise<{ chat: number; sessions: number }> {
    const before = new Date(now.getTime() - this.retentionDays * DAY_MS);
    return this.store.tx(async (tx) => ({
      chat: await tx.deleteExpiredChat(before, now),
      sessions: await tx.deleteExpiredSessions(now),
    }));
  }
}
