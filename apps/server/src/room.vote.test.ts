import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ROOM_CONFIG, Room, type RoomView } from "./room.ts";

const IDS = ["a", "b", "c", "d"];
const CFG = { ...DEFAULT_ROOM_CONFIG, revealDelayMs: 0 };
const WINDOW = CFG.proposalWindowMs;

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
/** 全員が確定して1ゲーム進める（inputs は id ごとの出資額） */
function play(room: Room, inputs: Record<string, number>, now = 0) {
  for (const id of IDS) {
    room.setInput(id, inputs[id] ?? 0);
    room.confirm(id);
  }
  room.tick(now);
}
/** 提案し、ほかの人が賛成して、賛成の受付を締め切る */
function openVote(room: Room, proposer: string, supporters: string[], now = 0) {
  assert.ok(room.proposeVote(proposer, true, now).ok);
  for (const id of supporters) assert.ok(room.proposeVote(id, true, now).ok);
  room.tick(now + WINDOW);
}
/** 投票イベントで全員が票を入れる */
function voteAll(room: Room, ballots: Record<string, number>, now = WINDOW) {
  for (const [id, seat] of Object.entries(ballots)) assert.ok(room.castVote(id, seat, now).ok, `${id} の票`);
}

test("提案すると賛成の受付（15秒）が始まる。賛成の数も、誰が提案したかも送らない", () => {
  const room = fullRoom();
  assert.ok(room.proposeVote("a", true, 0).ok);
  const b = view(room, "b");
  assert.deepEqual(b.vote.proposal, { endsAt: WINDOW, windowMs: WINDOW, mine: false });
  assert.equal(view(room, "a").vote.proposal?.mine, true, "自分の提案かどうかは本人にだけ分かる");
  assert.equal(b.vote.mySupport, false);
  assert.equal(b.vote.open, false);
  assert.equal(view(room, "a").vote.mySupport, true);
  assert.equal(view(room, "a").vote.proposed, true);
  assert.ok(room.proposeVote("b", true, 0).ok);
  const text = JSON.stringify(view(room, "c"));
  assert.doesNotMatch(text, /"proposals"|"needed"|"supporters"/, "賛成の数は画面情報に入れない");
});

test("2人目で打ち切らず、受付の最後まで待つ。賛成した全員が投票権を失う", () => {
  const room = fullRoom();
  room.proposeVote("a", true, 0);
  room.proposeVote("b", true, 1_000);
  room.tick(WINDOW - 1);
  assert.equal(view(room, "a").vote.open, false, "2人そろっても、まだ受付中");
  room.proposeVote("c", true, WINDOW - 1);
  room.tick(WINDOW);
  const v = view(room, "d");
  assert.equal(v.vote.open, true);
  assert.equal(v.stage, "voting");
  assert.equal(v.vote.endsAt, WINDOW + CFG.voteMs);
  for (const id of ["a", "b", "c"]) assert.equal(view(room, id).vote.right, false, `${id} は投票権を失う`);
  assert.equal(v.vote.right, true);
});

test("賛成が1人だけなら提案は消え、投票権は残る。提案は1人1ゲームに1回まで", () => {
  const room = fullRoom();
  room.proposeVote("a", true, 0);
  room.tick(WINDOW);
  const v = view(room, "a");
  assert.equal(v.vote.proposal, null);
  assert.equal(v.vote.open, false);
  assert.equal(v.vote.right, true);
  const again = room.proposeVote("a", true, WINDOW);
  assert.deepEqual(again, { ok: false, error: "提案は1ゲームに1回までです" });
  assert.ok(room.proposeVote("b", true, WINDOW).ok, "ほかの人は提案できる");
  room.tick(WINDOW * 2);
  play(room, {}, WINDOW * 2);
  assert.ok(room.proposeVote("a", true, WINDOW * 2).ok, "次のゲームではまた提案できる");
});

