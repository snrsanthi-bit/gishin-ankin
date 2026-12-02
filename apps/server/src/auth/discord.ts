/**
 * Discord でログイン（OAuth2 の認可コード）。もらうのは本人の識別（identify）だけ。メールアドレスなどはもらわない
 *
 *   1. /auth/discord        → Discord の確認画面へ送る（state をクッキーに入れておく）
 *   2. /auth/discord/callback?code=…&state=…  → state を確かめ、code をトークンに換え、本人の id と名前をもらう
 *
 * 設定：DISCORD_CLIENT_ID、DISCORD_CLIENT_SECRET、DISCORD_REDIRECT_URI（Discord の開発者ページで発行）
 *
 * 中継（任意）：DISCORD_RELAY_URL と DISCORD_RELAY_SECRET を両方入れると、手順2の Discord への問い合わせを
 *   Cloudflare Workers の中継（relay/discord-relay.js）経由にする。サーバーの出口IP（Render は共有）が
 *   Cloudflare にブロックされても、ログインできるようにするため。手順1の確認画面は本人のブラウザが開くので関係ない
 */

export type DiscordConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Discord の API に直接つながず、中継を通すとき */
  relay?: { url: string; secret: string };
};

export type DiscordUser = { id: string; displayName: string };

const AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const API_BASE = "https://discord.com/api";
/** 中継に合言葉を渡すヘッダー（中継はこれを Discord には渡さない） */
export const RELAY_SECRET_HEADER = "x-relay-secret";

/** 環境変数から読む。3つそろっていなければ null（Discord ログインは使えない） */
export function discordConfigFromEnv(env: NodeJS.ProcessEnv): DiscordConfig | null {
  const clientId = env["DISCORD_CLIENT_ID"]?.trim();
  const clientSecret = env["DISCORD_CLIENT_SECRET"]?.trim();
  const redirectUri = env["DISCORD_REDIRECT_URI"]?.trim();
  if (!clientId || !clientSecret || !redirectUri) return null;
  const relayUrl = env["DISCORD_RELAY_URL"]?.trim();
  const relaySecret = env["DISCORD_RELAY_SECRET"]?.trim();
  if (!relayUrl && !relaySecret) return { clientId, clientSecret, redirectUri };
  // 片方だけ、または http の中継は設定の間違い。黙って直接つなぐと原因が分かりにくいので、起動時に止める
  if (!relayUrl || !relaySecret) throw new Error("DISCORD_RELAY_URL と DISCORD_RELAY_SECRET は両方入れてください");
  if (!relayUrl.startsWith("https://")) throw new Error("DISCORD_RELAY_URL は https:// で始めてください");
  return { clientId, clientSecret, redirectUri, relay: { url: relayUrl.replace(/\/+$/, ""), secret: relaySecret } };
}

export class DiscordOAuth {
  private readonly config: DiscordConfig;
  private readonly fetch: typeof fetch;

  constructor(config: DiscordConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.fetch = fetchImpl;
  }

  authorizeUrl(state: string): string {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      scope: "identify",
      redirect_uri: this.config.redirectUri,
      state,
      // 2回目からは確認画面を出さない（一度許可していれば）
      prompt: "none",
    });
    return `${AUTHORIZE_URL}?${params.toString()}`;
  }

  /** 中継を通しているか（起動時のログ用） */
  get viaRelay(): boolean {
    return this.config.relay !== undefined;
  }

  /** Discord の API（または中継）へ送る。中継なら合言葉を付ける */
  private api(path: string, init: { method?: string; headers: Record<string, string>; body?: string }): Promise<Response> {
    const relay = this.config.relay;
    const headers = relay ? { ...init.headers, [RELAY_SECRET_HEADER]: relay.secret } : init.headers;
    return this.fetch(`${relay ? relay.url : API_BASE}${path}`, { ...init, headers });
  }

  /** code を本人の情報に換える。失敗したら例外 */
  async userFromCode(code: string): Promise<DiscordUser> {
    const tokenRes = await this.api("/oauth2/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.config.redirectUri,
      }).toString(),
    });
    if (!tokenRes.ok) throw new Error(`Discord のトークンをもらえません（${await describeFailure(tokenRes)}）`);
    const token = (await tokenRes.json()) as { access_token?: unknown };
    if (typeof token.access_token !== "string") throw new Error("Discord のトークンの形が正しくありません");

    const meRes = await this.api("/users/@me", { headers: { authorization: `Bearer ${token.access_token}` } });
    if (!meRes.ok) throw new Error(`Discord の本人の情報をもらえません（${await describeFailure(meRes)}）`);
    const me = (await meRes.json()) as { id?: unknown; username?: unknown; global_name?: unknown };
    if (typeof me.id !== "string" || !/^\d{1,30}$/.test(me.id)) throw new Error("Discord の本人の情報の形が正しくありません");
    return { id: me.id, displayName: cleanDisplayName(me.global_name, me.username) };
  }
}

/**
 * 失敗の中身をログ用に短くまとめる。
 * 429 には「Discord の利用制限」と「Cloudflare によるIPの一時ブロック（error code: 1015）」の2種類があり、
 * 後者はサーバーの出口IP（共有）が原因で、こちらのコードでは直せない。どちらかをログで見分けられるようにする。
 * 本文は先頭だけ。秘密の値は返ってこない（返ってくるのはエラーの説明だけ）
 */
async function describeFailure(res: Response): Promise<string> {
  const parts = [String(res.status)];
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) parts.push(`retry-after ${retryAfter}秒`);
  let body = "";
  try {
    body = await res.text();
  } catch {
    // 本文が読めなくても、状態コードだけで記録する
  }
  if (/error code:\s*1015/i.test(body)) parts.push("Cloudflare のIPブロック（1015）");
  else if (/global rate limit/i.test(body)) parts.push("Discord 全体の利用制限");
  const snippet = body.replace(/\s+/g, " ").trim().slice(0, 160);
  if (snippet) parts.push(snippet);
  return parts.join("／");
}

/** 表示名（本人のロビーにだけ出す）。表示名 → ユーザー名の順に使い、32文字までにする */
function cleanDisplayName(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const name = c.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
    if (name) return [...name].slice(0, 32).join("");
  }
  return "名無し";
}
