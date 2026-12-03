import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ROOM_CONFIG, Room, type RoomView } from "./room.ts";

const IDS = ["a", "b", "c", "d"];
const CFG = { ...DEFAULT_ROOM_CONFIG, revealDelayMs: 0 };

type MatchView = Extract<RoomView, { phase: "playing" | "finished" }>;
function fullRoom(seed = 1): Room {
  const room = new Room(CFG, seed);
  for (const id of IDS) assert.ok(room.join(id, 0).ok);
  return room;
}
function view(room: Room, id: string): MatchView {
  const v = room.viewFor(id);
  assert.ok(v.ok);
  assert.notEqual(v.value.phase, "waiting");
  return v.value as MatchView;
}
const seatOf = (room: Room, id: string) => view(room, id).you.seat;
const idAt = (room: Room, seat: number) => IDS.find((id) => seatOf(room, id) === seat) ?? "";
/** 全員が確定して1ゲーム進める（inputs は id ごとの出資額） */
function play(room: Room, inputs: Record<string, number>, now = 0) {
  for (const id of IDS) {
    room.setInput(id, inputs[id] ?? 0);
    room.confirm(id);
  }
  room.tick(now);
}

test("「投票を開く」は2人の賛成で始まり、賛成した2人は投票権を失う", () => {
  const room = fullRoom();
  assert.ok(room.proposeVote("a", true).ok);
  let v = view(room, "b");
  assert.equal(v.vote.proposals, 1, "賛成の数は全員に見える");
  assert.equal(v.vote.open, false);
  assert.equal(view(room, "a").vote.myProposal, true);
  assert.equal(v.vote.myProposal, false);

  assert.ok(room.proposeVote("b", true).ok);
  v = view(room, "c");
  assert.equal(v.vote.open, true);
  assert.equal(v.vote.proposals, 0);
  assert.equal(view(room, "a").vote.right, false);
  assert.equal(view(room, "b").vote.right, false);
  assert.equal(view(room, "c").vote.right, true);
  assert.match(room.proposeVote("c", true).ok ? "" : "始まっています", /始まっています/);
});

test("1人だけの賛成は、そのゲームの終わりで消える（投票権は残る）", () => {
  const room = fullRoom();
  room.proposeVote("a", true);
  play(room, {});
  const v = view(room, "a");
  assert.equal(v.vote.proposals, 0);
  assert.equal(v.vote.right, true);
  assert.equal(v.vote.myProposal, false);
});

test("賛成は取り消せる", () => {
  const room = fullRoom();
  room.proposeVote("a", true);
  room.proposeVote("a", false);
  room.proposeVote("b", true);
  assert.equal(view(room, "c").vote.open, false);
});

test("投票権は1試合に1回：使った人は次のゲームでは賛成できない", () => {
  const room = fullRoom();
  room.proposeVote("a", true);
  room.proposeVote("b", true);
  play(room, {});
  const r = room.proposeVote("a", true);
  assert.equal(r.ok, false);
  assert.ok(room.proposeVote("c", true).ok);
  assert.ok(room.proposeVote("d", true).ok);
  assert.equal(view(room, "a").vote.open, true, "残りの2人で2回目が開ける");
});

test("2票以上集まった席は、締め切りのあとの結果発表で吊られる", () => {
  const room = fullRoom();
  const target = seatOf(room, "d");
  room.proposeVote("a", true);
  room.proposeVote("b", true);
  assert.ok(room.castVote("a", target).ok);
  assert.ok(room.castVote("b", target).ok);
  assert.equal(room.castVote("d", target).ok, false, "自分には入れられない");
  assert.ok(room.castVote("c", seatOf(room, "a")).ok);
  assert.equal(view(room, "c").vote.myBallot, seatOf(room, "a"));
  assert.equal(view(room, "a").seats.find((s) => s.seat === target)?.hanged, false, "締め切りまでは吊られない");

  play(room, {});
  const v = view(room, "a");
  assert.equal(v.seats.find((s) => s.seat === target)?.hanged, true, "全員に見える");
  assert.deepEqual(v.vote.last, { game: 1, hangedSeat: target });
  assert.equal(v.vote.open, false, "投票は次のゲームでは閉じている");
});

