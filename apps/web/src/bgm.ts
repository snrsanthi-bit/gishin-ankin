/**
 * BGM（ロビーと試合）。曲は公開のリポジトリに置けないので、サーバーのDBにある（pnpm bgm:upload で入れる）。
 * ログインした人にだけ、鍵で XOR した形で届くので、ここで戻してから鳴らす（サーバーの bgm.ts）。
 *
 * - ループ用に作られた曲なので、Web Audio で継ぎ目なくくり返す（audio 要素の loop だと、mp3 の頭と終わりに小さな無音が入る）
 * - ブラウザは、ページを触るまで音を出させてくれない。最初にどこかを押したときに鳴り始める
 * - 場面が変わったら、ゆっくり入れ替える。曲がない場面では、静かにする
 * - 音を出すか・音量は、このブラウザに覚えておく（最初は音を出す）
 */

export type BgmScene = "lobby" | "match" | null;

/** 場面ごとの曲の取り先。サーバーに曲が入っていない場面は、静かにする */
const TRACKS: Record<Exclude<BgmScene, null>, string | null> = {
  lobby: "/api/bgm/lobby",
  match: "/api/bgm/match",
};

const FADE_SEC = 1.2;
const STORAGE_KEY = "gishin-ankin:bgm";

type Settings = { on: boolean; volume: number };

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<Settings>;
      return { on: v.on !== false, volume: typeof v.volume === "number" ? Math.min(1, Math.max(0, v.volume)) : 0.4 };
    }
  } catch {
    // 読めなければ最初の設定で
  }
  return { on: true, volume: 0.4 };
}

class Bgm {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private current: { url: string; source: AudioBufferSourceNode; gain: GainNode } | null = null;
  private buffers = new Map<string, Promise<AudioBuffer>>();
  private scene: BgmScene = null;
  private unlocked = false;
  settings: Settings = loadSettings();
  private listeners = new Set<() => void>();

  constructor() {
    if (typeof window === "undefined") return;
    // 最初にページを触ったときに、音を出せるようにする
    const unlock = () => {
      this.unlocked = true;
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
      void this.apply();
    };
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setScene(scene: BgmScene): void {
    if (scene === this.scene) return;
    this.scene = scene;
    void this.apply();
  }

  toggle(): void {
    this.update({ on: !this.settings.on });
  }

  setVolume(volume: number): void {
    this.update({ volume: Math.min(1, Math.max(0, volume)) });
  }

  private update(patch: Partial<Settings>): void {
    this.settings = { ...this.settings, ...patch };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch {
      // 覚えられなくても鳴らすことはできる
    }
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(this.settings.volume, this.ctx.currentTime, 0.05);
    for (const fn of this.listeners) fn();
    void this.apply();
  }

  private context(): AudioContext | null {
    if (!this.ctx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.settings.volume;
      this.master.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  private load(ctx: AudioContext, url: string): Promise<AudioBuffer> {
    let p = this.buffers.get(url);
    if (!p) {
      p = fetch(url, { credentials: "same-origin" })
        .then(async (r) => {
          if (!r.ok) throw new Error(`BGMを読めません（${r.status}）`);
          const key = Uint8Array.from(atob(r.headers.get("x-bgm-key") ?? ""), (c) => c.charCodeAt(0));
          const data = new Uint8Array(await r.arrayBuffer());
          if (key.length > 0) for (let i = 0; i < data.length; i++) data[i] = (data[i] ?? 0) ^ (key[i % key.length] ?? 0);
          return data.buffer;
        })
        .then((data) => ctx.decodeAudioData(data));
      p.catch(() => this.buffers.delete(url));
      this.buffers.set(url, p);
    }
    return p;
  }

  /** 今の場面と設定に合わせて、曲を入れ替える */
  private async apply(): Promise<void> {
    const want = this.settings.on && this.unlocked && this.scene ? TRACKS[this.scene] : null;
    if (this.current?.url === want) return;
    const ctx = want ? this.context() : this.ctx;
    if (!ctx) return;
    if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);

    // 今の曲をゆっくり消す
    const old = this.current;
    this.current = null;
    if (old) {
      old.gain.gain.setTargetAtTime(0, ctx.currentTime, FADE_SEC / 3);
      old.source.stop(ctx.currentTime + FADE_SEC);
    }
    if (!want || !this.master) return;

    let buffer: AudioBuffer;
    try {
      buffer = await this.load(ctx, want);
    } catch {
      return; // 読めなければ静かなまま
    }
    // 読んでいる間に場面や設定が変わっていたら、やめる
    const still = this.settings.on && this.scene ? TRACKS[this.scene] : null;
    if (still !== want || this.current) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.gain.setTargetAtTime(1, ctx.currentTime, FADE_SEC / 3);
    source.connect(gain).connect(this.master);
    source.start();
    this.current = { url: want, source, gain };
  }
}

export const bgm = new Bgm();
