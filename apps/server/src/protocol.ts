/**
 * ブラウザとサーバーの間でやり取りするメッセージ（JSON）。
 * 画面側もこの型を使う。
 */
import type { RoomView } from "./room.ts";
import type { ChatMessage } from "./chat.ts";
import type { SettlementView } from "./life/service.ts";

export type { RoomView, SeatView, LastGameView, FinishedView } from "./room.ts";
export type { ChatMessage } from "./chat.ts";
export type { LifeView, SettlementView } from "./life/service.ts";

/** 受け付ける生の文字数の上限（整形・文字数チェックの前に、極端に長いものを弾く） */
export const MAX_RAW_CHAT_LENGTH = 2000;

/** ブラウザ → サーバー */
export type ClientMessage =
  /** 入室。誰かはログイン状態でサーバーが決める。続いている試合があれば同じ席に戻る */
  | { type: "join" }
  | { type: "input"; amount: number }
  | { type: "confirm"; confirmed: boolean }
  | { type: "checkMoney"; seat: number }
  | { type: "chat"; text: string }
  /** 試合が終わった部屋を出て、次の試合を探す */
  | { type: "next" };

/** サーバー → ブラウザ */
export type ServerMessage =
  /** 入室できた */
  | { type: "welcome" }
  /** 画面に出す情報。now はサーバーの時刻（締め切りまでの残り時間の計算用） */
  | { type: "view"; view: RoomView; now: number }
  | { type: "moneyCheck"; seat: number; money: number }
  /** 新しいチャット（部屋の全員に届く） */
  | { type: "chat"; message: ChatMessage }
  /** 入室・入り直しのときに、それまでのチャットをまとめて送る */
  | { type: "chatHistory"; messages: ChatMessage[] }
  /** 試合後の処理の結果（本人にだけ）。試合が終わって少しあとに届く */
  | { type: "settlement"; settlement: SettlementView }
  /** 部屋から外された（試合を始められなかったなど）。タイトルに戻る */
  | { type: "left" }
  | { type: "error"; message: string };

/** 受け取った文字列を ClientMessage として読む。形がおかしければ null */
export function parseClientMessage(raw: string): ClientMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  switch (m["type"]) {
    case "join":
      return { type: "join" };
    case "input":
      return typeof m["amount"] === "number" ? { type: "input", amount: m["amount"] } : null;
    case "confirm":
      return typeof m["confirmed"] === "boolean" ? { type: "confirm", confirmed: m["confirmed"] } : null;
    case "checkMoney":
      return typeof m["seat"] === "number" ? { type: "checkMoney", seat: m["seat"] } : null;
    case "chat": {
      const text = m["text"];
      return typeof text === "string" && text.length <= MAX_RAW_CHAT_LENGTH ? { type: "chat", text } : null;
    }
    case "next":
      return { type: "next" };
    default:
      return null;
  }
}
