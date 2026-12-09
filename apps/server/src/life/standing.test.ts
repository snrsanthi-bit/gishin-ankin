import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStore } from "../store/memory.ts";
import { AdminService } from "./admin.ts";
import { Moderation } from "./moderation.ts";
import { StandingService, decayedLevel, formatWait } from "./standing.ts";

const T0 = new Date("2026-12-09T00:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(T0.getTime() + ms);

async function setup(n = 3) {
  const store = new MemoryStore();
  await store.tx(async (tx) => {
    for (let i = 1; i <= n; i++) await tx.createAccount({ id: `a${i}`, discordId: `d${i}`, displayName: `名前${i}`, createdAt: T0 });
    await tx.createMatch({
      id: "m1",
      kind: "real",
      status: "finished",
      startedAt: T0,
      endedAt: T0,
      draw: false,
      bonusTotalYen: 0,
      remainderYen: 0,
      record: { v: 1, games: [] },
    });
  });
  const standing = new StandingService(store);
  return { store, standing, admin: new AdminService(store, standing), moderation: new Moderation(store) };
}

test("段階は、最後の違反から決まった日数ごとに1つ下がる。下がらない段階より下にはならない", () => {
  assert.equal(decayedLevel(3, 0, T0, at(29 * DAY), 30), 3);
  assert.equal(decayedLevel(3, 0, T0, at(30 * DAY), 30), 2);
  assert.equal(decayedLevel(3, 0, T0, at(95 * DAY), 30), 0);
  assert.equal(decayedLevel(3, 2, T0, at(95 * DAY), 30), 2);
  assert.equal(formatWait(9.5 * MIN), "10分");
  assert.equal(formatWait(90 * MIN), "2時間");
  assert.equal(formatWait(3 * DAY), "3日");
});

test("棄権：1回目は記録だけ、2回目から10分 → 30分 → 1時間。7日あくと1段階下がる", async () => {
  const { standing } = await setup();
  const waits = [];
  for (let i = 0; i < 5; i++) waits.push((await standing.recordForfeit("a1", "m1", at(i * MIN))).waitMinutes);
  assert.deepEqual(waits, [0, 10, 30, 60, 60]);
  assert.match((await standing.blockedMessage("a1", at(5 * MIN))) ?? "", /^棄権が続いたため、あと59分は試合を探せません$/);
  assert.equal(await standing.blockedMessage("a1", at(65 * MIN)), null, "待ち時間が過ぎたら探せる");
  // 5回目（段階5）から 7日×3 あくと段階2。次の棄権は段階3で30分
  const next = await standing.recordForfeit("a1", null, at(21 * DAY + 5 * MIN));
  assert.deepEqual([next.level, next.waitMinutes], [3, 30]);
  assert.equal(await standing.blockedMessage("a2", T0), null, "棄権していない人は探せる");
});

test("知らせはまだ見ていないものだけ出し、見たら消える。待ち時間中はいつまでかを出す", async () => {
  const { standing } = await setup();
  await standing.recordForfeit("a1", "m1", T0);
  await standing.recordForfeit("a1", "m1", at(MIN));
  const v = await standing.view("a1", at(2 * MIN));
  assert.deepEqual(
    v.notices.map((n) => [n.kind, n.level, n.waitMinutes]),
    [
      ["forfeit", 1, 0],
      ["forfeit", 2, 10],
    ],
  );
  assert.deepEqual([v.blockedUntil, v.blockedReason], [at(11 * MIN).toISOString(), "forfeit"]);
  await standing.markSeen("a1", at(3 * MIN));
  const after = await standing.view("a1", at(20 * MIN));
  assert.deepEqual(after, { blockedUntil: null, blockedReason: null, notices: [] });
});

test("通報の事案：通報した人の人数で数え、確認待ちを先に並べる。運営が判断すると対応済みになる", async () => {
  const { moderation, admin, standing } = await setup(4);
  await moderation.react("report", "m1", "a1", "a3", 2, at(1));
  await moderation.react("report", "m1", "a2", "a3", 2, at(2));
  await moderation.react("report", "m1", "a3", "a4", 3, at(3));
  await moderation.react("praise", "m1", "a1", "a3", 2, at(4));
  const cases = await admin.cases();
  assert.deepEqual(
    cases.map((c) => [c.accountId, c.reporters, c.status]),
    [
      ["a3", 2, "open"],
      ["a4", 1, "open"],
    ],
  );

  const detail = await admin.caseDetail("m1", "a3", at(10));
  assert.ok(detail);
  assert.deepEqual(detail.reports.map((r) => r.from), ["名前1", "名前2"]);
  assert.equal(detail.target.praises, 1, "賞賛は見せる（判断には使わない）");
  assert.equal(await admin.caseDetail("m1", "a1", at(10)), null, "通報されていない人は事案にならない");

  // 警告（段階1は注意だけで待ち時間なし）
  assert.equal(await admin.decide({ matchId: "m1", accountId: "a3", decision: "warning", note: " 暴言 " }, at(20)), null);
  assert.match((await admin.decide({ matchId: "m1", accountId: "a3", decision: "warning" }, at(21))) ?? "", /対応済み/, "2回は判断しない");
  const after = await admin.cases();
  assert.deepEqual(after.map((c) => [c.accountId, c.status]), [["a4", "open"], ["a3", "resolved"]]);
  assert.equal(after[1]?.decision, "警告（段階1、待ち時間0分）：暴言");
  const notices = (await standing.view("a3", at(22))).notices;
  assert.deepEqual(notices.map((n) => [n.kind, n.level, n.waitMinutes, n.note]), [["warning", 1, 0, "暴言"]]);

  // 違反なし：段階は変わらない
  assert.equal(await admin.decide({ matchId: "m1", accountId: "a4", decision: "none" }, at(30)), null);
  assert.equal((await admin.caseDetail("m1", "a4", at(31)))?.target.standing.warningLevel, 0);
  assert.equal((await admin.cases()).find((c) => c.accountId === "a4")?.decision, "違反なし");
});

test("警告の待ち時間：1段階目は注意だけ、2段階目1時間、3段階目1日。運営が分を決めることもできる。30日あくと1段階下がる", async () => {
  const { store, standing } = await setup();
  const decide = (decision: "warning" | "serious", now: Date, waitMinutes?: number) =>
    store.tx((tx) => standing.decide(tx, { accountId: "a1", matchId: null, decision, waitMinutes: waitMinutes ?? null }, now));
  assert.equal((await decide("warning", T0))?.waitMinutes, 0);
  assert.equal((await decide("warning", at(DAY)))?.waitMinutes, 60);
  assert.equal((await decide("warning", at(2 * DAY)))?.waitMinutes, 24 * 60);
  assert.match((await standing.blockedMessage("a1", at(2 * DAY + MIN))) ?? "", /運営の判断により、あと24時間/);
  // 段階3から30日あくと段階2。次は段階3で、運営が5分にした
  const s = await decide("warning", at(32 * DAY + 1), 5);
  assert.deepEqual([s?.level, s?.waitMinutes], [3, 5]);
  // 上限（30日）を超える分は上限に
  assert.equal((await decide("warning", at(33 * DAY), 99_999_999))?.waitMinutes, 30 * 24 * 60);
});

test("重大な違反で上がった段階は、日がたっても下がらない。長い待ち時間は短い待ち時間で上書きしない", async () => {
  const { store, standing } = await setup();
  await store.tx((tx) => standing.decide(tx, { accountId: "a1", matchId: null, decision: "serious", waitMinutes: 600 }, T0));
  await standing.recordForfeit("a1", null, at(MIN));
  await standing.recordForfeit("a1", null, at(2 * MIN)); // 10分の待ち時間。運営の600分のほうが長いので変えない
  assert.match((await standing.blockedMessage("a1", at(3 * MIN))) ?? "", /^運営の判断により/);
  const detail = await store.tx((tx) => standing.detail(tx, "a1", at(400 * DAY)));
  assert.deepEqual([detail.warningLevel, detail.warningFloor, detail.forfeitLevel], [1, 1, 0]);
  assert.equal(detail.sanctions.length, 3);
});
