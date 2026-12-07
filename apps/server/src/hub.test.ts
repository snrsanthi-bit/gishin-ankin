import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub, type Conn } from "./hub.ts";
import { parseClientMessage, type ServerMessage } from "./protocol.ts";
import { DEFAULT_ROOM_CONFIG } from "./room.ts";

class FakeConn implements Conn {
  /** つないだアカウントの id（テストでは p1, p2, …） */
  id = "";
  readonly inbox: ServerMessage[] = [];
  send(text: string): void {
    this.inbox.push(JSON.parse(text) as ServerMessage);
  }
  last<T extends ServerMessage["type"]>(type: T): Extract<ServerMessage, { type: T }> | undefined {
    for (let i = this.inbox.length - 1; i >= 0; i--) {
      const m = this.inbox[i];
      if (m?.type === type) return m as Extract<ServerMessage, { type: T }>;
    }
    return undefined;
  }
}

let n = 0;
// 締め切りから結果表示までの間は0にしておく（間そのものは room.test.ts で確かめる）
const hubWith = () => new Hub({ seed: 1, roomConfig: { ...DEFAULT_ROOM_CONFIG, revealDelayMs: 0 } });
/** ログイン済みの接続（新しいアカウント）を作る */
function fresh(hub: Hub, id = `p${++n}`): FakeConn {
  const c = new FakeConn();
  c.id = id;
  hub.attach(c, id);
  return c;
}
const send = (hub: Hub, c: Conn, msg: object, now = 0) => hub.handle(c, JSON.stringify(msg), now);

function fourJoined(hub: Hub) {
  const conns = [0, 1, 2, 3].map(() => fresh(hub));
  for (const c of conns) send(hub, c, { type: "join" });
  return conns;
}

test("メッセージの形を確かめる", () => {
  assert.deepEqual(parseClientMessage('{"type":"input","amount":10}'), { type: "input", amount: 10 });
  assert.deepEqual(parseClientMessage('{"type":"join"}'), { type: "join" });
  // プレイヤーの id は送らせない（送られてきても無視する）
  assert.deepEqual(parseClientMessage('{"type":"join","playerId":"someone-else"}'), { type: "join" });
  assert.equal(parseClientMessage('{"type":"input","amount":"10"}'), null);
  assert.equal(parseClientMessage("not json"), null);
  assert.equal(parseClientMessage('{"type":"hack"}'), null);
});

test("入室するとidが渡され、4人そろうと全員に試合の画面が届く", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  for (const c of conns) {
    assert.ok(c.last("welcome"));
    assert.equal(c.last("view")?.view.phase, "playing");
  }
  assert.equal(hub.roomCount, 1);
});

test("5人目は待ち行列で待つ（部屋はまだ作らない）", () => {
  const hub = hubWith();
  fourJoined(hub);
  const fifth = fresh(hub);
  send(hub, fifth, { type: "join" });
  assert.deepEqual(fifth.last("view")?.view, { phase: "waiting", joined: 1, players: 4 });
  assert.equal(hub.roomCount, 1);
  assert.equal(hub.queueLength, 1);
  assert.equal(hub.isQueued(fifth.id), true);
});

test("待ち行列は来た順。4人そろったら先頭の4人で始まる", () => {
  const hub = hubWith();
  const conns = [0, 1, 2, 3, 4].map(() => fresh(hub));
  conns.forEach((c, i) => send(hub, c, { type: "join" }, i));
  for (const c of conns.slice(0, 4)) assert.equal(c.last("view")?.view.phase, "playing");
  assert.equal(conns[4]?.last("view")?.view.phase, "waiting");
  assert.equal(hub.queueLength, 1);
});

test("待っている間にもう一度 join しても、二重には並ばない", () => {
  const hub = hubWith();
  const a = fresh(hub);
  send(hub, a, { type: "join" });
  send(hub, a, { type: "join" });
  assert.equal(hub.queueLength, 1);
  assert.deepEqual(a.last("view")?.view, { phase: "waiting", joined: 1, players: 4 });
});

test("全員が確定すると、その場で次のゲームの画面が全員に届く", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  for (const c of conns) {
    send(hub, c, { type: "input", amount: 100 });
    send(hub, c, { type: "confirm", confirmed: true });
  }
  for (const c of conns) {
    const v = c.last("view")?.view;
    assert.ok(v && v.phase === "playing");
    assert.equal(v.game, 1);
    assert.equal(v.you.money, 120);
  }
});

