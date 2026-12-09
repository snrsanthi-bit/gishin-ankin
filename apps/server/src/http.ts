/**
 * HTTP の入口（設計：claude/設計_epic-life.md 6章）
 *   GET  /health             動いているか
 *   GET  /api/auth-options   使えるログインの方法
 *   GET  /auth/discord       Discord でログイン（Discord の確認画面へ送る）
 *   GET  /auth/discord/callback  Discord から戻ってくるところ。ログインして / へ
 *   POST /auth/dev           開発用の仮ログイン（DEV_LOGIN=1 のときだけ）
 *   POST /auth/bot           Bot のログイン（BOT_LOGIN_SECRET を知っているときだけ。本番で1人でもデバッグできるように）
 *   それ以外の GET           ビルドした画面（staticDir があるとき）
 *   POST /auth/logout        ログアウト
 *   GET  /api/me             自分のアカウント、試合の途中か、今の人生のお金（初めてなら最初の人生を作る）
 *   POST /api/lives          新しい人生を始める（生存中の人生があれば、それを返す）
 *   POST /api/items          通販で持ち物を買う { item }
 *   GET  /api/bgm/:scene     BGM（lobby／match。ログインした人だけ。鍵で XOR した形で、鍵は x-bgm-key）
 *   GET  /api/profile        プロフィール（鏡）
 *   GET  /api/trajectory     人生の軌跡（人生が終わったときだけ。新しい人生を始めたら見られない）
 *   GET  /api/records        牌譜の一覧（手帳）。今の人生で終えた試合
 *   GET  /api/records/:id    牌譜（1試合）
 *   POST /api/ores/buy       鉱石を買う { kind }
 *   POST /api/ores/sell      鉱石を売る { oreId } か { kind }（種類だけなら、損の少ないものから自動で選ぶ）
 *   POST /api/standing/seen  処分・棄権の知らせを見た
 *   運営だけ（それ以外の人には「見つかりません」）
 *   GET  /api/admin/cases    通報の事案の一覧
 *   GET  /api/admin/case?match=&account=   事案の中身
 *   POST /api/admin/decide   判断する { matchId, accountId, decision: none|warning|serious, waitMinutes?, note? }
 *
 * POST は Content-Type: application/json のときだけ受け付ける（別のサイトのフォームから送らせないため）
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AuthService, cleanDevName } from "./auth/auth.ts";
import {
  OAUTH_STATE_COOKIE,
  SESSION_COOKIE,
  clearSessionCookie,
  parseCookies,
  serializeOAuthStateCookie,
  serializeSessionCookie,
} from "./auth/cookie.ts";
import type { DiscordOAuth } from "./auth/discord.ts";
import type { LifeService } from "./life/service.ts";
import type { ProfileService } from "./life/profile.ts";
import type { StandingService } from "./life/standing.ts";
import type { AdminService } from "./life/admin.ts";
import { isBgmScene, type BgmLibrary } from "./bgm.ts";
import { serveStatic } from "./static.ts";
import type { Account } from "./store/types.ts";

export type HttpOptions = {
  auth: AuthService;
  /** 開発用の仮ログインを使えるようにするか（公開する環境では false） */
  devLogin: boolean;
  /** Bot のログインの合言葉。なければ Bot のログインは使えない */
  botSecret?: string | null;
  /** ビルドした画面のフォルダ（本番）。なければ画面は配らない（開発中は Vite が配る） */
  staticDir?: string | null;
  /** Discord でログイン。設定がなければ null */
  discord?: DiscordOAuth | null;
  newState?: () => string;
  /** https で配信するときは true（クッキーに Secure を付ける） */
  secureCookie: boolean;
  /** 試合の途中か（リロードしたあと、画面が自動で試合に戻るために使う） */
  isPlaying?: (accountId: string) => boolean;
  /** 人生のお金。なければ /api/me に人生を含めない */
  lives?: LifeService;
  profiles?: ProfileService;
  bgm?: BgmLibrary;
  /** 処分・棄権（待ち時間と知らせ） */
  standing?: StandingService;
  /** 運営の画面 */
  admin?: AdminService;
  /** 運営か（運営の画面を開けるか） */
  isAdmin?: (account: Account) => boolean;
  now?: () => Date;
};

