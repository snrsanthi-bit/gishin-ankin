import { test } from "node:test";
import assert from "node:assert/strict";
import { BOT_ID_PREFIX, DEFAULT_ROOM_CONFIG, Room, type RoomView } from "./room.ts";

// 結果表示までの間を0にし、Botの確定は 1〜2秒、人間が全員確定したら0.5秒以内
const CFG = { ...DEFAULT_ROOM_CONFIG, revealDelayMs: 0, botConfirmMinMs: 1000, botConfirmMaxMs: 2000, botQuickMs: 500 };
const THINK = CFG.thinkMs;

type MatchView = Extract<RoomView, { phase: "playing" | "finished" }>;
function view(room: Room, id: string): MatchView {
  const v = room.viewFor(id);
  assert.ok(v.ok, v.ok ? "" : v.error);
  assert.notEqual(v.value.phase, "waiting");
  return v.value as MatchView;
}

/** 100ミリ秒ごとに時間を進める（Botの確定は、時間が進むたびに起きる） */
function run(room: Room, from: number, to: number): number {
  for (let t = from; t <= to; t += 100) room.tick(t);
  return to;
}

function practice(humans: string[], seed = 1, now = 0): Room {
  const room = new Room(CFG, seed, "practice");
  for (const id of humans) assert.ok(room.join(id, now).ok);
  assert.ok(room.startWithBots(now).ok);
  return room;
}

test("練習試合：空いた席をBotで埋めて始まる。Botの席は Bot と分かるが、性格は出さない", () => {
  const room = practice(["a"]);
  assert.equal(room.phase, "playing");
  const v = view(room, "a");
  assert.equal(v.kind, "practice");
  assert.equal(v.seats.length, 4);
  assert.equal(v.seats.filter((s) => s.bot).length, 3);
  assert.equal(v.seats.find((s) => s.seat === v.you.seat)?.bot, false);
  assert.deepEqual(Object.keys(v.seats[0] ?? {}).sort(), ["bot", "confirmed", "connected", "forfeited", "hanged", "seat"]);
  // Botは参加者の一覧に入らない（画面情報やチャットを送る相手ではない）
  assert.deepEqual(room.playerIds(), ["a"]);
  assert.ok(room.seatAssignments().filter((s) => s.bot).every((s) => s.playerId.startsWith(BOT_ID_PREFIX)));
});

test("本番の部屋ではBotで埋められず、棄権も途中参加もできない", () => {
  const room = new Room(CFG, 1);
  room.join("a", 0);
  assert.equal(room.startWithBots(0).ok, false);
  assert.equal(room.forfeit("a", 0).ok, false);
  assert.equal(room.reserveSeat("x").ok, false);
});

test("Botは決めた時刻に確定を押す。人間も確定すれば、締め切りを待たずに進む", () => {
  const room = practice(["a"]);
  room.confirm("a");
  // 人間が全員確定したので、Botは0.5秒以内に確定する
  room.tick(0);
  assert.equal(view(room, "a").game, 0);
  room.tick(500);
  assert.equal(view(room, "a").game, 1);
});

test("人間が確定しなければ、Botが確定しても締め切りまで進まない", () => {
  const room = practice(["a"]);
  assert.equal(room.tick(2000), true); // Botが確定した（画面に出す）
  const v = view(room, "a");
  assert.equal(v.game, 0);
  assert.equal(v.seats.filter((s) => s.bot && s.confirmed).length, 3);
  assert.equal(room.tick(THINK - 1), false);
  assert.equal(room.tick(THINK), true);
  assert.equal(view(room, "a").game, 1);
});

