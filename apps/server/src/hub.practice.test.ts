import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub, type Conn } from "./hub.ts";
import type { ServerMessage } from "./protocol.ts";
import { DEFAULT_ROOM_CONFIG, type RoomView } from "./room.ts";

class FakeConn implements Conn {
  readonly inbox: ServerMessage[] = [];
  readonly id: string;
  constructor(id: string) {
    this.id = id;
  }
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

const WAIT = 60_000;
const NEXT = 10_000;
const CFG = { ...DEFAULT_ROOM_CONFIG, revealDelayMs: 0, botConfirmMinMs: 1000, botConfirmMaxMs: 2000, botQuickMs: 500 };
type MatchView = Extract<RoomView, { phase: "playing" | "finished" }>;

function setup() {
  const hub = new Hub({ seed: 1, roomConfig: CFG, matchWaitMs: WAIT, practiceNextMs: NEXT });
  const conn = (id: string) => {
    const c = new FakeConn(id);
    hub.attach(c, id);
    return c;
  };
  const send = (c: FakeConn, msg: object, now: number) => hub.handle(c, JSON.stringify(msg), now);
  const matchView = (c: FakeConn): MatchView => {
    const v = c.last("view")?.view;
    assert.ok(v && v.phase !== "waiting", `試合の画面ではありません：${JSON.stringify(v)}`);
    return v;
  };
  /** 100ミリ秒ごとに時間を進める */
  const run = (from: number, to: number) => {
    for (let t = from; t <= to; t += 100) hub.tick(t);
    return to;
  };
  return { hub, conn, send, matchView, run };
}

test("60秒待つと練習試合を勧める。それより前は練習試合に入れない", () => {
  const { hub, conn, send } = setup();
  const a = conn("a");
  send(a, { type: "join" }, 0);
  assert.deepEqual(a.last("queue")?.queue, { queued: true, since: 0, practicing: false, practiceOffer: "none" });
  send(a, { type: "practice" }, 1000);
  assert.match(a.last("error")?.message ?? "", /もう少し待つと/);

  hub.tick(WAIT - 1);
  assert.equal(a.last("queue")?.queue.practiceOffer, "none");
  hub.tick(WAIT);
  assert.equal(a.last("queue")?.queue.practiceOffer, "ask");

  send(a, { type: "keepWaiting" }, WAIT);
  assert.equal(a.last("queue")?.queue.practiceOffer, "available");
});

test("練習試合で遊ぶ：Bot3人と始まり、本番の待ち行列には並んだまま", () => {
  const { hub, conn, send, matchView } = setup();
  const a = conn("a");
  send(a, { type: "join" }, 0);
  hub.tick(WAIT);
  send(a, { type: "practice" }, WAIT);
  const v = matchView(a);
  assert.equal(v.kind, "practice");
  assert.equal(v.seats.filter((s) => s.bot).length, 3);
  assert.deepEqual(a.last("queue")?.queue, { queued: true, since: 0, practicing: true, practiceOffer: "none" });
  assert.equal(hub.isQueued("a"), true);
  assert.equal(hub.isPlaying("a"), false, "練習試合はリロードで戻す対象ではない");
});

test("後から練習を選んだ人は、今ある練習試合のBotの席に次のゲームから座る", () => {
  const { hub, conn, send, matchView, run } = setup();
  const a = conn("a");
  const b = conn("b");
  send(a, { type: "join" }, 0);
  send(b, { type: "join" }, 0);
  hub.tick(WAIT);
  send(a, { type: "practice" }, WAIT);
  send(b, { type: "practice" }, WAIT);
  assert.equal(hub.roomCount, 1);
  const waiting = b.last("view")?.view;
  assert.ok(waiting && waiting.phase === "waiting" && waiting.joiningNextGame === true);

  send(a, { type: "confirm", confirmed: true }, WAIT);
  run(WAIT, WAIT + 500);
  const vb = matchView(b);
  assert.equal(vb.game, 1);
  assert.equal(vb.seats.filter((s) => s.bot).length, 2);
  assert.equal(matchView(a).seats.filter((s) => s.bot).length, 2);
});

test("練習試合の棄権：待っていれば待つ画面へ、待ち行列から出ていればロビーへ", () => {
  const { hub, conn, send } = setup();
  const a = conn("a");
  send(a, { type: "join" }, 0);
  hub.tick(WAIT);
  send(a, { type: "practice" }, WAIT);
  send(a, { type: "forfeit" }, WAIT + 1);
  assert.deepEqual(a.last("view")?.view, { phase: "waiting", joined: 1, players: 4 });
  assert.equal(a.last("queue")?.queue.practicing, false);
  assert.equal(hub.roomCount, 0, "人間がいなくなった練習試合は閉じる");

  send(a, { type: "practice" }, WAIT + 2);
  send(a, { type: "leaveQueue" }, WAIT + 3);
  assert.equal(a.last("queue")?.queue.queued, false);
  assert.equal(a.last("queue")?.queue.practicing, true, "練習は続く");
  const before = a.inbox.length;
  send(a, { type: "forfeit" }, WAIT + 4);
  assert.ok(a.inbox.slice(before).some((m) => m.type === "left"));
});

test("本番の試合では棄権できない", () => {
  const { conn, send } = setup();
  const cs = ["a", "b", "c", "d"].map(conn);
  for (const c of cs) send(c, { type: "join" }, 0);
  send(cs[0] as FakeConn, { type: "forfeit" }, 1);
  assert.match(cs[0]?.last("error")?.message ?? "", /棄権できません/);
});

test("練習中の人も数えて4人そろったら、本番が始まる（練習の席はBotが引き継ぐ）", () => {
  const { hub, conn, send, matchView } = setup();
  const a = conn("a");
  send(a, { type: "join" }, 0);
  hub.tick(WAIT);
  send(a, { type: "practice" }, WAIT);
  const others = ["b", "c", "d"].map(conn);
  for (const c of others) send(c, { type: "join" }, WAIT + 1);
  const v = matchView(a);
  assert.equal(v.kind, "real");
  assert.equal(v.seats.some((s) => s.bot), false);
  assert.equal(hub.queueLength, 0);
  assert.equal(a.last("queue")?.queue.queued, false);
  assert.equal(hub.isPlaying("a"), true);
  assert.equal(hub.roomCount, 1, "人間がいなくなった練習試合は閉じた");
});

test("練習試合が終わったら、少しあとに次の練習試合が自動で始まる", () => {
  const { hub, conn, send, matchView, run } = setup();
  const a = conn("a");
  send(a, { type: "join" }, 0);
  hub.tick(WAIT);
  send(a, { type: "practice" }, WAIT);
  let now = WAIT;
  while (matchView(a).phase === "playing" && now < WAIT + 600_000) {
    send(a, { type: "confirm", confirmed: true }, now);
    now = run(now + 100, now + 600);
  }
  assert.equal(matchView(a).phase, "finished");
  send(a, { type: "next" }, now);
  assert.equal(matchView(a).phase, "finished", "練習では next を押しても何も起きない");
  now = run(now + 100, now + NEXT + 100);
  const v = matchView(a);
  assert.equal(v.phase, "playing");
  assert.equal(v.kind, "practice");
  assert.equal(v.game, 0);
  assert.equal(hub.roomCount, 1);
});

test("練習試合で切断したら、席はBotに引き継がれ、待ち行列からも外れる", () => {
  const { hub, conn, send } = setup();
  const a = conn("a");
  send(a, { type: "join" }, 0);
  hub.tick(WAIT);
  send(a, { type: "practice" }, WAIT);
  hub.disconnect(a);
  assert.equal(hub.isQueued("a"), false);
  assert.equal(hub.roomCount, 0);
});

test("練習試合で3ゲーム続けて不在なら、Botに引き継がれて待つ画面に戻る", () => {
  const { hub, conn, send, run } = setup();
  const a = conn("a");
  send(a, { type: "join" }, 0);
  hub.tick(WAIT);
  send(a, { type: "practice" }, WAIT);
  run(WAIT, WAIT + 3 * CFG.thinkMs + 100);
  assert.match(a.last("error")?.message ?? "", /3ゲーム続けて不在/);
  assert.deepEqual(a.last("view")?.view, { phase: "waiting", joined: 1, players: 4 });
  assert.equal(hub.roomCount, 0);
});
