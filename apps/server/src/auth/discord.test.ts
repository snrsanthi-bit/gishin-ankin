import assert from "node:assert/strict";
import { test } from "node:test";
import { DiscordOAuth, RELAY_SECRET_HEADER, discordConfigFromEnv } from "./discord.ts";

const config = { clientId: "cid", clientSecret: "secret", redirectUri: "http://localhost:5173/auth/discord/callback" };

/** Discord の代わり。呼ばれた URL と中身を記録する */
function fakeDiscord(user: object, tokenStatus = 200) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/oauth2/token")) {
      return new Response(JSON.stringify({ access_token: "at", token_type: "Bearer" }), { status: tokenStatus });
    }
    if (url.endsWith("/users/@me")) return new Response(JSON.stringify(user), { status: 200 });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  return { impl, calls };
}

test("設定は3つそろったときだけ使える", () => {
  assert.equal(discordConfigFromEnv({ DISCORD_CLIENT_ID: "a", DISCORD_CLIENT_SECRET: "b" }), null);
  assert.equal(discordConfigFromEnv({ DISCORD_CLIENT_ID: "a", DISCORD_CLIENT_SECRET: " ", DISCORD_REDIRECT_URI: "c" }), null);
  assert.deepEqual(discordConfigFromEnv({ DISCORD_CLIENT_ID: "a", DISCORD_CLIENT_SECRET: "b", DISCORD_REDIRECT_URI: "c" }), {
    clientId: "a",
    clientSecret: "b",
    redirectUri: "c",
  });
});

test("確認画面の URL：identify だけを頼み、state を付ける", () => {
  const url = new URL(new DiscordOAuth(config).authorizeUrl("st"));
  assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(url.searchParams.get("scope"), "identify");
  assert.equal(url.searchParams.get("client_id"), "cid");
  assert.equal(url.searchParams.get("redirect_uri"), config.redirectUri);
  assert.equal(url.searchParams.get("state"), "st");
  assert.equal(url.searchParams.get("response_type"), "code");
});

test("code を本人の id と名前に換える。シークレットは Basic 認証で送る", async () => {
  const d = fakeDiscord({ id: "123456789012345678", username: "taro_1", global_name: "たろう" });
  const user = await new DiscordOAuth(config, d.impl).userFromCode("the-code");
  assert.deepEqual(user, { id: "123456789012345678", displayName: "たろう" });

  const token = d.calls[0];
  assert.ok(token);
  const headers = token.init?.headers as Record<string, string>;
  assert.equal(headers["authorization"], `Basic ${Buffer.from("cid:secret").toString("base64")}`);
  const body = new URLSearchParams(String(token.init?.body));
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("code"), "the-code");
  assert.equal(body.get("client_secret"), null);

  const me = d.calls[1];
  assert.equal((me?.init?.headers as Record<string, string>)["authorization"], "Bearer at");
});

test("表示名がなければユーザー名。制御文字は取り、32文字まで", async () => {
  const a = await new DiscordOAuth(config, fakeDiscord({ id: "1", username: "taro", global_name: null }).impl).userFromCode("c");
  assert.equal(a.displayName, "taro");
  const b = await new DiscordOAuth(config, fakeDiscord({ id: "1", username: "x", global_name: `a‮${"b".repeat(40)}` }).impl).userFromCode("c");
  assert.equal(b.displayName, `a${"b".repeat(31)}`);
});

test("Discord が断ったり、形がおかしければ失敗する", async () => {
  await assert.rejects(new DiscordOAuth(config, fakeDiscord({ id: "1" }, 400).impl).userFromCode("c"), /トークン/);
  await assert.rejects(new DiscordOAuth(config, fakeDiscord({ id: 1 }).impl).userFromCode("c"), /形/);
});

test("中継の設定は2つそろったときだけ。片方だけ・http は起動時に止める", () => {
  const base = { DISCORD_CLIENT_ID: "a", DISCORD_CLIENT_SECRET: "b", DISCORD_REDIRECT_URI: "c" };
  assert.equal(discordConfigFromEnv(base)?.relay, undefined);
  assert.deepEqual(discordConfigFromEnv({ ...base, DISCORD_RELAY_URL: "https://r.example.workers.dev/", DISCORD_RELAY_SECRET: "s" })?.relay, {
    url: "https://r.example.workers.dev",
    secret: "s",
  });
  assert.throws(() => discordConfigFromEnv({ ...base, DISCORD_RELAY_URL: "https://r.example.workers.dev" }));
  assert.throws(() => discordConfigFromEnv({ ...base, DISCORD_RELAY_SECRET: "s" }));
  assert.throws(() => discordConfigFromEnv({ ...base, DISCORD_RELAY_URL: "http://r.example", DISCORD_RELAY_SECRET: "s" }));
});

test("中継を使うときは、中継に合言葉を付けて送る（直接のときは付けない）", async () => {
  const direct = fakeDiscord({ id: "1", username: "u" });
  await new DiscordOAuth(config, direct.impl).userFromCode("code");
  assert.deepEqual(
    direct.calls.map((c) => c.url),
    ["https://discord.com/api/oauth2/token", "https://discord.com/api/users/@me"],
  );
  assert.ok(direct.calls.every((c) => !(RELAY_SECRET_HEADER in ((c.init?.headers ?? {}) as Record<string, string>))));

  const relayed = fakeDiscord({ id: "1", username: "u" });
  const oauth = new DiscordOAuth({ ...config, relay: { url: "https://r.example.workers.dev", secret: "s" } }, relayed.impl);
  assert.equal(oauth.viaRelay, true);
  const user = await oauth.userFromCode("code");
  assert.equal(user.id, "1");
  assert.deepEqual(
    relayed.calls.map((c) => c.url),
    ["https://r.example.workers.dev/oauth2/token", "https://r.example.workers.dev/users/@me"],
  );
  for (const c of relayed.calls) {
    const headers = (c.init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers[RELAY_SECRET_HEADER], "s");
    assert.ok(headers["authorization"]); // Discord に渡す認証はそのまま
  }
});