const MAX_BODY_BYTES = 2048;
const DECISIONS = ["none", "warning", "serious"] as const;

export type HttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export function createHttpHandler(options: HttpOptions): HttpHandler {
  const now = options.now ?? (() => new Date());
  const newState = options.newState ?? (() => randomBytes(24).toString("base64url"));
  const { auth } = options;
  const discord = options.discord ?? null;

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    try {
      if (method === "GET" && path === "/health") return text(res, 200, "ok");

      if (method === "GET" && path === "/api/auth-options") {
        return json(res, 200, { dev: options.devLogin, discord: discord !== null });
      }

      if (method === "GET" && path === "/api/me") {
        const account = await auth.resolve(sessionToken(req), now());
        if (!account) return json(res, 401, { error: "ログインしていません" });
        const life = options.lives ? await options.lives.currentView(account.id, now()) : null;
        const standing = options.standing ? await options.standing.view(account.id, now()) : null;
        return json(res, 200, {
          account: publicAccount(account),
          playing: options.isPlaying?.(account.id) ?? false,
          life,
          standing,
          admin: options.isAdmin?.(account) ?? false,
        });
      }

      if (method === "POST" && path === "/api/standing/seen") {
        const body = await readJson(req);
        if (!body.ok) return json(res, body.status, { error: body.error });
        const account = await auth.resolve(sessionToken(req), now());
        if (!account) return json(res, 401, { error: "ログインしていません" });
        await options.standing?.markSeen(account.id, now());
        return json(res, 200, { ok: true });
      }

      if (path.startsWith("/api/admin/")) {
        const body = method === "POST" ? await readJson(req) : null;
        if (body && !body.ok) return json(res, body.status, { error: body.error });
        const account = await auth.resolve(sessionToken(req), now());
        const admin = options.admin;
        // 運営でなければ、画面があることも知らせない
        if (!account || !admin || !options.isAdmin?.(account)) return json(res, 404, { error: "見つかりません" });
        if (method === "GET" && path === "/api/admin/cases") return json(res, 200, { cases: await admin.cases() });
        if (method === "GET" && path === "/api/admin/case") {
          const detail = await admin.caseDetail(url.searchParams.get("match") ?? "", url.searchParams.get("account") ?? "", now());
          return detail ? json(res, 200, { case: detail }) : json(res, 404, { error: "見つかりません" });
        }
        if (method === "POST" && path === "/api/admin/decide" && body?.ok) {
          const v = (typeof body.value === "object" && body.value !== null ? body.value : {}) as Record<string, unknown>;
          const decision = DECISIONS.find((d) => d === v["decision"]);
          const wait = v["waitMinutes"];
          if (typeof v["matchId"] !== "string" || typeof v["accountId"] !== "string" || !decision) {
            return json(res, 400, { error: "判断の中身が足りません" });
          }
          if (wait !== undefined && wait !== null && (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0)) {
            return json(res, 400, { error: "待ち時間は0以上の分で入れてください" });
          }
          const error = await admin.decide(
            {
              matchId: v["matchId"],
              accountId: v["accountId"],
              decision,
              waitMinutes: typeof wait === "number" ? wait : null,
              note: typeof v["note"] === "string" ? v["note"] : null,
              by: account.displayName,
            },
            now(),
          );
          return error ? json(res, 409, { error }) : json(res, 200, { ok: true });
        }
        return json(res, 404, { error: "見つかりません" });
      }

      if (
        method === "GET" &&
        (path === "/api/profile" || path === "/api/trajectory" || path === "/api/records" || path.startsWith("/api/records/"))
      ) {
        const account = await auth.resolve(sessionToken(req), now());
        if (!account) return json(res, 401, { error: "ログインしていません" });
        const p = options.profiles;
        if (!p) return json(res, 404, { error: "見つかりません" });
        if (path === "/api/profile") {
          const profile = await p.profile(account.id);
          return profile ? json(res, 200, { profile }) : json(res, 404, { error: "人生が終わっています" });
        }
        if (path === "/api/trajectory") {
          const trajectory = await p.trajectory(account.id);
          return trajectory ? json(res, 200, { trajectory }) : json(res, 404, { error: "人生はまだ続いています" });
        }
        if (path === "/api/records") {
          const records = await p.records(account.id);
          return records ? json(res, 200, { records }) : json(res, 404, { error: "人生が終わっています" });
        }
        const record = await p.record(account.id, decodeURIComponent(path.slice("/api/records/".length)));
        return record ? json(res, 200, { record }) : json(res, 404, { error: "見つかりません" });
      }

      // BGM：ログインした人にだけ、そのままでは再生できない形で渡す（bgm.ts）
      if (method === "GET" && path.startsWith("/api/bgm/")) {
        const account = await auth.resolve(sessionToken(req), now());
        if (!account) return json(res, 401, { error: "ログインしていません" });
        const scene = path.slice("/api/bgm/".length);
        const track = isBgmScene(scene) && options.bgm ? await options.bgm.scrambled(scene) : null;
        if (!track) return json(res, 404, { error: "曲がありません" });
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "cache-control": "private, no-store",
          "x-bgm-key": Buffer.from(track.key).toString("base64"),
        });
        res.end(Buffer.from(track.data));
        return;
      }

      if (method === "POST" && path === "/api/lives") {
        const body = await readJson(req);
        if (!body.ok) return json(res, body.status, { error: body.error });
        const account = await auth.resolve(sessionToken(req), now());
        if (!account) return json(res, 401, { error: "ログインしていません" });
        if (!options.lives) return json(res, 404, { error: "見つかりません" });
        return json(res, 200, { life: await options.lives.startNewLifeView(account.id, now()) });
      }

      if (method === "POST" && (path === "/api/ores/buy" || path === "/api/ores/sell")) {
        const body = await readJson(req);
        if (!body.ok) return json(res, body.status, { error: body.error });
        const account = await auth.resolve(sessionToken(req), now());
        if (!account) return json(res, 401, { error: "ログインしていません" });
        if (!options.lives) return json(res, 404, { error: "見つかりません" });
        if (options.isPlaying?.(account.id)) return json(res, 409, { error: "試合中は売り買いできません" });
        const v = (typeof body.value === "object" && body.value !== null ? body.value : {}) as { kind?: unknown; oreId?: unknown };
        const r =
          path === "/api/ores/buy"
            ? await options.lives.buyOre(account.id, v.kind, now())
            : await options.lives.sellOre(account.id, v.oreId, now(), v.kind);
        return r.ok ? json(res, 200, { life: r.life }) : json(res, 409, { error: r.error });
      }

      if (method === "POST" && path === "/api/items") {
        const body = await readJson(req);
        if (!body.ok) return json(res, body.status, { error: body.error });
        const account = await auth.resolve(sessionToken(req), now());
        if (!account) return json(res, 401, { error: "ログインしていません" });
        if (!options.lives) return json(res, 404, { error: "見つかりません" });
        if (options.isPlaying?.(account.id)) return json(res, 409, { error: "試合中は買えません" });
        const item = typeof body.value === "object" && body.value !== null ? (body.value as { item?: unknown }).item : undefined;
        const r = await options.lives.buyItem(account.id, item, now());
        return r.ok ? json(res, 200, { life: r.life }) : json(res, 409, { error: r.error });
      }

      if (method === "GET" && path === "/auth/discord") {
        if (!discord) return json(res, 404, { error: "見つかりません" });
        const state = newState();
        res.setHeader("set-cookie", serializeOAuthStateCookie(state, options.secureCookie));
        return redirect(res, discord.authorizeUrl(state));
      }

      if (method === "GET" && path === "/auth/discord/callback") {
        if (!discord) return json(res, 404, { error: "見つかりません" });
        const expected = parseCookies(req.headers.cookie).get(OAUTH_STATE_COOKIE);
        const state = url.searchParams.get("state");
        const code = url.searchParams.get("code");
        const cookies = [serializeOAuthStateCookie("", options.secureCookie)]; // 印は1回で使い捨て
        // 断られた（error=access_denied など）・印が合わない・code がない → ログインせずに戻す
        if (url.searchParams.has("error")) return redirect(res, "/?login=cancelled", cookies);
        if (!expected || !state || !sameText(expected, state) || !code) return redirect(res, "/?login=failed", cookies);
        let user;
        try {
          user = await discord.userFromCode(code);
        } catch (error) {
          console.error(error);
          return redirect(res, "/?login=failed", cookies);
        }
        const login = await auth.loginExternal(user.id, user.displayName, now());
        cookies.push(
          serializeSessionCookie(login.token, { maxAgeSec: auth.sessionTtlMs / 1000, secure: options.secureCookie }),
        );
        return redirect(res, "/", cookies);
      }

      if (method === "POST" && path === "/auth/bot") {
        const secret = options.botSecret;
        const given = req.headers["x-bot-secret"];
        if (!secret || typeof given !== "string" || !sameText(given, secret)) {
          return json(res, 404, { error: "見つかりません" });
        }
        const body = await readJson(req);
        if (!body.ok) return json(res, body.status, { error: body.error });
        const name = cleanDevName((body.value as { name?: unknown } | null)?.name);
        if (!name) return json(res, 400, { error: "名前は1〜20文字で入れてください" });
        const login = await auth.loginExternal(`bot:${name}`, name, now());
        res.setHeader(
          "set-cookie",
          serializeSessionCookie(login.token, { maxAgeSec: auth.sessionTtlMs / 1000, secure: options.secureCookie }),
        );
        return json(res, 200, { account: publicAccount(login.account) });
      }

      if (method === "POST" && path === "/auth/dev") {
        if (!options.devLogin) return json(res, 404, { error: "見つかりません" });
        const body = await readJson(req);
        if (!body.ok) return json(res, body.status, { error: body.error });
        const name = cleanDevName((body.value as { name?: unknown } | null)?.name);
        if (!name) return json(res, 400, { error: "名前は1〜20文字で入れてください" });
        const login = await auth.loginDev(name, now());
        res.setHeader(
          "set-cookie",
          serializeSessionCookie(login.token, { maxAgeSec: auth.sessionTtlMs / 1000, secure: options.secureCookie }),
        );
        return json(res, 200, { account: publicAccount(login.account) });
      }

      if (method === "POST" && path === "/auth/logout") {
        const body = await readJson(req);
        if (!body.ok) return json(res, body.status, { error: body.error });
        await auth.logout(sessionToken(req));
        res.setHeader("set-cookie", clearSessionCookie(options.secureCookie));
        return json(res, 200, { ok: true });
      }

      if (options.staticDir && !path.startsWith("/api/") && !path.startsWith("/auth/")) {
        if (await serveStatic(options.staticDir, req, res)) return;
      }

      return json(res, 404, { error: "見つかりません" });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) json(res, 500, { error: "サーバーで問題が起きました" });
    }
  };
}

