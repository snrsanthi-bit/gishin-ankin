/**
 * ログイン状態（セッション）の発行・確認・取り消し。
 * - トークンはランダムな32バイト。DBにはハッシュ（SHA-256）だけを保存する（DBが漏れてもログインに使えない）
 * - アカウントは「Discordアカウント1つにつき1つ」。開発用の仮ログインは discord_id を "dev:名前" にして同じ形で扱う
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Account, Store } from "../store/types.ts";

export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 開発用の仮ログインの名前：1〜20文字、制御文字なし、前後の空白は取る */
export function cleanDevName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (name.length < 1 || [...name].length > 20) return null;
  if (/[\p{Cc}\p{Cf}]/u.test(name)) return null;
  return name;
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export type AuthOptions = {
  sessionTtlMs?: number;
  newId?: () => string;
  newToken?: () => string;
};

export type Login = { token: string; account: Account; expiresAt: Date };

export class AuthService {
  private readonly store: Store;
  private readonly ttlMs: number;
  private readonly newId: () => string;
  private readonly newToken: () => string;

  constructor(store: Store, options: AuthOptions = {}) {
    this.store = store;
    this.ttlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.newId = options.newId ?? randomUUID;
    this.newToken = options.newToken ?? (() => randomBytes(32).toString("base64url"));
  }

  get sessionTtlMs(): number {
    return this.ttlMs;
  }

  /**
   * 外部のアカウント（Discord など）の id でログインする。初めてならアカウントを作る。
   * 名前が変わっていれば新しい名前にする
   */
  async loginExternal(discordId: string, displayName: string, now: Date): Promise<Login> {
    const token = this.newToken();
    const expiresAt = new Date(now.getTime() + this.ttlMs);
    const account = await this.store.tx(async (tx) => {
      let account = await tx.findAccountByDiscordId(discordId);
      if (!account) {
        account = { id: this.newId(), discordId, displayName, createdAt: now };
        await tx.createAccount(account);
      } else if (account.displayName !== displayName) {
        await tx.updateAccountName(account.id, displayName);
        account = { ...account, displayName };
      }
      await tx.createSession({ tokenHash: hashToken(token), accountId: account.id, createdAt: now, expiresAt });
      return account;
    });
    return { token, account, expiresAt };
  }

  /** 開発用の仮ログイン。名前だけで入れる（公開する環境では使わせない。呼ぶ側で止める） */
  loginDev(name: string, now: Date): Promise<Login> {
    return this.loginExternal(`dev:${name}`, name, now);
  }

  /** トークンからアカウントを探す。期限切れ・取り消し済みなら null */
  async resolve(token: string | undefined, now: Date): Promise<Account | null> {
    if (!token) return null;
    return this.store.tx(async (tx) => {
      const session = await tx.findSession(hashToken(token), now);
      return session ? tx.getAccount(session.accountId) : null;
    });
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.store.tx((tx) => tx.deleteSession(hashToken(token)));
  }

  deleteExpiredSessions(now: Date): Promise<number> {
    return this.store.tx((tx) => tx.deleteExpiredSessions(now));
  }
}
