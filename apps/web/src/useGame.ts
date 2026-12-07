/**
 * サーバーとの接続と、受け取った画面情報を持つフック。
 * - 「試合を探す」で接続して入室する。誰かはログイン状態（クッキー）でサーバーが決める
 * - 切れたら自動でつなぎ直す。続いている試合があれば同じ席に戻る
 * - つながらなかったら（ログインが切れた、サーバーが止まっているなど）onConnectFailed を呼ぶ。
 *   最初の接続なら止まり、試合の途中でのつなぎ直しなら試し続ける（ログインが切れていたら、呼んだ側が stop する）
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage, ClientMessage, QueueView, RoomView, ServerMessage, SettlementView } from "@gishin-ankin/server/protocol";

// ログインを入れる前は、ブラウザに playerId を保存していた。もう使わないので消しておく
try {
  localStorage.removeItem("gishin-ankin:playerId");
} catch {
  // 消せなくても困らない
}

/**
 * 自分がした確認の結果。money：所持金確認（そのゲームの開始時の所持金）／
 * last：前のゲームの出資額の確認（game はそのゲームの番号、amount はその席が出した額）
 */
export type MoneyCheck =
  | { kind: "money"; game: number; seat: number; money: number }
  | { kind: "last"; game: number; seat: number; amount: number; price: number };
export type Status = "idle" | "connecting" | "open" | "reconnecting";
/** 本番の誘い。answered：受けたあと（ほかの人の返事を待っている） */
export type Invite = { deadline: number; answered: boolean };

