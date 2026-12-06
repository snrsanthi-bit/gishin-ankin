import { useEffect, useSyncExternalStore } from "react";
import { bgm, type BgmScene } from "./bgm.ts";

/** 今の場面の曲を流す */
export function useBgmScene(scene: BgmScene): void {
  useEffect(() => {
    bgm.setScene(scene);
  }, [scene]);
}

/** 音量（0〜1。0 なら鳴らさない） */
export function useBgmVolume(): number {
  return useSyncExternalStore(
    (fn) => bgm.subscribe(fn),
    () => bgm.settings.volume,
    () => 0,
  );
}
