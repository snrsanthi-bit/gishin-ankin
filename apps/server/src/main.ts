/**
 * サーバー本体：HTTP（ログインなど）と WebSocket（/ws、試合）で受け付ける。
 *
 *   pnpm dev:server                      ポート8787で起動（ファイルを変えると自動で再起動。開発用の仮ログインが使える）
 *   PORT=9000 THINK_SEC=20 pnpm dev:server   ポートと出資受付時間を変える（動作確認用）
 *   REVEAL_SEC=3 pnpm dev:server             締め切りから結果表示までの間（秒）
 *
 * 設定（環境変数。apps/server/.env に書いておける。.env.example を参照）
 *   DATABASE_URL     PostgreSQL の接続先。なければメモリに持つ（再起動で消える）
 *   DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET / DISCORD_REDIRECT_URI   Discord でログイン（3つそろえば使える）
 *   DISCORD_RELAY_URL / DISCORD_RELAY_SECRET   Discord への問い合わせを中継（relay/）経由にする（両方入れたときだけ）
 *   DEV_LOGIN=1      開発用の仮ログインを使えるようにする（公開する環境では付けない）
 *   COOKIE_SECURE=1  https で配信するとき
 *   ALLOWED_ORIGINS  WebSocket をつないでよい、別の場所の画面（カンマ区切り）
 *   BOT_LOGIN_SECRET Bot がログインするための合言葉（本番で1人でもデバッグできるように）
 *   STATIC_DIR       ビルドした画面のフォルダ。なければ apps/web/dist があれば使う（本番）
 *   RESIDENTS        Bot住人の数（既定40。0 なら住人なし）
 *   RESIDENT_FILL_SEC 待ち始めてから空いた席に住人を座らせるまで（秒。既定10）
 *   RESIDENT_BG_SEC  住人だけの裏の試合の間隔（秒。既定60）。ログインしている人がいる間だけ回す
 *   ADMIN_DISCORD_IDS 運営の画面（/admin）を開ける人の Discord のユーザーID（カンマ区切り）。開発用の仮ログインなら dev:名前
 */
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { AuthService } from "./auth/auth.ts";
import { DiscordOAuth, discordConfigFromEnv } from "./auth/discord.ts";
import { Hub, type Conn } from "./hub.ts";
import { Archive } from "./life/archive.ts";
import { LifeService } from "./life/service.ts";
import { ProfileService } from "./life/profile.ts";
import { BgmLibrary } from "./bgm.ts";
import { Moderation } from "./life/moderation.ts";
import { StandingService } from "./life/standing.ts";
import { AdminService } from "./life/admin.ts";
import { createHttpHandler, originAllowed, sessionToken } from "./http.ts";
import { DEFAULT_ROOM_CONFIG } from "./room.ts";
import { MemoryStore } from "./store/memory.ts";
import { DEFAULT_RESIDENT_COUNT, ResidentService } from "./residents.ts";
import type { Store } from "./store/types.ts";

