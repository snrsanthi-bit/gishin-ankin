import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AuthService } from "./auth/auth.ts";
import { DiscordOAuth } from "./auth/discord.ts";
import { DEFAULT_CONFIG } from "@gishin-ankin/rules";
import { ProfileService } from "./life/profile.ts";
import { BgmLibrary, xor } from "./bgm.ts";
import { LifeService } from "./life/service.ts";
import { createHttpHandler, originAllowed } from "./http.ts";
import { MemoryStore } from "./store/memory.ts";

let everyonePlaying = false;

async function serve(devLogin: boolean): Promise<{ server: Server; base: string }> {
  const auth = new AuthService(new MemoryStore());
  const server = createServer(
    createHttpHandler({ auth, devLogin, secureCookie: false, isPlaying: () => everyonePlaying }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

const postJson = (url: string, body: unknown, cookie?: string) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });

const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

describe("HTTP（仮ログインあり）", () => {
  let server: Server;
  let base: string;
  before(async () => ({ server, base } = await serve(true)));
  after(() => server.close());

  test("ログインしていなければ /api/me は 401", async () => {
    const res = await fetch(`${base}/api/me`);
    assert.equal(res.status, 401);
  });

  test("仮ログイン → クッキーで /api/me → ログアウトで使えなくなる", async () => {
    const login = await postJson(`${base}/auth/dev`, { name: "たろう" });
    assert.equal(login.status, 200);
    assert.deepEqual(await login.json(), { account: { displayName: "たろう" } });
    const setCookie = login.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/);
    const cookie = cookieOf(login);

    const me = await fetch(`${base}/api/me`, { headers: { cookie } });
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), { account: { displayName: "たろう" }, playing: false, life: null, standing: null, admin: false });

    const out = await postJson(`${base}/auth/logout`, {}, cookie);
    assert.equal(out.status, 200);
    assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal((await fetch(`${base}/api/me`, { headers: { cookie } })).status, 401);
  });

  test("名前がおかしければ 400、JSON 以外は 415、大きすぎれば 413", async () => {
    assert.equal((await postJson(`${base}/auth/dev`, { name: "" })).status, 400);
    assert.equal((await postJson(`${base}/auth/dev`, {})).status, 400);
    const form = await fetch(`${base}/auth/dev`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "name=x",
    });
    assert.equal(form.status, 415);
    assert.equal((await postJson(`${base}/auth/dev`, { name: "x".repeat(5000) })).status, 413);
  });

  test("試合の途中なら /api/me で分かる（リロードしたあと試合に戻るため）", async () => {
    const cookie = cookieOf(await postJson(`${base}/auth/dev`, { name: "じろう" }));
    const me = async () => ((await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { playing: boolean }).playing;
    assert.equal(await me(), false);
    everyonePlaying = true;
    try {
      assert.equal(await me(), true);
    } finally {
      everyonePlaying = false;
    }
  });

  test("使えるログインの方法を返す", async () => {
    assert.deepEqual(await (await fetch(`${base}/api/auth-options`)).json(), { dev: true, discord: false });
  });

  test("ないところは 404", async () => {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  });
});

describe("HTTP（仮ログインなし＝公開する環境）", () => {
  let server: Server;
  let base: string;
  before(async () => ({ server, base } = await serve(false)));
  after(() => server.close());

  test("仮ログインは使えない", async () => {
    assert.equal((await postJson(`${base}/auth/dev`, { name: "たろう" })).status, 404);
    assert.deepEqual(await (await fetch(`${base}/api/auth-options`)).json(), { dev: false, discord: false });
  });
});

test("WebSocket の Origin：同じ場所か、許可したものだけ。ないとき（ブラウザ以外）は通す", () => {
  const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;
  assert.equal(originAllowed(req({ host: "localhost:5173", origin: "http://localhost:5173" })), true);
  assert.equal(originAllowed(req({ host: "localhost:5173", origin: "https://evil.example" })), false);
  assert.equal(originAllowed(req({ host: "a", origin: "https://ok.example" }), ["https://ok.example"]), true);
  assert.equal(originAllowed(req({ host: "localhost:8787" })), true);
  assert.equal(originAllowed(req({ host: "x", origin: "not a url" })), false);
});