test("票が割れたら誰も吊られない（同数・2票未満）", () => {
  const room = fullRoom();
  room.proposeVote("a", true);
  room.proposeVote("b", true);
  room.castVote("a", seatOf(room, "c"));
  room.castVote("b", seatOf(room, "d"));
  play(room, {});
  const v = view(room, "a");
  assert.deepEqual(v.vote.last, { game: 1, hangedSeat: null });
  assert.equal(v.seats.some((s) => s.hanged), false);
});

test("吊られた席が0円なら、そのあとの分け前が減る", () => {
  const room = fullRoom();
  const d = seatOf(room, "d");
  room.proposeVote("a", true);
  room.proposeVote("b", true);
  room.castVote("a", d);
  room.castVote("b", d);
  play(room, {}); // 誰も出資しない：全員 95（罰）。d が吊られる
  // a・b・c が出資し、d は0円。過半数なので、d の取り分は半分
  play(room, { a: 95, b: 95, c: 95 });
  const money = IDS.map((id) => view(room, id).you.money);
  const dMoney = view(room, "d").you.money;
  const others = money.filter((_, i) => IDS[i] !== "d");
  // 吊られていなければ d は 95 ＋ 285÷4 ＝ 166。吊られているので 95 ＋ 285×0.5÷3.5 ＝ 135
  assert.equal(dMoney, 135);
  assert.ok(others.every((m) => m > 95 - 95 + 71), `出資した3人は、d の浮いた分を受け取る：${others}`);
  assert.ok(idAt(room, d) === "d");
});

test("もう吊られた席には投票できない", () => {
  const room = fullRoom();
  const d = seatOf(room, "d");
  room.proposeVote("a", true);
  room.proposeVote("b", true);
  room.castVote("a", d);
  room.castVote("b", d);
  play(room, {});
  room.proposeVote("c", true);
  room.proposeVote("d", true);
  const r = room.castVote("a", d);
  assert.equal(r.ok, false);
  assert.ok(room.castVote("a", seatOf(room, "c")).ok);
});

test("投票が開いていないときは票を入れられない", () => {
  const room = fullRoom();
  assert.equal(room.castVote("a", seatOf(room, "b")).ok, false);
});

test("練習試合：連続が途切れたら、Botも賛成したり票を入れたりする", () => {
  const room = new Room({ ...CFG, botConfirmMinMs: 0, botConfirmMaxMs: 0, botQuickMs: 0 }, 5, "practice");
  room.join("a", 0);
  room.startWithBots(0);
  let now = 0;
  let sawVote = false;
  for (let g = 0; g < 10 && room.phase === "playing"; g++) {
    // 人間は0円を出し続ける（いちばんお金を持つ席になりやすい）
    room.setInput("a", 0);
    room.confirm("a");
    if (view(room, "a").vote.proposals > 0 || view(room, "a").vote.open) sawVote = true;
    room.proposeVote("a", true);
    now += 100;
    room.tick(now);
  }
  assert.ok(sawVote || view(room, "a").vote.last !== null, "Botが投票に関わった");
});

test("牌譜に、投票が開かれたゲームと吊られた席が残る（誰が誰に入れたかは残さない）", () => {
  const room = fullRoom();
  const d = seatOf(room, "d");
  room.proposeVote("a", true);
  room.proposeVote("b", true);
  room.castVote("a", d);
  room.castVote("b", d);
  play(room, {});
  play(room, {});
  room.proposeVote("c", true);
  room.proposeVote("d", true);
  room.castVote("c", seatOf(room, "a"));
  room.castVote("d", seatOf(room, "b"));
  play(room, {});
  const expected = [
    { game: 1, hangedSeat: d },
    { game: 3, hangedSeat: null },
  ];
  assert.deepEqual(room.summary()?.votes, expected);
  for (let g = 3; g < 10 && room.phase === "playing"; g++) play(room, {});
  assert.deepEqual(view(room, "a").finished?.votes, expected);
});
