/**
 * ブラウザとサーバーの間でやり取りするメッセージ（JSON）。
 * 画面側もこの型を使う。
 */
import type { RoomView } from "./room.ts";
import type { ChatMessage } from "./chat.ts";
import type { SettlementView } from "./life/types.ts";

export type { RoomView, SeatView, LastGameView, FinishedView, RoomKind, VoteView } from "./room.ts";
export type { ChatMessage } from "./chat.ts";
export type { LifeView, SettlementView, ProfileView, RecordSummaryView, RecordDetailView, TrajectoryView } from "./life/types.ts";
export type { ItemId } from "./life/items.ts";
export type { StandingView, StandingNotice, StandingDetail } from "./life/standing.ts";
export type { ReportCase, CaseDetail, ChatLine } from "./life/admin.ts";
export type { TutorialFocus } from "./tutorial.ts";

/** 受け付ける生の文字数の上限（整形・文字数チェックの前に、極端に長いものを弾く） */
export const MAX_RAW_CHAT_LENGTH = 2000;

/** ブラウザ → サーバー */
export type ClientMessage =
  /** 入室。誰かはログイン状態でサーバーが決める。続いている試合があれば同じ席に戻る */
  | { type: "join" }
  | { type: "input"; amount: number }
  | { type: "confirm"; confirmed: boolean }
  | { type: "checkMoney"; seat: number }
  /** 前のゲームの出資額の確認を買う（所持金確認とどちらか一方。買うたびに値段が上がる） */
  | { type: "checkLast"; seat: number }
  | { type: "chat"; text: string }
  /** 試合が終わった部屋を出て、次の試合を探す */
  | { type: "next" }
  /** 練習試合で遊ぶ（本番の待ち行列には並んだまま） */
  | { type: "practice" }
  /** チュートリアルを始める（新しい人生の最初に1回） */
  | { type: "tutorial" }
  /** 賞賛・通報（試合中か結果発表中。1試合につき相手1人へ1回まで） */
  | { type: "praise"; seat: number }
  | { type: "report"; seat: number }
  /** 本番の待ち行列から出る（練習していれば、練習だけ続く） */
  | { type: "leaveQueue" }
  /** 練習試合を棄権する（本番では使えない） */
  | { type: "forfeit" }
  /** 本番の誘いへの返事 */
  | { type: "invite"; accept: boolean }
  /** 投票の提案。賛成の受付中なら、その提案への賛成になる（on=false で賛成を取り消し） */
  | { type: "proposeVote"; on: boolean }
  /** 投票：吊る席を選ぶ（投票イベントの間だけ） */
  | { type: "vote"; seat: number };

/** 本番の待ち行列での状態（本人にだけ送る） */
export type QueueView = {
  /** 本番の待ち行列に並んでいるか */
  queued: boolean;
  /** 並び始めた時刻（ミリ秒） */
  since: number | null;
  /** 練習試合をしているか */
  practicing: boolean;
  /** 練習試合で遊べるか（待ち行列に並んでいて、まだ練習していない。誘いの返事待ちの間は除く） */
  canPractice: boolean;
  /** 4人そろって、練習中の人の返事を待っている（自分が誘われている場合も含む） */
  inviting: boolean;
};

/** サーバー → ブラウザ */
export type ServerMessage =
  /** 入室できた */
  | { type: "welcome" }
  /** 画面に出す情報。now はサーバーの時刻（締め切りまでの残り時間の計算用） */
  | { type: "view"; view: RoomView; now: number }
  | { type: "moneyCheck"; seat: number; money: number }
  /** 前のゲームの出資額の確認の結果。game はそのゲームの番号（0から）、price は払った額（万円） */
  | { type: "lastCheck"; seat: number; game: number; amount: number; price: number }
  /** 新しいチャット（部屋の全員に届く） */
  | { type: "chat"; message: ChatMessage }
  /** 入室・入り直しのときに、それまでのチャットをまとめて送る */
  | { type: "chatHistory"; messages: ChatMessage[] }
  /** 試合後の処理の結果（本人にだけ）。試合が終わって少しあとに届く */
  | { type: "settlement"; settlement: SettlementView }
  /** 本番の待ち行列での状態が変わった */
  | { type: "queue"; queue: QueueView }
  /**
   * 本番の誘い（練習中の人にだけ）。「4人そろいました。本番の試合をしませんか？」。
   * 参加費・借入の額は、画面が持っている人生のお金の状態（LifeView）から出す
   */
  | { type: "invite"; deadline: number }
  /**
   * 誘いの結果。started：本番が始まる／returned：誰かが断った（時間切れを含む）ので、待ち行列に戻った／
   * removed：自分が断った（時間切れを含む）ので、待ち行列から外れた（練習は続く）
   */
  | { type: "inviteClosed"; result: "started" | "returned" | "removed" }
  /** 部屋から外された（試合を始められなかったなど）。タイトルに戻る */
  | { type: "left" }
  /** 賞賛・通報を受け付けた */
  | { type: "reacted"; kind: "praise" | "report"; seat: number }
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
    case "checkLast":
      return typeof m["seat"] === "number" && Number.isInteger(m["seat"]) ? { type: "checkLast", seat: m["seat"] } : null;
    case "chat": {
      const text = m["text"];
      return typeof text === "string" && text.length <= MAX_RAW_CHAT_LENGTH ? { type: "chat", text } : null;
    }
    case "next":
      return { type: "next" };
    case "practice":
      return { type: "practice" };
    case "tutorial":
      return { type: "tutorial" };
    case "praise":
    case "report":
      return typeof m["seat"] === "number" && Number.isInteger(m["seat"]) ? { type: m["type"], seat: m["seat"] } : null;
    case "leaveQueue":
      return { type: "leaveQueue" };
    case "forfeit":
      return { type: "forfeit" };
    case "invite":
      return typeof m["accept"] === "boolean" ? { type: "invite", accept: m["accept"] } : null;
    case "proposeVote":
      return typeof m["on"] === "boolean" ? { type: "proposeVote", on: m["on"] } : null;
    case "vote":
      return typeof m["seat"] === "number" && Number.isInteger(m["seat"]) ? { type: "vote", seat: m["seat"] } : null;
    default:
      return null;
  }
}