/** リクエストのクッキーからセッションのトークンを取り出す */
export function sessionToken(req: IncomingMessage): string | undefined {
  return parseCookies(req.headers.cookie).get(SESSION_COOKIE);
}

/**
 * WebSocket をつなぐときの確認：別のサイトのページからつながせない（Origin がこのサーバーと同じか、許可したものだけ）。
 * Origin がない（ブラウザ以外。Bot など）ときは通す。本人確認はセッションで行う
 */
export function originAllowed(req: IncomingMessage, allowedOrigins: readonly string[] = []): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** 画面に返してよいアカウントの情報（id や Discord の id は出さない） */
function publicAccount(account: Account) {
  return { displayName: account.displayName };
}

type BodyResult = { ok: true; value: unknown } | { ok: false; status: number; error: string };

async function readJson(req: IncomingMessage): Promise<BodyResult> {
  const type = req.headers["content-type"] ?? "";
  if (!type.toLowerCase().startsWith("application/json")) {
    return { ok: false, status: 415, error: "Content-Type は application/json にしてください" };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, error: "大きすぎます" };
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim() === "") return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, error: "JSON の形が正しくありません" };
  }
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function redirect(res: ServerResponse, location: string, cookies: string[] = []): void {
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  res.writeHead(302, { location, "cache-control": "no-store" });
  res.end();
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}
