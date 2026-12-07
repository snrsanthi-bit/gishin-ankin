import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ROOM_CONFIG, Room, type RoomView } from "./room.ts";

// 前のゲームの出資額の確認（所持金確認とどちらか一方）と、練習試合のBotの確認・投票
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
  assert.ok(v.ok, v.ok ? "" : v.error);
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

test("前のゲームの出資額の確認：1ゲーム目は使えない。買うと所持金から払い、相手が前のゲームに出した額が見える", () => {
  const room = fullRoom();
  const b = seatOf(room, "b");
  assert.deepEqual(view(room, "a").you.lastCheck, { bought: 0, nextPrice: 10 });
  assert.equal(room.checkLast("a", b).ok, false, "前のゲームがない");
  play(room, { a: 100, b: 0, c: 100, d: 100 });
  const before = view(room, "a").you.money;
  const r = room.checkLast("a", b);
  assert.ok(r.ok);
  assert.deepEqual(r.value, { game: 0, amount: 0, price: 10 });
  const v = view(room, "a");
  assert.equal(v.you.money, before - 10);
  assert.deepEqual(v.you.lastCheck, { bought: 1, nextPrice: 20 }, "買うたびに値段が上がる");
  assert.equal(v.you.moneyChecksLeft, 0, "買ったら所持金確認は使えない");
  assert.equal(room.checkMoney("a", b).ok, false);
  assert.equal(view(room, "b").you.money, room.summary()?.seats.find((s) => s.playerId === "b")?.money, "相手のお金は変わらない");
});

test("2回まで買える（10万→20万）。3回目は買えない。同じ相手をもう一度見てもよい", () => {
  const room = fullRoom();
  const c = seatOf(room, "c");
  play(room, { a: 100, b: 100, c: 30, d: 100 });
  const start = view(room, "a").you.money;
  assert.deepEqual(room.checkLast("a", c), { ok: true, value: { game: 0, amount: 30, price: 10 } });
  assert.deepEqual(room.checkLast("a", c), { ok: true, value: { game: 0, amount: 30, price: 20 } });
  const v = view(room, "a");
  assert.equal(v.you.money, start - 30);
  assert.deepEqual(v.you.lastCheck, { bought: 2, nextPrice: null });
  assert.equal(room.checkLast("a", c).ok, false);
});

test("所持金確認を使ったら、前のゲームの出資額の確認は買えない", () => {
  const room = fullRoom();
  play(room, { a: 100, b: 100, c: 100, d: 0 });
  assert.ok(room.checkMoney("a", seatOf(room, "d")).ok);
  assert.equal(view(room, "a").you.lastCheck.nextPrice, null);
  const r = room.checkLast("a", seatOf(room, "d"));
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.error, /所持金確認を使った/);
});

test("所持金が足りなければ買えない。自分は見られない", () => {
  const room = fullRoom();
  play(room, { a: 0, b: 100, c: 100, d: 100 });
  play(room, { a: 0, b: 100, c: 100, d: 100 });
  assert.equal(room.checkLast("a", seatOf(room, "a")).ok, false);
  // b・c・d は出し続けて、所持金が減っていく（a に配られる）。所持金が値段より少なければ買えない
  const cfgCheap = { ...CFG, lastCheckPricesBp: [100_000] };
  const room2 = new Room(cfgCheap, 1);
  for (const id of IDS) room2.join(id, 0);
  play(room2, { a: 100, b: 100, c: 100, d: 100 });
  const r = room2.checkLast("a", seatOf(room2, "b"));
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.error, /所持金が足りません/);
});

test("買って所持金が入力中の出資額より少なくなったら、入力を所持金まで下げる（全額のつもりなら全額のまま）", () => {
  const room = fullRoom();
  play(room, { a: 100, b: 100, c: 100, d: 100 });
  const money = view(room, "a").you.money;
  assert.ok(room.setInput("a", money).ok);
  assert.ok(room.checkLast("a", seatOf(room, "b")).ok);
  const v = view(room, "a");
  assert.equal(v.you.input, money - 10);
  assert.equal(v.you.input, v.you.money);
});

test("チュートリアルでは前のゲームの出資額の確認は使えない", () => {
  const room = new Room(CFG, 1, "tutorial");
  assert.ok(room.startTutorial("me", 0).ok);
  assert.equal(view(room, "me").you.lastCheck.nextPrice, null);
});

test("練習試合のBot：手がかりのない席には票を入れず、他人の所持金を直接は使わない", () => {
  const cfg = { ...CFG, botConfirmMinMs: 100, botConfirmMaxMs: 200, botQuickMs: 100 };
  let bothKinds = { money: 0, last: 0 };
  for (let seed = 1; seed <= 30; seed++) {
    const room = new Room(cfg, seed, "practice");
    room.join("h", 0);
    assert.ok(room.startWithBots(0).ok);
    // 人間はいつも0円。Botは連続が途切れると確認し、手がかりが出たら提案・投票する
    let t = 0;
    while (room.phase === "playing" && t < 3_600_000) {
      const v = view(room, "h");
      if (v.stage === "accepting" && v.you.input === null) {
        room.setInput("h", 0);
        room.confirm("h");
      }
      // 投票が開いたら、人間も適当な席に入れる
      if (v.vote.open && v.vote.myBallot === null) {
        const other = v.seats.find((s) => s.seat !== v.you.seat && !s.hanged && !s.forfeited);
        if (other) room.castVote("h", other.seat, t);
      }
      // Botの票は、自分の確認で怪しかった席だけ
      const inner = room as unknown as {
        ballots: Map<number, number>;
        players: { seat: number; mind: { evidence: Map<number, number>; buysLastCheck: boolean } | null }[];
      };
      for (const p of inner.players) {
        if (!p.mind) continue;
        const target = inner.ballots.get(p.seat);
        if (target !== undefined) assert.equal(p.mind.evidence.get(target), 1, `seed ${seed}: Botは確認で怪しかった席にだけ入れる`);
      }
      room.tick(t);
      t += 100;
    }
    const inner = room as unknown as { players: { mind: { buysLastCheck: boolean } | null }[] };
    for (const p of inner.players) if (p.mind) bothKinds = p.mind.buysLastCheck ? { ...bothKinds, last: bothKinds.last + 1 } : { ...bothKinds, money: bothKinds.money + 1 };
  }
  assert.ok(bothKinds.money > 10 && bothKinds.last > 10, `所持金確認を選ぶBotと、出資額の確認を選ぶBotがどちらもいる（${JSON.stringify(bothKinds)}）`);
});

test("練習試合のBot：いつも0円の人間は、何試合かのうちに吊られる", () => {
  const cfg = { ...CFG, botConfirmMinMs: 100, botConfirmMaxMs: 200, botQuickMs: 100 };
  let hanged = 0;
  const N = 30;
  for (let seed = 1; seed <= N; seed++) {
    const room = new Room(cfg, seed, "practice");
    room.join("h", 0);
    room.startWithBots(0);
    let t = 0;
    while (room.phase === "playing" && t < 3_600_000) {
      const v = view(room, "h");
      if (v.stage === "accepting" && v.you.input === null) {
        room.setInput("h", 0);
        room.confirm("h");
      }
      room.tick(t);
      t += 100;
    }
    const v = view(room, "h");
    if (v.seats.find((s) => s.seat === v.you.seat)?.hanged) hanged++;
  }
  assert.ok(hanged >= 3, `吊られた試合 ${hanged}/${N}`);
});
