/**
 * Discord でログイン（OAuth2 の認可コード）。もらうのは本人の識別（identify）だけ。メールアドレスなどはもらわない
 *
 *   1. /auth/discord        → Discord の確認画面へ送る（state をクッキーに入れておく）
 *   2. /auth/discord/callback?code=…&state=…  → state を確かめ、code をトークンに換え、本人の id と名前をもらう
 *
 * 設定：DISCORD_CLIENT_ID、DISCORD_CLIENT_SECRET、DISCORD_REDIRECT_URI（Discord の開発者ページで発行）
 */

export type DiscordConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

export type DiscordUser = { id: string; displayName: string };

const AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const TOKEN_URL = "https://discord.com/api/oauth2/token";
const ME_URL = "https://discord.com/api/users/@me";

/** 環境変数から読む。3つそろっていなければ null（Discord ログインは使えない） */
export function discordConfigFromEnv(env: NodeJS.ProcessEnv): DiscordConfig | null {
  const clientId = env["DISCORD_CLIENT_ID"]?.trim();
  const clientSecret = env["DISCORD_CLIENT_SECRET"]?.trim();
  const redirectUri = env["DISCORD_REDIRECT_URI"]?.trim();
  if (!clientId || !clientSecret || !redirectUri) return null;
  return { clientId, clientSecret, redirectUri };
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

  /** code を本人の情報に換える。失敗したら例外 */
  async userFromCode(code: string): Promise<DiscordUser> {
    const tokenRes = await this.fetch(TOKEN_URL, {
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

    const meRes = await this.fetch(ME_URL, { headers: { authorization: `Bearer ${token.access_token}` } });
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
