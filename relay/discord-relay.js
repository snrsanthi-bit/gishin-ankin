/**
 * Discord への中継（Cloudflare Workers に置く）
 *
 * Render の無料サーバーは出口IPを他の人と共有しているので、Discord（Cloudflare）にIPごと
 * 一時的にブロックされることがある。ログインのときにサーバーから Discord へ問い合わせる2つだけを、
 * Cloudflare から出し直す。
 *
 *   POST /oauth2/token   → https://discord.com/api/oauth2/token（code をトークンに換える）
 *   GET  /users/@me      → https://discord.com/api/users/@me（本人の id と名前）
 *
 * それ以外はすべて 404。合言葉（x-relay-secret）が合わなければ 403。
 * 設定：Workers の「変数とシークレット」に RELAY_SECRET（Render の DISCORD_RELAY_SECRET と同じ値）を Secret で入れる
 * 中身は記録しない（トークンやシークレットが通るため。console.log を足さないこと）
 */

const DISCORD_API = "https://discord.com/api";
const ALLOWED = new Set(["POST /oauth2/token", "GET /users/@me"]);
/** Discord に渡すヘッダー（合言葉などは渡さない） */
const PASS_REQUEST_HEADERS = ["authorization", "content-type"];
/** サーバーに返すヘッダー（429 の待ち時間をサーバーのログで見られるように） */
const PASS_RESPONSE_HEADERS = ["content-type", "retry-after"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!ALLOWED.has(`${request.method} ${url.pathname}`)) return new Response("not found", { status: 404 });

    const secret = typeof env.RELAY_SECRET === "string" ? env.RELAY_SECRET : "";
    if (!secret || !(await sameSecret(request.headers.get("x-relay-secret") ?? "", secret))) {
      return new Response("forbidden", { status: 403 });
    }

    const headers = new Headers({ "user-agent": "gishin-ankin-relay (https://gishin-ankin.onrender.com, 1)" });
    for (const name of PASS_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const res = await fetch(`${DISCORD_API}${url.pathname}`, {
      method: request.method,
      headers,
      body: request.method === "POST" ? await request.text() : undefined,
    });

    const out = new Headers({ "cache-control": "no-store" });
    for (const name of PASS_RESPONSE_HEADERS) {
      const value = res.headers.get(name);
      if (value) out.set(name, value);
    }
    return new Response(res.body, { status: res.status, headers: out });
  },
};

/** 合言葉の比較（かかる時間で中身を推測されないように） */
async function sameSecret(given, expected) {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}