const env = process.env;
const port = Number(env["PORT"] ?? 8787);
const thinkSec = Number(env["THINK_SEC"] ?? DEFAULT_ROOM_CONFIG.thinkMs / 1000);
const revealSec = Number(env["REVEAL_SEC"] ?? DEFAULT_ROOM_CONFIG.revealDelayMs / 1000);
const devLogin = env["DEV_LOGIN"] === "1";
const secureCookie = env["COOKIE_SECURE"] === "1";
const allowedOrigins = (env["ALLOWED_ORIGINS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const botSecret = env["BOT_LOGIN_SECRET"]?.trim() || null;
const defaultStatic = fileURLToPath(new URL("../../web/dist", import.meta.url));
const staticDir = env["STATIC_DIR"] ?? (existsSync(defaultStatic) ? defaultStatic : null);
const adminIds = new Set((env["ADMIN_DISCORD_IDS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean));

async function openStore(): Promise<{ store: Store; label: string }> {
  const url = env["DATABASE_URL"];
  if (!url) return { store: new MemoryStore(), label: "メモリ（再起動で消えます）" };
  const { PostgresStore } = await import("./store/postgres.ts");
  // 表の作成・変更を先に流す（流したものは記録されるので、何度起動しても二重には流れない）
  const { migrate } = await import("./store/migrate.ts");
  await migrate(url, (line) => console.log(line));
  return { store: new PostgresStore(url), label: "PostgreSQL" };
}

const { store, label } = await openStore();
const auth = new AuthService(store);
const discordConfig = discordConfigFromEnv(env);
const discord = discordConfig ? new DiscordOAuth(discordConfig) : null;

const standing = new StandingService(store);
// 本番の棄権は、試合後の処理と同じトランザクションで数える
const lives = new LifeService(store, DEFAULT_ROOM_CONFIG.rules, {
  onForfeit: async (tx, accountId, matchId, now) => {
    await standing.applyForfeit(tx, accountId, matchId, now);
  },
});
const profiles = new ProfileService(store);
const bgm = new BgmLibrary(store);
const archive = new Archive(store);
const moderation = new Moderation(store);
const admin = new AdminService(store, standing);

// 前回止まったときに終わっていなかった試合を無効にし、入場前の状態に戻す
const voided = await lives.voidUnfinished(new Date());
if (voided > 0) console.log(`終わっていなかった試合を ${voided} 件、無効にしました（参加費は払い戻し）`);

// Bot住人：アカウントと人生を持ち、本番の空いた席に座る。人がいる間は裏で住人だけの試合もする
const residentCount = Number(env["RESIDENTS"] ?? DEFAULT_RESIDENT_COUNT);
const residents = residentCount > 0 ? new ResidentService(store, lives, DEFAULT_ROOM_CONFIG.rules, { count: residentCount }) : null;
const roomConfig = { ...DEFAULT_ROOM_CONFIG, thinkMs: thinkSec * 1000, revealDelayMs: revealSec * 1000 };

const hub = new Hub({
  roomConfig,
  ...(residents ? { residents, residentFillMs: Number(env["RESIDENT_FILL_SEC"] ?? 10) * 1000 } : {}),
  life: {
    // 処分・棄権の待ち時間中は試合を探せない（続いている試合に戻るのは止めない）
    checkEntry: async (accountId) => (await standing.blockedMessage(accountId, new Date())) ?? lives.checkEntry(accountId),
    checkTutorial: (accountId) => lives.checkTutorial(accountId),
    startMatch: (matchId, kind, players, now) => lives.startMatch(matchId, kind, players, now),
    finishMatch: (matchId, summary, now) => lives.finishMatch(matchId, summary, now),
    startPractice: (matchId, seats, now) => lives.startPractice(matchId, seats, now),
    finishPractice: (matchId, summary, now) => lives.finishPractice(matchId, summary, now),
    saveChat: (chat) => archive.saveChat(chat),
    react: (kind, matchId, from, to, seat, now) => moderation.react(kind, matchId, from, to, seat, now),
  },
});



const server = createServer(
  createHttpHandler({
    auth,
    devLogin,
    botSecret,
    staticDir,
    discord,
    secureCookie,
    lives,
    profiles,
    bgm,
    isPlaying: (accountId) => hub.isPlaying(accountId),
    standing,
    admin,
    isAdmin: (account) => adminIds.has(account.discordId),
  }),
);

// 1メッセージは小さいJSONだけなので、大きすぎるものは受け付けない
const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 });

// つなぐ前に、ログインしているかを確かめる。誰の接続かはここで決まる
server.on("upgrade", (req, socket, head) => {
  const reject = (status: string) => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  };
  if ((req.url ?? "").split("?")[0] !== "/ws") return reject("404 Not Found");
  if (!originAllowed(req, allowedOrigins)) return reject("403 Forbidden");

  auth.resolve(sessionToken(req), new Date()).then(
    (account) => {
      if (!account) return reject("401 Unauthorized");
      wss.handleUpgrade(req, socket, head, (ws) => {
        const conn: Conn = {
          send: (text) => {
            if (ws.readyState === ws.OPEN) ws.send(text);
          },
        };
        hub.attach(conn, account.id);
        ws.on("message", (data) => {
          hub.handle(conn, String(data), Date.now()).catch((error: unknown) => console.error(error));
        });
        ws.on("close", () => hub.disconnect(conn));
        ws.on("error", () => hub.disconnect(conn));
      });
    },
    (error: unknown) => {
      console.error(error);
      reject("500 Internal Server Error");
    },
  );
});

// 締め切りと結果表示の時刻を細かく拾うため、短い間隔で回す
setInterval(() => hub.tick(Date.now()), 100);

// 住人だけの裏の試合：ログインしている人がいる間だけ（久しぶりに来たら世界がずっと先に進んでいた、を避ける）
if (residents) {
  const bgMs = Number(env["RESIDENT_BG_SEC"] ?? 60) * 1000;
  setInterval(() => {
    if (hub.onlineCount === 0) return;
    residents.runBackground(roomConfig, new Date()).catch((error: unknown) => console.error(error));
  }, bgMs).unref();
}

// 保存期間を過ぎたチャットと、期限切れのセッションを1時間ごとに消す
const cleanup = () => {
  archive.cleanup(new Date()).catch((error: unknown) => console.error(error));
};
cleanup();
setInterval(cleanup, 60 * 60 * 1000).unref();

server.listen(port, () => {
  console.log(`サーバー起動：http://localhost:${port}（出資受付 ${thinkSec}秒、結果表示まで ${revealSec}秒）`);
  const logins = [discord ? (discord.viaRelay ? "Discord（中継）" : "Discord") : null, devLogin ? "開発用の仮ログイン" : null, botSecret ? "Bot" : null]
    .filter(Boolean)
    .join("・");
  console.log(`保存先：${label}／ログイン：${logins || "なし（設定を確かめてください）"}`);
  console.log(adminIds.size > 0 ? `運営の画面（/admin）：${adminIds.size}人` : "運営の画面（/admin）：ADMIN_DISCORD_IDS が空なので、誰も開けません");
  // 住人の準備（足りない住人を作る・頭を引き直す）は、受け付けを始めてから裏で進める。
  // DBとの往復が多く、待ってから開くとホスティングがポートを見つけられないため。準備が終わるまでは、住人を選ぶ処理（空いた席を埋める・裏の試合）が準備の終わりを待つ
  if (residents) {
    const t0 = Date.now();
    residents.ensure(new Date()).then(
      () => console.log(`Bot住人：${residentCount}人の準備ができました（${((Date.now() - t0) / 1000).toFixed(1)}秒。裏の試合は、ログインしている人がいる間だけ）`),
      (error: unknown) => console.error("Bot住人の準備に失敗しました", error),
    );
  }
  if (staticDir) console.log(`画面：${staticDir}`);
});