test("締め切りは tick で進む", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  hub.tick(DEFAULT_ROOM_CONFIG.thinkMs - 1);
  const v1 = conns[0]?.last("view")?.view;
  assert.ok(v1 && v1.phase === "playing" && v1.game === 0);
  hub.tick(DEFAULT_ROOM_CONFIG.thinkMs);
  const v2 = conns[0]?.last("view")?.view;
  assert.ok(v2 && v2.phase === "playing" && v2.game === 1);
});

test("所持金確認の結果は本人にだけ届く", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  const [a, b] = conns;
  assert.ok(a && b);
  const bView = b.last("view")?.view;
  assert.ok(bView && bView.phase === "playing");
  send(hub, a, { type: "checkMoney", seat: bView.you.seat });
  assert.deepEqual(a.last("moneyCheck"), { type: "moneyCheck", seat: bView.you.seat, money: 100 });
  assert.equal(b.last("moneyCheck"), undefined);
});

test("前のゲームの出資額の確認の結果は本人にだけ届き、払った分だけ所持金が減る", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  for (const c of conns) {
    send(hub, c, { type: "input", amount: 100 });
    send(hub, c, { type: "confirm", confirmed: true });
  }
  hub.tick(DEFAULT_ROOM_CONFIG.revealDelayMs);
  const [a, b] = conns;
  assert.ok(a && b);
  const bView = b.last("view")?.view;
  assert.ok(bView && bView.phase === "playing" && bView.game === 1);
  send(hub, a, { type: "checkLast", seat: bView.you.seat });
  assert.deepEqual(a.last("lastCheck"), { type: "lastCheck", seat: bView.you.seat, game: 0, amount: 100, price: 10 });
  assert.equal(b.last("lastCheck"), undefined);
  const aView = a.last("view")?.view;
  assert.ok(aView && aView.phase === "playing");
  assert.equal(aView.you.money, 110);
  assert.deepEqual(aView.you.lastCheck, { bought: 1, nextPrice: 20 });
});

test("切断しても、同じアカウントでつなぎ直せば同じ席に戻れる", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  const c = conns[2];
  assert.ok(c);
  const id = c.id;
  const seat = (() => {
    const v = c.last("view")?.view;
    return v && v.phase !== "waiting" ? v.you.seat : -1;
  })();
  hub.disconnect(c);
  const other = conns[0]?.last("view")?.view;
  assert.ok(other && other.phase === "playing");
  assert.equal(other.seats.find((s) => s.seat === seat)?.connected, false);

  const again = fresh(hub, id);
  send(hub, again, { type: "join" });
  const v = again.last("view")?.view;
  assert.ok(v && v.phase === "playing");
  assert.equal(v.you.seat, seat);
});

test("待機中に切断すると待ち行列から外れる", () => {
  const hub = hubWith();
  const a = fresh(hub);
  const b = fresh(hub);
  send(hub, a, { type: "join" });
  send(hub, b, { type: "join" });
  hub.disconnect(a);
  assert.deepEqual(b.last("view")?.view, { phase: "waiting", joined: 1, players: 4 });
  assert.equal(hub.isQueued(a.id), false);
});

test("試合の途中かどうか（待機中・終わった後は途中ではない）", () => {
  const hub = hubWith();
  const a = fresh(hub);
  send(hub, a, { type: "join" });
  assert.equal(hub.isPlaying(a.id), false);
  const conns = fourJoined(hub);
  assert.equal(hub.isPlaying(a.id), true);
  assert.equal(hub.isPlaying((conns[0] as FakeConn).id), true);
  assert.equal(hub.isPlaying("nobody"), false);
});

test("ログインしていない接続は何もできない", () => {
  const hub = hubWith();
  const c = new FakeConn();
  send(hub, c, { type: "join" });
  assert.match(c.last("error")?.message ?? "", /ログインしてください/);
  assert.equal(c.last("view"), undefined);
});