test("練習試合の棄権：席はBotが所持金ごと引き継ぎ、試合は続く", () => {
  const room = practice(["a", "b"]);
  const seat = view(room, "a").you.seat;
  room.setInput("a", 0);
  room.confirm("a");
  room.confirm("b");
  run(room, 0, 500);
  assert.equal(view(room, "a").game, 1);
  const money = view(room, "a").you.money;

  assert.ok(room.forfeit("a", 500).ok);
  assert.deepEqual(room.takeReplaced(), ["a"]);
  assert.deepEqual(room.takeReplaced(), []);
  assert.equal(room.viewFor("a").ok, false);
  assert.deepEqual(room.playerIds(), ["b"]);
  const s = view(room, "b").seats.find((x) => x.seat === seat);
  assert.equal(s?.bot, true);
  assert.equal(s?.forfeited, false);
  assert.equal(room.summary()?.seats.find((x) => x.seat === seat)?.money, money);
  // 引き継いだBotもそのゲームの出資を決めて確定する（Botが投票を提案していれば、賛成の受付と投票を待つ）
  let t = 600;
  while (view(room, "b").game === 1 && t < THINK) {
    const v = view(room, "b");
    const target = v.seats.find((x) => x.seat !== v.you.seat && !x.hanged)?.seat ?? 0;
    if (v.vote.open && v.vote.myBallot === null) room.castVote("b", target, t);
    if (v.stage === "accepting" && !v.you.confirmed) room.confirm("b");
    t = run(room, t, t + 500) + 100;
  }
  assert.equal(view(room, "b").game, 2);
});

test("練習試合で3ゲーム続けて不在でも棄権にはならず、Botが引き継ぐ", () => {
  const room = practice(["a", "b"]);
  const seat = view(room, "a").you.seat;
  let now = 0;
  for (let g = 0; g < 3; g++) {
    room.confirm("b");
    now += THINK;
    room.tick(now);
  }
  assert.deepEqual(room.takeReplaced(), ["a"]);
  const v = view(room, "b");
  assert.equal(v.game, 3);
  const s = v.seats.find((x) => x.seat === seat);
  assert.equal(s?.bot, true);
  assert.equal(s?.forfeited, false);
});

test("途中参加：次のゲームの受付が始まるときにBotの席へ座り、その所持金を引き継ぐ", () => {
  const room = practice(["a"]);
  assert.equal(room.freeBotSeats(), 3);
  assert.ok(room.reserveSeat("x").ok);
  assert.equal(room.reserveSeat("x").ok, false);
  assert.equal(room.freeBotSeats(), 2);
  assert.deepEqual(room.playerIds(), ["a", "x"]);
  const waiting = room.viewFor("x");
  assert.ok(waiting.ok);
  assert.deepEqual(waiting.value, { phase: "waiting", joined: 1, players: 4, joiningNextGame: true });

  room.confirm("a");
  run(room, 0, 500); // ゲーム1が終わり、ゲーム2の受付が始まる
  const v = view(room, "x");
  assert.equal(v.game, 1);
  assert.equal(v.you.moneyChecksLeft, CFG.moneyChecksPerMatch);
  assert.equal(v.seats.find((s) => s.seat === v.you.seat)?.bot, false);
  assert.equal(room.summary()?.seats.find((s) => s.seat === v.you.seat)?.money, v.you.money);
  assert.equal(v.seats.filter((s) => s.bot).length, 2);
  assert.equal(room.freeBotSeats(), 2);
});

test("空いているBotの席より多くは予約できない。予約は棄権で取り消せる", () => {
  const room = practice(["a"]);
  for (const id of ["x", "y", "z"]) assert.ok(room.reserveSeat(id).ok);
  assert.equal(room.reserveSeat("w").ok, false);
  assert.ok(room.forfeit("z", 0).ok);
  assert.ok(room.reserveSeat("w").ok);
});

test("Botだけで回っても試合は最後まで進む（人間は0円で確定し続ける）", () => {
  const room = practice(["a"], 7);
  let now = 0;
  while (room.phase === "playing" && now < 100 * THINK) {
    room.confirm("a");
    now += 500;
    room.tick(now);
  }
  assert.equal(room.phase, "finished");
  const v = view(room, "a");
  assert.ok(v.finished);
  assert.ok(v.game > 0);
});
