/**
 * 賞賛・通報（決定事項10章「MVPの初期設定」、開発仕様 11章）。
 *
 * - 試合中か、試合後の結果発表中に送れる。1試合につき、相手1人へ1回まで（賞賛・通報それぞれ）
 * - 賞賛は記録して本人に表示するだけ（処分の判断には使わない）
 * - 通報はすべて運営の確認待ちに入る。通報された試合のチャットは、保存期間を過ぎても消さない
 * - 送られたことは、相手には知らせない
 * - ゲーム内の嘘（「出す」と言って出さない）とチーミングは違反ではない（規約に書く）
 */
import { StoreConflictError } from "../store/types.ts";
import type { Store } from "../store/types.ts";

export type ReactionKind = "praise" | "report";

export class Moderation {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** 賞賛・通報を記録する。できなければ理由 */
  async react(kind: ReactionKind, matchId: string, fromAccount: string, toAccount: string, seat: number, now: Date): Promise<string | null> {
    if (fromAccount === toAccount) return "自分には送れません";
    try {
      await this.store.tx(async (tx) => {
        if (kind === "praise") {
          await tx.addPraise({ matchId, fromAccount, toAccount, createdAt: now });
          return;
        }
        await tx.addReport({ matchId, fromAccount, toAccount, seat, status: "open", decision: null, createdAt: now, resolvedAt: null });
        // 通報された試合のチャットは、運営が確認するまで（処分の根拠として、その後も）消さない
        await tx.addChatHold({ matchId, reason: `report:${fromAccount}:${toAccount}`, holdUntil: null, createdAt: now });
      });
      return null;
    } catch (e) {
      if (e instanceof StoreConflictError) return kind === "praise" ? "この試合では、もう賞賛しています" : "この試合では、もう通報しています";
      throw e;
    }
  }

  /** 受けた賞賛の数（人生をまたいで数える） */
  async praisesTo(accountId: string): Promise<number> {
    return this.store.tx((tx) => tx.countPraisesTo(accountId));
  }
}