test("賛成は取り消せる", () => {
  const room = fullRoom();
  room.proposeVote("a", true, 0);
  room.proposeVote("b", true, 0);
  room.proposeVote("b", false, 0);
  assert.equal(view(room, "b").vote.mySupport, false);
  room.tick(WINDOW);
  assert.equal(view(room, "a").vote.open, false);
  assert.equal(view(room, "b").vote.right, true);
});

test("3人が賛成すると、残る投票権は1つなので、その試合ではもう開けない", () => {
  const room = fullRoom();
  openVote(room, "a", ["b", "c"]);
  voteAll(room, { a: seatOf(room, "d"), b: seatOf(room, "d"), c: seatOf(room, "d"), d: seatOf(room, "a") });
  play(room, {}, WINDOW);
  room.proposeVote("d", true, WINDOW);
  room.tick(WINDOW * 2);
  assert.equal(view(room, "d").vote.open, false);
  for (const id of ["a", "b", "c"]) assert.equal(room.proposeVote(id, true, WINDOW * 2).ok, false);
});

test("投票中は出資の入力・確定ができない。確定は外れ、入力した額は残る。所持金確認はできる", () => {
  const room = fullRoom();
  room.setInput("a", 40);
  room.confirm("a");
  openVote(room, "a", ["b"]);
  const v = view(room, "a");
  assert.equal(v.you.confirmed, false, "確定は外れる");
  assert.equal(v.you.input, 40, "入力した額は残る");
  assert.deepEqual(room.setInput("a", 50), { ok: false, error: "投票中は出資の操作ができません" });
  assert.equal(room.confirm("a").ok, false);
  assert.ok(room.checkMoney("a", seatOf(room, "b")).ok);
  assert.equal(room.proposeVote("c", true, WINDOW).ok, false, "投票中は提案できない");
});

test("全員が投票したらその場で集計し、吊られた席にはそのゲームから罰が効く", () => {
  const room = fullRoom();
  const d = seatOf(room, "d");
  openVote(room, "a", ["b"]);
  voteAll(room, { a: d, b: d, c: d });
  assert.equal(view(room, "a").vote.open, true, "まだ d が入れていない");
  assert.equal(room.castVote("d", d, WINDOW).ok, false, "自分には入れられない");
  voteAll(room, { d: seatOf(room, "a") });
  const v = view(room, "a");
  assert.equal(v.vote.open, false);
  assert.equal(v.stage, "accepting");
  assert.equal(v.game, 0, "同じゲームの出資に戻る");
  assert.equal(v.seats.find((s) => s.seat === d)?.hanged, true, "全員に見える");
  assert.deepEqual(v.vote.last, { game: 1, hangedSeat: d });
  // このゲームで a・b・c が出資し、d は0円。過半数なので d の取り分は半分
  play(room, { a: 100, b: 100, c: 100 }, WINDOW);
  // 吊られていなければ d は 100 ＋ 300÷4 ＝ 175。吊られているので 100 ＋ 300×0.5÷3.5 ＝ 142
  assert.equal(view(room, "d").you.money, 142);
});

test("投票は時間（30秒）で締め切る。票が割れたら誰も吊られない", () => {
  const room = fullRoom();
  openVote(room, "a", ["b"]);
  room.castVote("a", seatOf(room, "c"), WINDOW);
  room.castVote("b", seatOf(room, "d"), WINDOW);
  room.tick(WINDOW + CFG.voteMs - 1);
  assert.equal(view(room, "a").vote.open, true);
  room.tick(WINDOW + CFG.voteMs);
  const v = view(room, "a");
  assert.equal(v.vote.open, false);
  assert.deepEqual(v.vote.last, { game: 1, hangedSeat: null });
  assert.equal(v.seats.some((s) => s.hanged), false);
  assert.equal(v.deadline, CFG.thinkMs, "出資の締め切りは動かない（時計は止めない）");
});