export function useGame(onConnectFailed?: () => void) {
  const [status, setStatus] = useState<Status>("idle");
  const [view, setView] = useState<RoomView | null>(null);
  const [checks, setChecks] = useState<MoneyCheck[]>([]);
  /** この試合で送った賞賛・通報（"praise:2" のような形） */
  const [reacted, setReacted] = useState<string[]>([]);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  /** 試合後の処理の結果（利息・返済・次の参加費）。試合が終わって少しあとに届く */
  const [settlement, setSettlement] = useState<SettlementView | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 本番の待ち行列での状態（練習試合の勧め・誘いの返事待ちなど） */
  const [queue, setQueue] = useState<QueueView | null>(null);
  const [invite, setInvite] = useState<Invite | null>(null);
  /** サーバー時刻 − 手元の時刻（残り時間の計算用） */
  const [offset, setOffset] = useState(0);

  const ws = useRef<WebSocket | null>(null);
  const wanted = useRef(false); // 利用者が「試合を探す」を押していて、つながっていてほしい状態か
  const everOpened = useRef(false); // 「試合を探す」を押してから、一度でもつながったか
  const viewRef = useRef<RoomView | null>(null);
  /** つないだときに最初に送るもの（チュートリアルを始めるときだけ変わる。入り直しはいつも join） */
  const firstRef = useRef<ClientMessage>({ type: "join" });
  const failedRef = useRef(onConnectFailed);
  failedRef.current = onConnectFailed;

  const connect = useCallback(() => {
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
    const sock = new WebSocket(url);
    ws.current = sock;
    let opened = false;

    sock.onopen = () => {
      opened = true;
      everOpened.current = true;
      setStatus("open");
      sock.send(JSON.stringify(firstRef.current));
      firstRef.current = { type: "join" };
    };
    sock.onmessage = (e: MessageEvent<string>) => {
      const msg = JSON.parse(e.data) as ServerMessage;
      switch (msg.type) {
        case "welcome":
          break;
        case "view": {
          setOffset(msg.now - Date.now());
          const prev = viewRef.current;
          // 新しい試合が始まったら、前の試合の所持金確認の結果とチャットは消す
          const newMatch =
            msg.view.phase === "waiting" ||
            (prev !== null &&
              prev.phase !== "waiting" &&
              msg.view.phase === "playing" &&
              (msg.view.game < prev.game || prev.phase === "finished" || msg.view.kind !== prev.kind));
          if (newMatch) {
            setChecks([]);
            setReacted([]);
            setChat([]);
            setSettlement(null);
          }
          viewRef.current = msg.view;
          setView(msg.view);
          break;
        }
        case "moneyCheck": {
          const v = viewRef.current;
          const game = v && v.phase !== "waiting" ? v.game : 0;
          setChecks((c) => [...c, { kind: "money", game, seat: msg.seat, money: msg.money }]);
          break;
        }
        case "lastCheck":
          setChecks((c) => [...c, { kind: "last", game: msg.game, seat: msg.seat, amount: msg.amount, price: msg.price }]);
          break;
        case "chat":
          setChat((c) => (c.some((m) => m.id === msg.message.id) ? c : [...c, msg.message]));
          break;
        case "chatHistory":
          setChat(msg.messages);
          break;
        case "reacted":
          setReacted((r) => [...r, `${msg.kind}:${msg.seat}`]);
          break;
        case "settlement":
          setSettlement(msg.settlement);
          break;
        case "queue":
          setQueue(msg.queue);
          break;
        case "invite":
          setInvite({ deadline: msg.deadline, answered: false });
          break;
        case "inviteClosed": {
          setInvite(null);
          const note =
            msg.result === "returned"
              ? "返事がそろわなかったので、このまま待ちます"
              : msg.result === "removed"
                ? "本番の待ち行列から外れました（練習試合は続きます）"
                : null;
          if (note) {
            setError(note);
            setTimeout(() => setError((cur) => (cur === note ? null : cur)), 4000);
          }
          break;
        }
        case "left":
          // 部屋から外された（試合を始められなかったなど）。タイトルへ戻る
          wanted.current = false;
          viewRef.current = null;
          setView(null);
          setChecks([]);
          setChat([]);
          setSettlement(null);
          setQueue(null);
          setInvite(null);
          setStatus("idle");
          sock.close();
          break;
        case "error":
          setError(msg.message);
          setTimeout(() => setError((cur) => (cur === msg.message ? null : cur)), 4000);
          if (!viewRef.current) {
            // 入室を断られた（人生が終わっている、参加費を払えないなど）。ロビーに留まる
            wanted.current = false;
            ws.current = null;
            setStatus("idle");
            sock.close();
          }
          break;
      }
    };
    sock.onclose = () => {
      if (ws.current !== sock) return;
      ws.current = null;
      if (!opened) {
        failedRef.current?.();
        if (!everOpened.current) {
          // 最初からつながらない。勝手に繰り返さない
          wanted.current = false;
          setStatus("idle");
          return;
        }
      }
      if (wanted.current) {
        setStatus("reconnecting");
        setTimeout(() => {
          if (wanted.current && !ws.current) connect();
        }, 1500);
      } else {
        setStatus("idle");
      }
    };
  }, []);

  const start = useCallback((first: ClientMessage = { type: "join" }) => {
    firstRef.current = first;
    wanted.current = true;
    everOpened.current = false;
    setStatus("connecting");
    if (!ws.current) connect();
  }, [connect]);

  /** 接続をやめて、最初の状態に戻す（ログアウトしたときなど） */
  const stop = useCallback(() => {
    wanted.current = false;
    const sock = ws.current;
    ws.current = null;
    sock?.close();
    viewRef.current = null;
    setView(null);
    setChecks([]);
    setChat([]);
    setSettlement(null);
    setQueue(null);
    setInvite(null);
    setStatus("idle");
  }, []);

  const send = useCallback((msg: ClientMessage) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(msg));
  }, []);

  useEffect(
    () => () => {
      wanted.current = false;
      ws.current?.close();
    },
    [],
  );

  const sendChat = useCallback((text: string) => send({ type: "chat", text }), [send]);

  /** 本番の誘いへの返事 */
  const answerInvite = useCallback(
    (accept: boolean) => {
      send({ type: "invite", accept });
      setInvite((cur) => (cur && accept ? { ...cur, answered: true } : null));
    },
    [send],
  );

  return { status, view, checks, reacted, chat, settlement, error, offset, queue, invite, start, stop, send, sendChat, answerInvite };
}
