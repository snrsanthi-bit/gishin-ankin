import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ROOM_CONFIG, Room, type RoomView } from "./room.ts";
import { TUTORIAL_SCRIPT, TUTORIAL_THINK_MS, tutorialRules } from "./tutorial.ts";

type MatchView = Extract<RoomView, { phase: "playing" | "finished" }>;
const CFG = { ...DEFAULT_ROOM_CONFIG, rules: tutorialRules(), thinkMs: TUTORIAL_THINK_MS, revealDelayMs: 0, botQuickMs: 0 };

function view(room: Room): MatchView {
  const v = room.viewFor("me");
  assert.ok(v.ok);
  assert.notEqual(v.value.phase, "waiting");
  return v.value as MatchView;
}

function newTutorial(): Room {
  const room = new Room(CFG, 3, "tutorial");
  assert.ok(room.startTutorial("me", 0).ok);
  return room;
}

/** 裏切るBotの席：案内の文に出てくる席 */
function betrayer(room: Room, game: number): number {
  for (let g = 0; g < game; g++) play(room);
  const m = view(room).tutorial?.text.match(/P(\d)/);
  assert.ok(m, "4ゲーム目の案内に、裏切ったBotの席が出る");
  return Number(m[1]) - 1;
}

/** 台本どおりに1ゲーム進める */
function play(room: Room, now = 0): void {
  const v = view(room);
  const step = TUTORIAL_SCRIPT[v.game];
  assert.ok(step);
  if (step.check) {
    const target = Number(v.tutorial?.text.match(/P(\d)/)?.[1]) - 1;
    assert.ok(room.checkMoney("me", target).ok);
    assert.ok(room.castVote("me", target, now).ok);
  }
  assert.ok(room.setInput("me", step.you === "all" ? v.you.money : 0).ok);
  assert.ok(room.confirm("me").ok);
  room.tick(now);
}

test("台本どおりに進めると、10ゲーム目でDrawになり、全員 396万で終わる。自分は4ゲーム目に吊られる", () => {
  const room = newTutorial();
  const money: number[] = [];
  for (let g = 0; g < TUTORIAL_SCRIPT.length; g++) {
    play(room);
    money.push(view(room).you.money);
  }
  assert.deepEqual(money, [120, 96, 196, 168, 232, 206, 232, 276, 330, 396]);
  const v = view(room);
  assert.equal(v.phase, "finished");
  assert.equal(room.summary()?.draw, true);
  assert.deepEqual(room.summary()?.votes, [{ game: 4, hangedSeat: v.you.seat }], "4ゲーム目にBotが投票を開き、自分が吊られた");
});

test("台本と違う操作は断られ、何をすればよいかが返る", () => {
  const room = newTutorial();
  const first = room.setInput("me", 10);
  assert.deepEqual(first, { ok: false, error: "このゲームは全額を出してください" });
  assert.equal(room.confirm("me").ok, false);
  assert.equal(room.proposeVote("me", true, 0).ok, false, "投票の提案はBotがする");
  play(room);
  play(room);
  play(room);
  // 4ゲーム目：受付が始まった時点で、Botが提案・賛成して投票イベントになっている
  assert.equal(view(room).vote.open, true);
  assert.equal(view(room).vote.endsAt, null, "チュートリアルの投票には時間の制限がない");
  const target = Number(view(room).tutorial?.text.match(/P(\d)/)?.[1]) - 1;
  assert.match((room.setInput("me", view(room).you.money) as { error: string }).error, /投票中/);
  assert.match((room.castVote("me", target, 0) as { error: string }).error, /所持金を確認/);
  const other = [0, 1, 2, 3].find((s) => s !== target && s !== view(room).you.seat) ?? 0;
  assert.equal(room.checkMoney("me", other).ok, false);
  assert.ok(room.checkMoney("me", target).ok);
  assert.equal(room.castVote("me", other, 0).ok, false);
  assert.ok(room.castVote("me", target, 0).ok);
  assert.equal(view(room).vote.open, false, "全員が投票したので、出資に戻る");
  const me0 = view(room).you.seat;
  assert.equal(view(room).seats.find((s) => s.seat === me0)?.hanged, true, "出資の前に、自分が吊られたと分かる");
  assert.ok(room.setInput("me", view(room).you.money).ok);
  assert.ok(room.confirm("me").ok);
  room.tick(0);
  const me = view(room).you.seat;
  assert.equal(view(room).seats.find((s) => s.seat === me)?.hanged, true, "Bot3票で、自分が吊られる");
});

test("締め切りはない（時間がたってもゲームが進まない）", () => {
  const room = newTutorial();
  room.tick(60 * 60 * 1000);
  assert.equal(view(room).game, 0);
  assert.ok(betrayer(room, 3) >= 0);
});

test("強調する場所：案内が触れている場所と、次にする操作。操作が進むと次の場所に移る", () => {
  const room = newTutorial();
  const focus = () => view(room).tutorial?.focus ?? [];
  assert.deepEqual(focus(), ["allIn"], "1ゲーム目：まず全額");
  assert.ok(room.setInput("me", view(room).you.money).ok);
  assert.deepEqual(focus(), ["confirm"]);
  assert.ok(room.confirm("me").ok);
  assert.deepEqual(focus(), [], "確定したら、操作の強調は消える");
  room.tick(0);
  assert.deepEqual(focus(), ["money", "last", "lamps", "allIn"], "2ゲーム目：増えた所持金と内訳・連続のランプも");
  play(room);
  assert.deepEqual(focus(), ["money", "last", "lamps", "zero"]);
  play(room);
  // 4ゲーム目：所持金確認 → 吊る → 全額 → 確定（🔍と「吊る」は、裏切ったBotの席を指す）
  const target = Number(view(room).tutorial?.text.match(/P(\d)/)?.[1]) - 1;
  assert.deepEqual(focus(), ["crown", "check"], "1位の印（出ていれば）と、席の🔍");
  assert.equal(view(room).tutorial?.seat, target);
  assert.ok(room.checkMoney("me", target).ok);
  assert.ok(focus().includes("vote") && focus().includes("voteBar"));
  assert.equal(view(room).tutorial?.seat, target);
  assert.ok(room.castVote("me", target, 0).ok);
  assert.ok(focus().includes("allIn"));
  assert.equal(view(room).tutorial?.seat, null);
  assert.ok(room.setInput("me", view(room).you.money).ok);
  assert.ok(focus().includes("confirm"));
  assert.ok(room.confirm("me").ok);
  room.tick(0);
  assert.deepEqual(focus(), ["hanged", "zero"], "5ゲーム目：吊られた印");
  for (let g = 4; g < TUTORIAL_SCRIPT.length; g++) play(room);
  assert.deepEqual(focus(), ["lobby"], "終わったら「ロビーへ」");
});
