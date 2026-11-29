import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStore } from "../store/memory.ts";
import { AuthService, cleanDevName, hashToken } from "./auth.ts";
import { parseCookies, serializeSessionCookie } from "./cookie.ts";

const T0 = new Date("2026-11-28T00:00:00Z");
const later = (ms: number) => new Date(T0.getTime() + ms);

test("仮ログインの名前：前後の空白を取り、1〜20文字、制御文字はだめ", () => {
  assert.equal(cleanDevName("  たろう "), "たろう");
  assert.equal(cleanDevName(""), null);
  assert.equal(cleanDevName("   "), null);
  assert.equal(cleanDevName("あ".repeat(20)), "あ".repeat(20));
  assert.equal(cleanDevName("あ".repeat(21)), null);
  assert.equal(cleanDevName("a\nb"), null);
  assert.equal(cleanDevName("a‮b"), null);
  assert.equal(cleanDevName(123), null);
});

test("ログインするとアカウントができ、トークンで本人が分かる。DBにはハッシュだけ残る", async () => {
  const store = new MemoryStore();
  const auth = new AuthService(store, { newId: () => "acc-1", newToken: () => "token-1" });
  const login = await auth.loginDev("たろう", T0);
  assert.equal(login.token, "token-1");
  assert.deepEqual(login.account, { id: "acc-1", discordId: "dev:たろう", displayName: "たろう", createdAt: T0 });

  const me = await auth.resolve("token-1", later(1000));
  assert.equal(me?.id, "acc-1");
  assert.equal(await auth.resolve("token-x", later(1000)), null);
  assert.equal(await auth.resolve(undefined, later(1000)), null);

  const session = await store.tx((tx) => tx.findSession(hashToken("token-1"), later(1000)));
  assert.equal(session?.tokenHash, hashToken("token-1"));
  assert.notEqual(session?.tokenHash, "token-1");
});

test("同じ名前で入り直すと、同じアカウントになる", async () => {
  let n = 0;
  const auth = new AuthService(new MemoryStore(), { newId: () => `acc-${++n}` });
  const a = await auth.loginDev("たろう", T0);
  const b = await auth.loginDev("たろう", T0);
  const c = await auth.loginDev("はなこ", T0);
  assert.equal(a.account.id, b.account.id);
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.account.id, c.account.id);
});

test("外部のアカウントの名前が変わっていたら、新しい名前にする", async () => {
  const auth = new AuthService(new MemoryStore());
  const a = await auth.loginExternal("123", "旧", T0);
  const b = await auth.loginExternal("123", "新", T0);
  assert.equal(b.account.id, a.account.id);
  assert.equal((await auth.resolve(a.token, T0))?.displayName, "新");
});

test("期限が切れたら使えず、ログアウトしたら使えない", async () => {
  const auth = new AuthService(new MemoryStore(), { sessionTtlMs: 1000 });
  const a = await auth.loginDev("たろう", T0);
  assert.ok(await auth.resolve(a.token, later(999)));
  assert.equal(await auth.resolve(a.token, later(1000)), null);
  assert.equal(await auth.deleteExpiredSessions(later(1000)), 1);

  const b = await auth.loginDev("たろう", T0);
  await auth.logout(b.token);
  assert.equal(await auth.resolve(b.token, T0), null);
});

test("クッキー：HttpOnly・SameSite=Lax で書き、読み戻せる", () => {
  const set = serializeSessionCookie("a b;c", { maxAgeSec: 60, secure: true });
  assert.match(set, /^sid=a%20b%3Bc; /);
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.match(set, /Max-Age=60/);
  assert.match(set, /Secure/);
  assert.doesNotMatch(serializeSessionCookie("x", { maxAgeSec: 60, secure: false }), /Secure/);
  assert.equal(parseCookies("other=1; sid=a%20b%3Bc").get("sid"), "a b;c");
  assert.equal(parseCookies("sid=%E0%A4%A").get("sid"), undefined);
  assert.equal(parseCookies(undefined).size, 0);
});