test("同じアカウントの2つ目のタブは、同じ席を見る", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  const first = conns[1] as FakeConn;
  const second = fresh(hub, first.id);
  send(hub, second, { type: "join" });
  const a = first.last("view")?.view;
  const b = second.last("view")?.view;
  assert.ok(a && b && a.phase === "playing" && b.phase === "playing");
  assert.equal(b.you.seat, a.you.seat);
  assert.equal(hub.roomCount, 1);

  // 片方のタブを閉じても、もう片方がつながっていれば離席にならない
  hub.disconnect(first);
  const v = conns[0]?.last("view")?.view;
  assert.ok(v && v.phase === "playing");
  assert.equal(v.seats.find((s) => s.seat === a.you.seat)?.connected, true);
});

test("入室前の操作や、試合中の next はエラーになる", () => {
  const hub = hubWith();
  const c = fresh(hub);
  send(hub, c, { type: "input", amount: 1 });
  assert.equal(c.last("error")?.type, "error");
  const conns = fourJoined(hub);
  const a = conns[0];
  assert.ok(a);
  send(hub, a, { type: "next" });
  assert.match(a.last("error")?.message ?? "", /まだ終わっていません/);
});

test("試合が終わったら next で次の部屋へ。誰も見ていない部屋は片付く", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  for (let g = 0; g < 5; g++) {
    for (const c of conns) {
      const v = c.last("view")?.view;
      assert.ok(v && v.phase !== "waiting");
      send(hub, c, { type: "input", amount: v.you.money });
      send(hub, c, { type: "confirm", confirmed: true });
    }
  }
  const done = conns[0]?.last("view")?.view;
  assert.ok(done && done.phase === "finished" && done.finished?.draw === true);
  for (const c of conns) send(hub, c, { type: "next" });
  const v = conns[3]?.last("view")?.view;
  assert.ok(v && v.phase === "playing" && v.game === 0, "4人そろって次の試合");
  hub.tick(1);
  assert.equal(hub.roomCount, 1, "終わった部屋は片付いた");
});

test("チャットは部屋の全員に届き、送った人の席番号がつく", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  const [a] = conns;
  assert.ok(a);
  const aView = a.last("view")?.view;
  assert.ok(aView && aView.phase === "playing");
  send(hub, a, { type: "chat", text: "全額いこう" }, 5);
  for (const c of conns) {
    const m = c.last("chat")?.message;
    assert.ok(m);
    assert.equal(m.text, "全額いこう");
    assert.equal(m.seat, aView.you.seat);
    assert.equal(m.at, 5);
  }
  assert.ok(!JSON.stringify(conns[1]?.last("chat")).includes("playerId"), "誰が送ったかは席番号だけ");
});

test("別の部屋にはチャットが届かない", () => {
  const hub = hubWith();
  const first = fourJoined(hub);
  const second = fourJoined(hub);
  send(hub, first[0] as Conn, { type: "chat", text: "こんにちは" });
  assert.equal(second[0]?.last("chat"), undefined);
});

test("伏せ字の後の文章が届く", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  send(hub, conns[0] as Conn, { type: "chat", text: "090-1234-5678 に電話して" });
  assert.equal(conns[1]?.last("chat")?.message.text, "＊＊＊ に電話して");
});

test("待機中は話せない。空・連投はエラー", () => {
  const hub = hubWith();
  const a = fresh(hub);
  send(hub, a, { type: "join" });
  send(hub, a, { type: "chat", text: "はやく" });
  assert.match(a.last("error")?.message ?? "", /試合が始まってから/);

  const conns = fourJoined(hub);
  const b = conns[1] as FakeConn;
  send(hub, b, { type: "chat", text: "   " });
  assert.match(b.last("error")?.message ?? "", /空/);
  for (let i = 0; i < 5; i++) send(hub, b, { type: "chat", text: `${i}` }, i);
  send(hub, b, { type: "chat", text: "まだ" }, 10);
  assert.match(b.last("error")?.message ?? "", /間をあけて/);
});

test("入り直すと、それまでのチャットがまとめて届く", () => {
  const hub = hubWith();
  const conns = fourJoined(hub);
  const c = conns[2] as FakeConn;
  send(hub, conns[0] as Conn, { type: "chat", text: "1つ目" });
  send(hub, conns[1] as Conn, { type: "chat", text: "2つ目" });
  const id = c.id;
  hub.disconnect(c);
  const again = fresh(hub, id);
  send(hub, again, { type: "join" });
  assert.deepEqual(
    again.last("chatHistory")?.messages.map((m) => m.text),
    ["1つ目", "2つ目"],
  );
});
