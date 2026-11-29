import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { AuthService } from "./auth/auth.ts";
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
    assert.deepEqual(await me.json(), { account: { displayName: "たろう" }, playing: false });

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
