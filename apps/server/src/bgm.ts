/**
 * BGMの配信。曲は公開のリポジトリに置けない（なぐもりずの音楽室の利用規約：二次配布の禁止）ので、DBに入れておく。
 *
 * - ログインした人にだけ渡す
 * - そのままでは再生できない形にして渡す（毎回ちがう鍵で XOR し、鍵はヘッダーで送る。画面の中で戻して鳴らす）。
 *   ブラウザに届く以上、本気で取り出そうとする人は防げないが、「保存すればそのまま mp3」にはしない
 *   （規約の「利用者が音声ファイルに簡単にアクセス・コピーできる使い方」を避ける）
 * - 一度読んだ曲は、サーバーのメモリに持っておく
 */
import { randomBytes } from "node:crypto";
import type { Store } from "./store/types.ts";

export const BGM_SCENES = ["lobby", "match"] as const;
export type BgmScene = (typeof BGM_SCENES)[number];
export const isBgmScene = (v: unknown): v is BgmScene => typeof v === "string" && (BGM_SCENES as readonly string[]).includes(v);

const KEY_BYTES = 32;

export class BgmLibrary {
  private readonly store: Store;
  private readonly cache = new Map<string, Promise<Uint8Array | null>>();

  constructor(store: Store) {
    this.store = store;
  }

  private load(scene: BgmScene): Promise<Uint8Array | null> {
    let p = this.cache.get(scene);
    if (!p) {
      p = this.store.tx((tx) => tx.getBgm(scene)).then((t) => t?.data ?? null);
      // 曲がまだ入っていなければ覚えない（入れたあと、再起動しなくても鳴るように）
      p.then((d) => d === null && this.cache.delete(scene)).catch(() => this.cache.delete(scene));
      this.cache.set(scene, p);
    }
    return p;
  }

  /** 渡す形：鍵と、鍵で XOR したデータ。曲がなければ null */
  async scrambled(scene: BgmScene): Promise<{ key: Uint8Array; data: Uint8Array } | null> {
    const data = await this.load(scene);
    if (!data) return null;
    const key = randomBytes(KEY_BYTES);
    return { key, data: xor(data, key) };
  }

  /** 曲を入れ替える（pnpm bgm:upload から） */
  async put(scene: BgmScene, title: string, data: Uint8Array, now: Date): Promise<void> {
    await this.store.tx((tx) => tx.putBgm(scene, title, data, now));
    this.cache.delete(scene);
  }
}

export function xor(data: Uint8Array, key: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = (data[i] ?? 0) ^ (key[i % key.length] ?? 0);
  return out;
}
