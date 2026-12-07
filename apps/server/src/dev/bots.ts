/**
 * 動作確認用：サーバーにBotをつなぐ。ブラウザ1つ＋Bot3体で、ひとりでも試合を試せる。
 *
 *   pnpm bots                       Botを3体つなぐ（種類はランダム）
 *   pnpm bots --n=4                 4体（Botだけで1試合）
 *   pnpm bots --kinds=smart,grudger,allIn
 *   pnpm bots --url=ws://localhost:9000/ws --loop   試合が終わったら次の試合へ
 *   pnpm bots --name=Bot2-                         アカウント名の頭（同時に2つ動かすときは変える）
 *
 * Botは開発用の仮ログイン（サーバーを DEV_LOGIN=1 で起動。pnpm dev ならそうなっている）でログインしてからつなぐ。
 * 本番につなぐときは、サーバーと同じ BOT_LOGIN_SECRET を apps/server/.env に書いておく（Bot用のログインを使う）
 *   pnpm bots --url=wss://（サービス名）.onrender.com/ws
 */
import WebSocket from "ws";
import { BOT_KINDS, createBot, createRng, type BotKind, type BotView } from "@gishin-ankin/rules";
import type { ClientMessage, ServerMessage } from "../protocol.ts";

const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k ?? "", v ?? "true"] as const;
  }),
);
const url = args.get("url") ?? "ws://localhost:8787/ws";
const count = Number(args.get("n") ?? 3);
const loop = args.has("loop");
const prefix = args.get("name") ?? "Bot";
const httpBase = url.replace(/^ws/, "http").replace(/\/ws$/, "");
/** 本番につなぐときの、Bot のログインの合言葉（apps/server/.env の BOT_LOGIN_SECRET） */
const botSecret = process.env["BOT_LOGIN_SECRET"]?.trim() || null;
const rng = createRng(Number(args.get("seed") ?? Date.now()));
const kinds = (args.get("kinds") ?? "").split(",").filter(Boolean) as BotKind[];

for (let i = 0; i < count; i++) {
  const kind = kinds[i] ?? BOT_KINDS[Math.floor(rng() * BOT_KINDS.length)] ?? "allIn";
  connectBot(`${prefix}${i + 1}`, kind).catch((e: unknown) =>
    console.error(`${prefix}${i + 1}：${e instanceof Error ? e.message : String(e)}`),
  );
}

/** 仮ログイン（本番では Bot 用のログイン）をして、クッキー（sid=…）をもらう */
async function login(name: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${httpBase}${botSecret ? "/auth/bot" : "/auth/dev"}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(botSecret ? { "x-bot-secret": botSecret } : {}) },
      body: JSON.stringify({ name }),
    });
  } catch {
    throw new Error(`サーバーにつながりません（${httpBase}）`);
  }
  if (res.status === 404) {
    throw new Error(
      botSecret
        ? "Bot のログインが使えません。サーバーと同じ BOT_LOGIN_SECRET か確かめてください"
        : "仮ログインが使えません。サーバーを DEV_LOGIN=1 で起動してください（本番なら BOT_LOGIN_SECRET を .env に書く）",
    );
  }
  if (!res.ok) throw new Error(`ログインできません（${res.status}）`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  if (!cookie) throw new Error("ログインのクッキーがもらえません");
  return cookie;
}

async function connectBot(name: string, kind: BotKind) {
  const bot = createBot(kind, rng);
  const cookie = await login(name);
  const ws = new WebSocket(url, { headers: { cookie } });
  const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
  let decidedGame = -1;

  ws.on("open", () => send({ type: "join" }));
  ws.on("error", (e) => console.error(`${name}：接続できません（${e.message}）`));
  ws.on("message", (data) => {
    const msg = JSON.parse(String(data)) as ServerMessage;
    if (msg.type === "error") {
      console.log(`${name}：${msg.message}`);
      // 人生が終わっていたら、新しい人生を始めてから探し直す
      if (/人生が終わっています/.test(msg.message)) {
        fetch(`${httpBase}/api/lives`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: "{}",
        })
          .then(() => send({ type: "join" }))
          .catch((e: unknown) => console.error(`${name}：新しい人生を始められません（${String(e)}）`));
      }
      return;
    }
    if (msg.type === "settlement") {
      const s = msg.settlement;
      console.log(
        `${name}：人生所持金 ${s.cash}万・借金 ${s.debt}万・次の参加費 ${s.nextFee}万${s.lifeEnded ? "（人生終了）" : ""}`,
      );
      return;
    }
    if (msg.type !== "view") return;
    const v = msg.view;
    if (v.phase === "waiting") return;

    if (v.phase === "finished" && v.finished) {
      if (decidedGame !== -2) {
        console.log(`${name}（${bot.label}）：${v.finished.draw ? "Draw" : "終了"} 持ち帰り${v.finished.money}万 ${v.finished.rank}位`);
        decidedGame = -2;
        if (loop) setTimeout(() => send({ type: "next" }), 3000);
      }
      return;
    }
    if (v.game === decidedGame || v.you.forfeited) return;
    decidedGame = v.game;

    const view: BotView = {
      game: v.game,
      gamesPerMatch: v.gamesPerMatch,
      drawStreak: v.drawStreak,
      money: v.you.money,
      streak: v.streak,
      isTop: v.isTop,
      streakBroken: v.last !== null && v.last.streakAfter === 0,
      myLastAllIn: v.last !== null && v.last.moneyBefore >= 1 && v.last.contribution === v.last.moneyBefore,
      // 画面に出る数字から分かる範囲で：連続が続いた＝全員協力、罰を払った＝誰も出さなかった
      lastKind: v.last === null ? null : v.last.streakAfter > 0 ? "allIn" : v.last.penaltyYen > 0 ? "none" : "normal",
      hanged: v.seats.find((s) => s.seat === v.you.seat)?.hanged ?? false,
      othersHanged: v.seats.filter((s) => s.seat !== v.you.seat && s.hanged).length,
    };
    const amount = bot.decide(view) ?? 0;
    // 人間らしく、少し考えてから出す
    setTimeout(() => {
      send({ type: "input", amount });
      send({ type: "confirm", confirmed: true });
    }, 500 + rng() * 2000);
  });
}
