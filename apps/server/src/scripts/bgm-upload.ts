/**
 * BGMをDBに入れる（公開のリポジトリには置かない）。
 *
 *   pnpm bgm:upload <lobby|match> <mp3のファイル> "<曲名>"
 *
 * 接続先は DATABASE_URL（.env）。なければ docker-compose の開発用DB。
 * 本番に入れるときは、本番の DATABASE_URL を付けて流す（値をチャットや GitHub に貼らないこと）：
 *   DATABASE_URL='（Neon の接続文字列）' pnpm bgm:upload lobby ~/bgm/Velvet-Five.mp3 "Velvet Five"
 */
import { readFile } from "node:fs/promises";
import { BgmLibrary, isBgmScene } from "../bgm.ts";
import { migrate } from "../store/migrate.ts";
import { DEFAULT_DATABASE_URL, PostgresStore } from "../store/postgres.ts";

const [scene, file, title] = process.argv.slice(2);
if (!isBgmScene(scene) || !file || !title) {
  console.error('使い方：pnpm bgm:upload <lobby|match> <mp3のファイル> "<曲名>"');
  process.exit(1);
}
const data = new Uint8Array(await readFile(file));
const url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
await migrate(url); // BGMの表がまだなければ作る
const store = new PostgresStore(url);
try {
  await new BgmLibrary(store).put(scene, title, data, new Date());
  console.log(`入れました：${scene}「${title}」（${(data.length / 1024 / 1024).toFixed(1)}MB）→ ${url === DEFAULT_DATABASE_URL ? "開発用DB" : "DATABASE_URL"}`);
} finally {
  await store.close();
}
