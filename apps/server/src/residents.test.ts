import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, parseBrain } from "@gishin-ankin/rules";
import { LifeService } from "./life/service.ts";
import { ResidentService } from "./residents.ts";
import { DEFAULT_ROOM_CONFIG } from "./room.ts";
import { MemoryStore } from "./store/memory.ts";

const NOW = new Date("2026-12-08T00:00:00Z");

function setup(count = 8) {
  const store = new MemoryStore();
  const lives = new LifeService(store, DEFAULT_CONFIG, { random: () => 0.5 });
  let n = 0;
  const residents = new ResidentService(store, lives, DEFAULT_CONFIG, { count, seed: 3, newId: () => `id-${++n}` });
  return { store, lives, residents };
}

test("住人は人数分のアカウントと人生を持ち、チュートリアルを終えた人と同じくらいの所持金と鏡を持って生まれる", async () => {
  const { store, lives, residents } = setup(6);
  await residents.ensure(NOW);
  const accounts = await store.tx((tx) => tx.listResidentAccounts());
  assert.equal(accounts.length, 6);
  assert.deepEqual(accounts.map((a) => a.displayName), ["住人1", "住人2", "住人3", "住人4", "住人5", "住人6"]);
  const view = await lives.currentView(accounts[0]?.id ?? "", NOW);
  assert.equal(view.cash, 366);
  assert.ok(view.items.includes("mirror"));
  // もう一度呼んでも増えない
  await residents.ensure(NOW);
  assert.equal((await store.tx((tx) => tx.listResidentAccounts())).length, 6);
});

test("選んだ住人は、戻すまでほかの試合に選ばれない", async () => {
  const { residents } = setup(6);
  const a = await residents.pick(4, NOW);
  assert.equal(a.length, 4);
  const b = await residents.pick(4, NOW);
  assert.equal(b.length, 2, "残りは2人だけ");
  assert.equal(new Set([...a, ...b].map((s) => s.id)).size, 6);
  residents.release(a.map((s) => s.id));
  assert.equal((await residents.pick(4, NOW)).length, 4);
});

test("裏の試合：住人だけで本番を1試合回すと、参加費・試合後の処理・採掘が動き、住人は牌譜を振り返って学ぶ", async () => {
  const { store, lives, residents } = setup(4);
  await residents.ensure(NOW);
  const stockBefore = await store.tx(async (tx) => (await tx.countOres("stock", "copper")) + (await tx.countOres("stock", "silver")) + (await tx.countOres("stock", "gold")));
  const summary = await residents.runBackground(DEFAULT_ROOM_CONFIG, NOW, "bg-1");
  assert.ok(summary, "4人そろったので試合をした");
  assert.ok(summary.games.length >= 5 && summary.games.length <= 10);
  assert.equal(residents.busyCount, 0, "終わったら全員空く");
  const accounts = await store.tx((tx) => tx.listResidentAccounts());
  for (const a of accounts) {
    const view = await lives.currentView(a.id, NOW);
    assert.equal(view.matchesPlayed, 1);
    assert.equal(view.inMatch, false);
    const brain = parseBrain(await store.tx((tx) => tx.getResidentBrain(a.id)));
    assert.equal(brain?.matches, 1, "振り返った");
  }
  const match = await store.tx((tx) => tx.getMatch("bg-1"));
  assert.equal(match?.status, "finished");
  assert.equal(match?.kind, "real");
  const stockAfter = await store.tx(async (tx) => (await tx.countOres("stock", "copper")) + (await tx.countOres("stock", "silver")) + (await tx.countOres("stock", "gold")));
  assert.ok(stockAfter >= stockBefore, "採掘で在庫が増える（住人が買った分は減る）");
});

test("4人そろわなければ裏の試合はしない", async () => {
  const { residents } = setup(3);
  assert.equal(await residents.runBackground(DEFAULT_ROOM_CONFIG, NOW), null);
  assert.equal(residents.busyCount, 0);
});

test("住人は暮らしていく：何十試合も回すと、人生を重ね、鉱石を買う住人も出る。人生が終わった住人は新人として生まれ直す", async () => {
  const { store, lives, residents } = setup(8);
  await residents.ensure(NOW);
  for (let i = 0; i < 40; i++) await residents.runBackground(DEFAULT_ROOM_CONFIG, new Date(NOW.getTime() + i * 60_000), `bg-${i}`);
  const accounts = await store.tx((tx) => tx.listResidentAccounts());
  let played = 0;
  let ores = 0;
  for (const a of accounts) {
    const view = await lives.currentView(a.id, NOW);
    assert.equal(view.status, "alive");
    played += view.matchesPlayed;
    ores += view.ores.length;
    const brain = parseBrain(await store.tx((tx) => tx.getResidentBrain(a.id)));
    const life = await store.tx((tx) => tx.findAliveLife(a.id));
    assert.equal(brain?.lifeId, life?.id, "頭は今の人生のもの");
  }
  assert.ok(played >= 100, `試合の合計 ${played}`);
  assert.ok(ores >= 1, `持っている鉱石 ${ores}`);
});
