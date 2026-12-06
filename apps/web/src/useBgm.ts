import { useEffect, useSyncExternalStore } from "react";
import { bgm, type BgmScene } from "./bgm.ts";

/** 今の場面の曲を流す */
export function useBgmScene(scene: BgmScene): void {
  useEffect(() => {
    bgm.setScene(scene);
  }, [scene]);
}

/** 音を出すか（ボタン用） */
export function useBgmOn(): boolean {
  return useSyncExternalStore(
    (fn) => bgm.subscribe(fn),
    () => bgm.settings.on,
    () => true,
  );
}
