/**
 * Hub と人生のお金（LifeService）をつないだときのテスト。メモリ版のストアを使う
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hub, type Conn, type LifeGate } from "./hub.ts";
import { Archive } from "./life/archive.ts";
import { LifeService, type LifeServiceOptions } from "./life/service.ts";
import { StandingService } from "./life/standing.ts";
import { Moderation } from "./life/moderation.ts";
import type { ServerMessage } from "./protocol.ts";
import { DEFAULT_ROOM_CONFIG } from "./room.ts";
import { MemoryStore } from "./store/memory.ts";

class FakeConn implements Conn {
  readonly id: string;
  readonly inbox: ServerMessage[] = [];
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

const T0 = Date.parse("2026-11-30T00:00:00Z");
const IDS = ["a", "b", "c", "d"];

async function setup(gate?: (lives: LifeService, archive: Archive) => LifeGate, lifeOptions: LifeServiceOptions = {}) {
  const store = new MemoryStore();
  const lives = new LifeService(store, DEFAULT_ROOM_CONFIG.rules, { startCash: 300, starterItems: ["mirror"], tutorial: false, ...lifeOptions });
  const archive = new Archive(store);
  const moderation = new Moderation(store);
  await store.tx(async (tx) => {
    for (const id of IDS) await tx.createAccount({ id, discordId: `dev:${id}`, displayName: id, createdAt: new Date(T0) });
  });
  for (const id of IDS) await lives.currentLife(id, new Date(T0));
  let m = 0;
  const life: LifeGate = gate?.(lives, archive) ?? {
    checkEntry: (id) => lives.checkEntry(id),
    startMatch: (matchId, kind, players, now) => lives.startMatch(matchId, kind, players, now),
    finishMatch: (matchId, summary, now) => lives.finishMatch(matchId, summary, now),
    startPractice: (matchId, seats, now) => lives.startPractice(matchId, seats, now),
    finishPractice: (matchId, summary, now) => lives.finishPractice(matchId, summary, now),
    saveChat: (chat) => archive.saveChat(chat),
    react: (kind, matchId, from, to, seat, now) => moderation.react(kind, matchId, from, to, seat, now),
  };
  const hub = new Hub({
    seed: 1,
    life,
    newMatchId: () => `m${++m}`,
    roomConfig: { ...DEFAULT_ROOM_CONFIG, revealDelayMs: 0 },
    practice: true,
  });
  const conns = IDS.map((id) => {
    const c = new FakeConn(id);
    hub.attach(c, id);
    return c;
  });
  const send = (c: Conn, msg: object) => hub.handle(c, JSON.stringify(msg), T0);
  const cash = async (id: string) => (await store.tx((tx) => tx.findLatestLife(id)))?.cash;
  return { store, lives, hub, conns, send, cash };
}

test("4人そろうと参加費を払い、全員が全額出資を5回続けると Draw。試合後の処理の結果が届く", async () => {
  const { hub, conns, send, cash, store } = await setup();
  for (const c of conns) await send(c, { type: "join" });
  await hub.idle();
  assert.equal(await cash("a"), 200);
  assert.equal(conns[0]?.last("view")?.view.phase, "playing");

  for (let g = 0; g < 5; g++) {
    for (const c of conns) {
      const v = c.last("view")?.view;
      assert.ok(v && v.phase === "playing");
      await send(c, { type: "input", amount: v.you.money });
      await send(c, { type: "confirm", confirmed: true });
    }
  }
  await hub.idle();
  const view = conns[0]?.last("view")?.view;
  assert.ok(view && view.phase === "finished" && view.finished?.draw);

  for (const c of conns) {
    const s = c.last("settlement")?.settlement;
    assert.ok(s, `${c.id} に結果が届く`);
    assert.equal(s.nextFee, 100, "Draw なので次の参加費は100万ちょうど");
    assert.equal(s.lifeEnded, false);
    assert.equal(s.cash, 200 + s.moneyOut);
    assert.equal(await cash(c.id), s.cash);
  }
  assert.equal((await store.tx((tx) => tx.getMatch("m1")))?.status, "finished");
  assert.equal((await store.tx((tx) => tx.getMatch("m1")))?.record.games.length, 5);
});

test("人生が終わっている人・参加費を払えない人は、試合を探せない", async () => {
  const { conns, send, store } = await setup();
  await store.tx(async (tx) => {
    const life = await tx.findAliveLife("a");
    assert.ok(life);
    await tx.updateLife({ ...life, status: "ended", endedAt: new Date(T0) });
  });
  const a = conns[0] as FakeConn;
  await send(a, { type: "join" });
  assert.match(a.last("error")?.message ?? "", /人生が終わっています/);
  assert.equal(a.last("view"), undefined);
});

test("試合の途中で入り直すときは、もう一度払わない", async () => {
  const { hub, conns, send, cash } = await setup();
  for (const c of conns) await send(c, { type: "join" });
  await hub.idle();
  const a = conns[0] as FakeConn;
  hub.disconnect(a);
  const again = new FakeConn("a");
  hub.attach(again, "a");
  await send(again, { type: "join" });
  await hub.idle();
  assert.equal(again.last("view")?.view.phase, "playing");
  assert.equal(await cash("a"), 200);
});

test("参加費を払えなかったら試合を取りやめ、全員をタイトルへ戻す", async () => {
  const { hub, conns, send, cash } = await setup((lives, archive) => ({
    checkEntry: (id) => lives.checkEntry(id),
    startMatch: async () => {
      throw new Error("わざと失敗");
    },
    finishMatch: (matchId, summary, now) => lives.finishMatch(matchId, summary, now),
    startPractice: (matchId, seats, now) => lives.startPractice(matchId, seats, now),
    finishPractice: (matchId, summary, now) => lives.finishPractice(matchId, summary, now),
    saveChat: (chat) => archive.saveChat(chat),
  }));
  const original = console.error;
  console.error = () => {};
  try {
    for (const c of conns) await send(c, { type: "join" });
    await hub.idle();
  } finally {
    console.error = original;
  }
  for (const c of conns) {
    assert.ok(c.last("left"), `${c.id} はタイトルへ`);
    assert.match(c.last("error")?.message ?? "", /始められませんでした/);
  }
  assert.equal(await cash("a"), 300);
  assert.equal(hub.isPlaying("a"), false);
});

test("試合中のチャットを運営用に保存する。伏せ字にしたときだけ元の文章を残す", async () => {
  const { hub, conns, send, store } = await setup();
  for (const c of conns) await send(c, { type: "join" });
  await send(conns[0] as Conn, { type: "chat", text: "よろしく" });
  await send(conns[1] as Conn, { type: "chat", text: "090-1234-5678 に電話して" });
  await hub.idle();
  const saved = await store.tx((tx) => tx.listChatMessages("m1"));
  assert.deepEqual(
    saved.map((m) => [m.accountId, m.text, m.original]),
    [
      ["a", "よろしく", null],
      ["b", "＊＊＊ に電話して", "090-1234-5678 に電話して"],
    ],
  );
});

test("練習試合はお金を動かさず、記録（kind = practice）とチャットだけ残す", async () => {
  const { hub, conns, cash, store } = await setup();
  const a = conns[0];
  assert.ok(a);
  const at = (msg: object, now: number) => hub.handle(a, JSON.stringify(msg), now);
  await at({ type: "join" }, T0);
  hub.tick(T0 + 60_000);
  await at({ type: "practice" }, T0 + 60_000);
  await at({ type: "chat", text: "練習です" }, T0 + 60_001);
  await hub.idle();
  assert.equal(await cash("a"), 300, "参加費は払わない");

  await at({ type: "forfeit" }, T0 + 60_002);
  await hub.idle();
  assert.equal(await cash("a"), 300);
  const match = await store.tx((tx) => tx.getMatch("m1"));
  assert.equal(match?.kind, "practice");
  assert.equal(match?.status, "finished", "人間がいなくなったので閉じた");
  const seats = await store.tx((tx) => tx.getSeats("m1"));
  assert.equal(seats.length, 4);
  assert.deepEqual(seats.filter((s) => s.accountId !== null).map((s) => s.accountId), ["a"]);
  assert.ok(seats.every((s) => s.lifeId === null && s.entry === null));
  const chat = await store.tx((tx) => tx.listChatMessages("m1"));
  assert.deepEqual(chat.map((m) => m.text), ["練習です"]);
});

test("チュートリアル：参加費を払って台本どおりに遊び、Drawの結果が人生のお金に入る。終わったらロビーへ", async () => {
  const store = new MemoryStore();
  const lives = new LifeService(store, DEFAULT_ROOM_CONFIG.rules);
  await store.tx((tx) => tx.createAccount({ id: "a", discordId: "dev:a", displayName: "a", createdAt: new Date(T0) }));
  await lives.currentLife("a", new Date(T0));
  const hub = new Hub({
    seed: 1,
    newMatchId: () => "tut1",
    roomConfig: { ...DEFAULT_ROOM_CONFIG, revealDelayMs: 0, botQuickMs: 0 },
    life: {
      checkEntry: (id) => lives.checkEntry(id),
      checkTutorial: (id) => lives.checkTutorial(id),
      startMatch: (matchId, kind, players, now) => lives.startMatch(matchId, kind, players, now),
      finishMatch: (matchId, summary, now) => lives.finishMatch(matchId, summary, now),
      startPractice: (matchId, seats, now) => lives.startPractice(matchId, seats, now),
      finishPractice: (matchId, summary, now) => lives.finishPractice(matchId, summary, now),
      saveChat: async () => {},
    },
  });
  const c = new FakeConn("a");
  hub.attach(c, "a");
  const send = (msg: object) => hub.handle(c, JSON.stringify(msg), T0);

  await send({ type: "join" });
  assert.equal(c.last("error")?.message, "先にチュートリアルを遊んでください");
  await send({ type: "tutorial" });
  await hub.idle();
  assert.equal((await store.tx((tx) => tx.findLatestLife("a")))?.cash, 0, "参加費100万を払った");

  for (let g = 0; g < 10; g++) {
    const v = c.last("view")?.view;
    assert.ok(v && v.phase === "playing" && v.tutorial);
    const target = Number(v.tutorial.text.match(/P(\d)/)?.[1]) - 1;
    if (g === 3) {
      await send({ type: "checkMoney", seat: target });
      await send({ type: "vote", seat: target });
    }
    await send({ type: "input", amount: g === 2 || g === 4 ? 0 : v.you.money });
    await send({ type: "confirm", confirmed: true });
    hub.tick(T0 + g + 1);
  }
  await hub.idle();
  const view = c.last("view")?.view;
  assert.ok(view && view.phase === "finished" && view.finished?.draw);
  assert.equal(c.last("settlement")?.settlement.cash, 396);
  assert.equal((await store.tx((tx) => tx.getMatch("tut1")))?.kind, "tutorial");

  await send({ type: "next" });
  assert.equal(c.inbox.at(-1)?.type, "left", "ロビーへ戻る（本番を探さない）");
  assert.equal(hub.isQueued("a"), false);
  await send({ type: "join" });
  assert.equal(c.last("error")?.message, "先にパソコン（通販）で鏡を買ってください");
});

test("賞賛・通報：同じ部屋の人間へ、1試合につき相手1人へ1回まで。自分には送れない", async () => {
  const { hub, conns, send, store } = await setup();
  for (const c of conns) await send(c, { type: "join" });
  await hub.idle();
  const a = conns[0];
  assert.ok(a);
  const v = a.last("view")?.view;
  assert.ok(v && v.phase === "playing");
  const other = v.seats.find((s) => s.seat !== v.you.seat)?.seat ?? 0;

  await send(a, { type: "praise", seat: other });
  assert.deepEqual(a.inbox.at(-1), { type: "reacted", kind: "praise", seat: other });
  await send(a, { type: "praise", seat: other });
  assert.equal(a.last("error")?.message, "この試合では、もう賞賛しています");
  await send(a, { type: "report", seat: other });
  assert.deepEqual(a.inbox.at(-1), { type: "reacted", kind: "report", seat: other });
  await send(a, { type: "report", seat: v.you.seat });
  assert.equal(a.last("error")?.message, "自分には送れません");

  const target = IDS.find((id) => conns.find((c) => c.id === id)?.last("view")?.view.phase === "playing" && (conns.find((c) => c.id === id)?.last("view")?.view as { you: { seat: number } }).you.seat === other);
  assert.ok(target);
  assert.equal(await store.tx((tx) => tx.countPraisesTo(target)), 1);
});

test("Bot住人：1人で待っていると、少し待ってから空いた席に住人が座って本番が始まり、住人も参加費を払う。終わると住人は学ぶ", async () => {
  const { ResidentService } = await import("./residents.ts");
  const { parseBrain } = await import("@gishin-ankin/rules");
  const store = new MemoryStore();
  const lives = new LifeService(store, DEFAULT_ROOM_CONFIG.rules, { startCash: 300, starterItems: ["mirror"], tutorial: false });
  await store.tx((tx) => tx.createAccount({ id: "a", discordId: "dev:a", displayName: "a", createdAt: new Date(T0) }));
  await lives.currentLife("a", new Date(T0));
  let n = 0;
  const residents = new ResidentService(store, lives, DEFAULT_ROOM_CONFIG.rules, { count: 5, seed: 1, newId: () => `r${++n}` });
  await residents.ensure(new Date(T0));
  const hub = new Hub({
    seed: 1,
    newMatchId: () => "real1",
    roomConfig: { ...DEFAULT_ROOM_CONFIG, revealDelayMs: 0, botConfirmMinMs: 100, botConfirmMaxMs: 200, botQuickMs: 0 },
    residentFillMs: 10_000,
    residents,
    life: {
      checkEntry: (id) => lives.checkEntry(id),
      startMatch: (matchId, kind, players, now) => lives.startMatch(matchId, kind, players, now),
      finishMatch: (matchId, summary, now) => lives.finishMatch(matchId, summary, now),
      startPractice: (matchId, seats, now) => lives.startPractice(matchId, seats, now),
      finishPractice: (matchId, summary, now) => lives.finishPractice(matchId, summary, now),
      saveChat: async () => {},
    },
  });
  const a = new FakeConn("a");
  hub.attach(a, "a");
  const at = (msg: object, now: number) => hub.handle(a, JSON.stringify(msg), now);
  await at({ type: "join" }, T0);
  hub.tick(T0 + 9_999);
  await hub.idle();
  assert.equal(a.last("view")?.view.phase, "waiting", "まだ待つ（その間に人がそろえば人間どうし）");
  // 練習試合はもうない
  await at({ type: "practice" }, T0 + 9_999);
  assert.match(a.last("error")?.message ?? "", /練習試合はなくなりました/);
  assert.equal(a.last("queue")?.queue.canPractice, false);

  hub.tick(T0 + 10_000);
  await hub.idle();
  const v = a.last("view")?.view;
  assert.ok(v && v.phase === "playing" && v.kind === "real", "住人と本番が始まった");
  assert.equal(v.seats.filter((s) => s.bot).length, 3, "住人の席は Bot と出る");
  const residentIds = (await store.tx((tx) => tx.listResidentAccounts())).map((r) => r.id);
  const inMatch = [];
  for (const id of residentIds) if ((await lives.currentView(id, new Date(T0))).inMatch) inMatch.push(id);
  assert.equal(inMatch.length, 3, "住人3人が参加費を払って入った");
  assert.equal((await lives.currentView("a", new Date(T0))).cash, 200);

  // 人間はいつも全額。最後まで進める
  let t = T0 + 10_000;
  while (a.last("view")?.view.phase === "playing" && t < T0 + 3_600_000) {
    const cur = a.last("view")?.view;
    if (cur && cur.phase === "playing" && cur.stage === "accepting" && cur.you.input === null) {
      await at({ type: "input", amount: cur.you.money }, t);
      await at({ type: "confirm", confirmed: true }, t);
    }
    if (cur && cur.phase === "playing" && cur.vote.open && cur.vote.myBallot === null) {
      const other = cur.seats.find((s) => s.seat !== cur.you.seat && !s.hanged);
      if (other) await at({ type: "vote", seat: other.seat }, t);
    }
    t += 100;
    hub.tick(t);
  }
  await hub.idle();
  assert.equal(a.last("view")?.view.phase, "finished");
  assert.ok(a.last("settlement"), "人間には試合後の処理の結果が届く");
  for (const id of inMatch) {
    const view = await lives.currentView(id, new Date(t));
    assert.equal(view.inMatch, false);
    assert.equal(view.matchesPlayed, 1);
    assert.equal(parseBrain(await store.tx((tx) => tx.getResidentBrain(id)))?.matches, 1, "住人は牌譜を振り返った");
  }
  assert.equal(residents.busyCount, 0);
});

test("本番で棄権した人（3ゲーム続けて不在）は、試合後の処理と同じトランザクションで棄権カウンターが上がる。棄権していない人は上がらない", async () => {
  // applyForfeit は渡されたトランザクションだけを使う（StandingService のストアは使わない）
  const standing = new StandingService(new MemoryStore());
  const { hub, conns, store } = await setup(undefined, {
    onForfeit: async (tx, accountId, matchId, now) => {
      await standing.applyForfeit(tx, accountId, matchId, now);
    },
  });
  let now = T0;
  for (const c of conns) await hub.handle(c, JSON.stringify({ type: "join" }), now);
  await hub.idle();
  for (let g = 0; g < 10; g++) {
    for (const c of conns.slice(0, 3)) {
      await hub.handle(c, JSON.stringify({ type: "input", amount: 1 }), now);
      await hub.handle(c, JSON.stringify({ type: "confirm", confirmed: true }), now);
    }
    now += DEFAULT_ROOM_CONFIG.thinkMs + 1000;
    hub.tick(now);
    await hub.idle();
  }
  const view = conns[0]?.last("view")?.view;
  assert.ok(view && view.phase === "finished");
  const sanctions = await store.tx(async (tx) => ({
    d: (await tx.listSanctions("d")).map((x) => [x.kind, x.level, x.matchId]),
    a: await tx.listSanctions("a"),
  }));
  assert.deepEqual(sanctions, { d: [["forfeit", 1, "m1"]], a: [] });
});

test("棄権を記録できなければ、試合後の処理もまとめて取り消す（試合は終わったのに棄権が数えられていない、を起こさない）", async () => {
  const { hub, conns, store } = await setup(undefined, {
    onForfeit: async () => {
      throw new Error("記録できない");
    },
  });
  const error = console.error;
  console.error = () => {};
  try {
    let now = T0;
    for (const c of conns) await hub.handle(c, JSON.stringify({ type: "join" }), now);
    await hub.idle();
    for (let g = 0; g < 10; g++) {
      for (const c of conns.slice(0, 3)) await hub.handle(c, JSON.stringify({ type: "confirm", confirmed: true }), now);
      now += DEFAULT_ROOM_CONFIG.thinkMs + 1000;
      hub.tick(now);
      await hub.idle();
    }
  } finally {
    console.error = error;
  }
  // 試合は進行中のまま残る（次の起動で無効になり、入場前に戻る）。人生のお金も試合後の処理の前のまま
  assert.equal((await store.tx((tx) => tx.getMatch("m1")))?.status, "in_progress");
  assert.equal((await store.tx((tx) => tx.findAliveLife("a")))?.currentMatchId, "m1");
});

test("試合を探せない理由（処分・棄権の待ち時間）があれば、待ち行列に入れない", async () => {
  const { conns, send } = await setup((lives, archive) => ({
    checkEntry: async (id) => (id === "a" ? "棄権が続いたため、あと10分は試合を探せません" : lives.checkEntry(id)),
    startMatch: (matchId, kind, players, now) => lives.startMatch(matchId, kind, players, now),
    finishMatch: (matchId, summary, now) => lives.finishMatch(matchId, summary, now),
    startPractice: (matchId, seats, now) => lives.startPractice(matchId, seats, now),
    finishPractice: (matchId, summary, now) => lives.finishPractice(matchId, summary, now),
    saveChat: (chat) => archive.saveChat(chat),
  }));
  const a = conns[0] as FakeConn;
  await send(a, { type: "join" });
  assert.equal(a.last("error")?.message, "棄権が続いたため、あと10分は試合を探せません");
  assert.equal(a.last("queue"), undefined);
});