describe("HTTP（Discord でログイン）", () => {
  let server: Server;
  let base: string;
  let discordIdSeq = 0;
  // Discord の代わり：code="good" なら本人の情報を返す
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/oauth2/token")) {
      const code = new URLSearchParams(String(init?.body)).get("code");
      return code === "good"
        ? new Response(JSON.stringify({ access_token: "at" }), { status: 200 })
        : new Response("{}", { status: 400 });
    }
    return new Response(JSON.stringify({ id: String(1000 + discordIdSeq), username: "taro", global_name: "たろう" }));
  }) as typeof fetch;

  before(async () => {
    const auth = new AuthService(new MemoryStore());
    const discord = new DiscordOAuth(
      { clientId: "cid", clientSecret: "secret", redirectUri: "http://localhost:5173/auth/discord/callback" },
      fakeFetch,
    );
    server = createServer(
      createHttpHandler({ auth, devLogin: false, discord, secureCookie: false, newState: () => "state-1" }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const get = (path: string, cookie?: string) =>
    fetch(`${base}${path}`, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const setCookies = (res: Response) => res.headers.getSetCookie();

  test("使えるログインの方法に Discord が出る", async () => {
    assert.deepEqual(await (await fetch(`${base}/api/auth-options`)).json(), { dev: false, discord: true });
  });

  test("/auth/discord は Discord の確認画面へ送り、使い捨ての印をクッキーに入れる", async () => {
    const res = await get("/auth/discord");
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get("location") ?? "");
    assert.equal(location.host, "discord.com");
    assert.equal(location.searchParams.get("state"), "state-1");
    const [stateCookie] = setCookies(res);
    assert.match(stateCookie ?? "", /^oauth_state=state-1; Path=\/auth\/discord; HttpOnly; SameSite=Lax; Max-Age=600/);
  });

  test("戻ってきたら印を確かめてログインし、/ へ戻す。印は消す", async () => {
    discordIdSeq = 1;
    const res = await get("/auth/discord/callback?code=good&state=state-1", "oauth_state=state-1");
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/");
    const cookies = setCookies(res);
    assert.ok(cookies.some((c) => /^oauth_state=; .*Max-Age=0/.test(c)), "印を消す");
    const session = cookies.find((c) => c.startsWith("sid="))?.split(";")[0] ?? "";
    assert.ok(session.length > 4);

    const me = await fetch(`${base}/api/me`, { headers: { cookie: session } });
    assert.deepEqual(await me.json(), { account: { displayName: "たろう" }, playing: false, life: null, standing: null, admin: false });

    // 同じ Discord アカウントでもう一度ログインすると、同じアカウント
    const again = await get("/auth/discord/callback?code=good&state=state-1", "oauth_state=state-1");
    assert.ok(setCookies(again).some((c) => c.startsWith("sid=")));
  });

  test("印が合わない・ない、code がない、断られた、code が無効 → ログインしない", async () => {
    const cases: [string, string | undefined, string][] = [
      ["/auth/discord/callback?code=good&state=state-1", "oauth_state=other", "/?login=failed"],
      ["/auth/discord/callback?code=good&state=state-1", undefined, "/?login=failed"],
      ["/auth/discord/callback?state=state-1", "oauth_state=state-1", "/?login=failed"],
      ["/auth/discord/callback?error=access_denied&state=state-1", "oauth_state=state-1", "/?login=cancelled"],
      ["/auth/discord/callback?code=bad&state=state-1", "oauth_state=state-1", "/?login=failed"],
    ];
    const original = console.error;
    console.error = () => {}; // code が無効なときのログを黙らせる
    try {
      for (const [path, cookie, location] of cases) {
        const res = await get(path, cookie);
        assert.equal(res.status, 302, path);
        assert.equal(res.headers.get("location"), location, path);
        assert.ok(!setCookies(res).some((c) => c.startsWith("sid=")), `${path} でログインしてしまった`);
      }
    } finally {
      console.error = original;
    }
  });
});

test("Discord の設定がなければ、Discord の入口は 404", async () => {
  const { server, base } = await serve(true);
  try {
    assert.equal((await fetch(`${base}/auth/discord`, { redirect: "manual" })).status, 404);
    assert.equal((await fetch(`${base}/auth/discord/callback?code=x&state=y`, { redirect: "manual" })).status, 404);
  } finally {
    server.close();
  }
});

test("人生のお金：/api/me で今の人生が分かり（初めてなら作る）、/api/lives で新しい人生を始める", async () => {
  const store = new MemoryStore();
  const auth = new AuthService(store);
  const lives = new LifeService(store, DEFAULT_CONFIG, { startCash: 300, starterItems: ["mirror"], tutorial: false });
  const profiles = new ProfileService(store);
  const bgm = new BgmLibrary(store);
  await bgm.put("lobby", "テスト曲", new Uint8Array([1, 2, 3, 250]), new Date());
  const server = createServer(createHttpHandler({ auth, devLogin: true, secureCookie: false, lives, profiles, bgm }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const cookie = cookieOf(await postJson(`${base}/auth/dev`, { name: "たろう" }));
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as {
      life: { status: string; cash: number; nextFee: number };
    };
    assert.deepEqual([me.life.status, me.life.cash, me.life.nextFee], ["alive", 300, 100]);

    const started = await postJson(`${base}/api/lives`, {}, cookie);
    assert.equal(started.status, 200);
    assert.equal(((await started.json()) as { life: { cash: number } }).life.cash, 300);
    assert.equal((await postJson(`${base}/api/lives`, {})).status, 401);

    // 通販：買えたら新しい人生の状態が返る。買えなければ 409 と理由
    const bought = await postJson(`${base}/api/items`, { item: "ledger" }, cookie);
    assert.equal(bought.status, 200);
    const body = (await bought.json()) as { life: { cash: number; items: string[] } };
    assert.deepEqual([body.life.cash, body.life.items], [290, ["mirror", "ledger"]]);
    const twice = await postJson(`${base}/api/items`, { item: "ledger" }, cookie);
    assert.equal(twice.status, 409);
    assert.equal((await postJson(`${base}/api/items`, { item: "ledger" })).status, 401);

    // 鉱石：買って、売る
    const ore = await postJson(`${base}/api/ores/buy`, { kind: "copper" }, cookie);
    assert.equal(ore.status, 200);
    const oreLife = ((await ore.json()) as { life: { cash: number; ores: { id: string }[] } }).life;
    assert.deepEqual([oreLife.cash, oreLife.ores.length], [264, 1]);
    const sold = await postJson(`${base}/api/ores/sell`, { oreId: oreLife.ores[0]?.id }, cookie);
    assert.equal(((await sold.json()) as { life: { cash: number } }).life.cash, 287);

    // プロフィールと牌譜（本人だけ）
    const profile = await fetch(`${base}/api/profile`, { headers: { cookie } });
    assert.equal(((await profile.json()) as { profile: { netWorth: number } }).profile.netWorth, 287);
    const records = await fetch(`${base}/api/records`, { headers: { cookie } });
    assert.deepEqual(((await records.json()) as { records: unknown[] }).records, []);
    assert.equal((await fetch(`${base}/api/records/nope`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${base}/api/profile`)).status, 401);

    // BGM：ログインした人にだけ、鍵で XOR した形で渡す。鍵で戻すと元のデータになる
    assert.equal((await fetch(`${base}/api/bgm/lobby`)).status, 401);
    const track = await fetch(`${base}/api/bgm/lobby`, { headers: { cookie } });
    assert.equal(track.status, 200);
    const key = new Uint8Array(Buffer.from(track.headers.get("x-bgm-key") ?? "", "base64"));
    const restored = xor(new Uint8Array(await track.arrayBuffer()), key);
    assert.deepEqual([...restored], [1, 2, 3, 250]);
    assert.equal((await fetch(`${base}/api/bgm/match`, { headers: { cookie } })).status, 404, "曲が入っていない場面");
  } finally {
    server.close();
  }
});

describe("HTTP（本番：Bot のログインと、ビルドした画面）", () => {
  let server: Server;
  let base: string;
  const dir = mkdtempSync(join(tmpdir(), "gishin-static-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>疑心暗金</title>");
  writeFileSync(join(dir, "assets", "app-123.js"), "console.log(1)");
  writeFileSync(join(tmpdir(), "secret.txt"), "見えてはいけない");

  before(async () => {
    const auth = new AuthService(new MemoryStore());
    server = createServer(
      createHttpHandler({ auth, devLogin: false, secureCookie: true, botSecret: "s3cret", staticDir: dir }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const botLogin = (secret: string | null, name = "Bot1") =>
    fetch(`${base}/auth/bot`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { "x-bot-secret": secret } : {}) },
      body: JSON.stringify({ name }),
    });

  test("合言葉が合えば Bot はログインできる（クッキーは Secure）。合わなければ 404", async () => {
    const ok = await botLogin("s3cret");
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("set-cookie") ?? "", /Secure/);
    assert.equal((await botLogin("wrong")).status, 404);
    assert.equal((await botLogin(null)).status, 404);
    assert.equal((await postJson(`${base}/auth/dev`, { name: "x" })).status, 404, "仮ログインは使えないまま");
  });

  test("画面を配る：index.html、assets は長く覚えさせる、知らない道は index.html", async () => {
    const top = await fetch(`${base}/`);
    assert.equal(top.status, 200);
    assert.match(top.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(top.headers.get("cache-control"), "no-cache");
    assert.match(await top.text(), /疑心暗金/);

    const js = await fetch(`${base}/assets/app-123.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);
    assert.match(js.headers.get("cache-control") ?? "", /immutable/);

    assert.match(await (await fetch(`${base}/lobby`)).text(), /疑心暗金/);
    assert.equal((await fetch(`${base}/nope.png`)).status, 404);
  });

  test("画面のフォルダの外は読ませない。/api は画面に回さない", async () => {
    const res = await fetch(`${base}/..%2Fsecret.txt`);
    assert.notEqual(await res.text(), "見えてはいけない");
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/me`)).status, 401);
  });
});

test("運営の画面：ADMIN に入っている人だけが開け、それ以外には「見つかりません」。判断すると本人に知らせが届く", async () => {
  const store = new MemoryStore();
  const auth = new AuthService(store);
  const { StandingService } = await import("./life/standing.ts");
  const { AdminService } = await import("./life/admin.ts");
  const { Moderation } = await import("./life/moderation.ts");
  const standing = new StandingService(store);
  const server = createServer(
    createHttpHandler({
      auth,
      devLogin: true,
      secureCookie: false,
      standing,
      admin: new AdminService(store, standing),
      isAdmin: (a) => a.discordId === "dev:うんえい",
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const op = cookieOf(await postJson(`${base}/auth/dev`, { name: "うんえい" }));
    const user = cookieOf(await postJson(`${base}/auth/dev`, { name: "はなこ" }));
    await postJson(`${base}/auth/dev`, { name: "ゆう" });
    const ids = await store.tx(async (tx) => ({
      hanako: (await tx.findAccountByDiscordId("dev:はなこ"))!.id,
      yu: (await tx.findAccountByDiscordId("dev:ゆう"))!.id,
    }));
    await store.tx((tx) =>
      tx.createMatch({ id: "m1", kind: "real", status: "finished", startedAt: new Date(), endedAt: new Date(), draw: false, bonusTotalYen: 0, remainderYen: 0, record: { v: 1, games: [] } }),
    );
    await new Moderation(store).react("report", "m1", ids.yu, ids.hanako, 2, new Date());

    assert.equal((await fetch(`${base}/api/admin/cases`, { headers: { cookie: user } })).status, 404);
    assert.equal((await fetch(`${base}/api/admin/cases`)).status, 404);
    assert.equal(((await (await fetch(`${base}/api/me`, { headers: { cookie: op } })).json()) as { admin: boolean }).admin, true);

    const cases = (await (await fetch(`${base}/api/admin/cases`, { headers: { cookie: op } })).json()) as { cases: { accountId: string; reporters: number }[] };
    assert.deepEqual(cases.cases.map((c) => [c.accountId, c.reporters]), [[ids.hanako, 1]]);
    const detail = await fetch(`${base}/api/admin/case?match=m1&account=${ids.hanako}`, { headers: { cookie: op } });
    assert.equal(detail.status, 200);

    assert.equal((await postJson(`${base}/api/admin/decide`, { matchId: "m1", accountId: ids.hanako, decision: "ban" }, op)).status, 400);
    assert.equal((await postJson(`${base}/api/admin/decide`, { matchId: "m1", accountId: ids.hanako, decision: "warning", waitMinutes: -1 }, op)).status, 400);
    assert.equal((await postJson(`${base}/api/admin/decide`, { matchId: "m1", accountId: ids.hanako, decision: "warning" }, user)).status, 404);
    const ok = await postJson(`${base}/api/admin/decide`, { matchId: "m1", accountId: ids.hanako, decision: "warning", waitMinutes: 30, note: "暴言" }, op);
    assert.equal(ok.status, 200);
    assert.equal((await postJson(`${base}/api/admin/decide`, { matchId: "m1", accountId: ids.hanako, decision: "warning" }, op)).status, 409);

    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie: user } })).json()) as {
      standing: { blockedReason: string; notices: { kind: string; note: string }[] };
      admin: boolean;
    };
    assert.equal(me.admin, false);
    assert.equal(me.standing.blockedReason, "warning");
    assert.deepEqual(me.standing.notices.map((n) => [n.kind, n.note]), [["warning", "暴言"]]);
    assert.equal((await postJson(`${base}/api/standing/seen`, {}, user)).status, 200);
    const again = (await (await fetch(`${base}/api/me`, { headers: { cookie: user } })).json()) as { standing: { notices: unknown[] } };
    assert.deepEqual(again.standing.notices, []);
  } finally {
    server.close();
  }
});
