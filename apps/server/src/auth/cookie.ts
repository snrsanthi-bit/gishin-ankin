/**
 * クッキーの読み書き。ログイン状態はクッキー（JavaScriptから読めない設定）で持つ
 */

export const SESSION_COOKIE = "sid";

/** Cookie ヘッダーを名前 → 値にする。形の崩れたものは無視する */
export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (!name || out.has(name)) continue;
    try {
      out.set(name, decodeURIComponent(raw));
    } catch {
      // 壊れた値は無視
    }
  }
  return out;
}

export type CookieOptions = {
  /** 秒。0 で消す */
  maxAgeSec: number;
  /** https で配信するときは true */
  secure: boolean;
};

export function serializeSessionCookie(token: string, options: CookieOptions): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSec))}`,
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  return serializeSessionCookie("", { maxAgeSec: 0, secure });
}

/** Discord ログインの途中で使う、使い捨ての印（state）。Discord から戻ってくるまでの10分だけ有効 */
export const OAUTH_STATE_COOKIE = "oauth_state";
const OAUTH_STATE_PATH = "/auth/discord";

export function serializeOAuthStateCookie(state: string, secure: boolean): string {
  const parts = [
    `${OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}`,
    `Path=${OAUTH_STATE_PATH}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${state ? 600 : 0}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