test("受付の残りが1分を切ったら提案できない。賛成の受付も残り1分で打ち切る", () => {
  const room = fullRoom();
  const late = CFG.thinkMs - CFG.voteCutoffMs + 1;
  assert.equal(room.proposeVote("a", true, late).ok, false);
  const at = CFG.thinkMs - CFG.voteCutoffMs - 10_000; // 残り1分10秒
  assert.ok(room.proposeVote("a", true, at).ok);
  assert.deepEqual(view(room, "b").vote.proposal, { endsAt: at + 10_000, windowMs: WINDOW, mine: false }, "受付は10秒だけ（バーは最初から短い）");
  room.proposeVote("b", true, at);
  room.tick(at + 10_000);
  assert.equal(view(room, "a").vote.open, true);
  room.tick(at + 10_000 + CFG.voteMs);
  const v = view(room, "a");
  assert.equal(v.vote.open, false);
  assert.ok((v.deadline ?? 0) - (at + 10_000 + CFG.voteMs) >= 30_000, "投票のあとに出資の時間が30秒以上残る");
});

test("賛成の受付中は、全員が確定しても早く締め切らない", () => {
  const room = fullRoom();
  room.proposeVote("a", true, 0);
  play(room, {}, 1_000);
  assert.equal(view(room, "a").game, 0);
  room.tick(WINDOW); // 1人だけなので提案は消え、全員確定で締め切る
  assert.equal(view(room, "a").game, 1);
});

test("投票イベントの外では票を入れられない。もう吊られた席にも入れられない", () => {
  const room = fullRoom();
  const d = seatOf(room, "d");
  assert.equal(room.castVote("a", seatOf(room, "b"), 0).ok, false);
  openVote(room, "a", ["b"]);
  voteAll(room, { a: d, b: d, c: d, d: seatOf(room, "a") });
  play(room, {}, WINDOW);
  openVote(room, "c", ["d"], WINDOW);
  assert.equal(room.castVote("a", d, WINDOW * 2).ok, false);
  assert.ok(room.castVote("a", seatOf(room, "c"), WINDOW * 2).ok);
});

test("練習試合：連続が途切れたら、Botも提案・賛成したり票を入れたりする", () => {
  const room = new Room({ ...CFG, botConfirmMinMs: 0, botConfirmMaxMs: 0, botQuickMs: 0 }, 5, "practice");
  room.join("a", 0);
  room.startWithBots(0);
  let now = 0;
  for (let g = 0; g < 10 && room.phase === "playing"; g++) {
    // 人間は0円を出し続ける（いちばんお金を持つ席になりやすい）
    room.proposeVote("a", true, now);
    now += WINDOW;
    room.tick(now);
    now += CFG.voteMs;
    room.tick(now);
    room.setInput("a", 0);
    room.confirm("a");
    room.tick(now);
  }
  assert.ok((room.summary()?.votes.length ?? 0) > 0, "Botの賛成で投票が開いた");
});

test("牌譜に、投票をしたゲームと吊られた席が残る（誰が誰に入れたかは残さない）", () => {
  const room = fullRoom();
  const d = seatOf(room, "d");
  openVote(room, "a", ["b"]);
  voteAll(room, { a: d, b: d, c: d, d: seatOf(room, "a") });
  play(room, {}, WINDOW);
  play(room, {}, WINDOW);
  openVote(room, "c", ["d"], WINDOW);
  voteAll(room, { a: seatOf(room, "b"), b: seatOf(room, "c"), c: seatOf(room, "a"), d: seatOf(room, "b") }, WINDOW * 2);
  const expected = [
    { game: 1, hangedSeat: d },
    { game: 3, hangedSeat: seatOf(room, "b") },
  ];
  assert.deepEqual(room.summary()?.votes, expected);
  for (let g = 2; g < 10 && room.phase === "playing"; g++) play(room, {}, WINDOW * 2);
  assert.deepEqual(view(room, "a").finished?.votes, expected);
});
