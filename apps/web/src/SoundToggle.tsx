import { bgm } from "./bgm.ts";
import { useBgmOn } from "./useBgm.ts";

/** BGMを出す・止めるボタン（ロビーと試合の右上） */
export function SoundToggle() {
  const on = useBgmOn();
  return (
    <button
      className="small sound-toggle"
      onClick={() => bgm.toggle()}
      title={on ? "BGMを止める" : "BGMを流す"}
      aria-label={on ? "BGMを止める" : "BGMを流す"}
      aria-pressed={on}
    >
      ♪
    </button>
  );
}
