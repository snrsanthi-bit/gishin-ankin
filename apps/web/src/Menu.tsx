/**
 * 右上のメニュー（☰）。普段は畳んでおき、遊び方・BGMの音量・ログアウトをまとめる
 * （UI規則：常に出しておく情報は最低限にする）
 */
import { useEffect, useRef, useState } from "react";
import { bgm } from "./bgm.ts";
import { Help } from "./Help.tsx";
import { useBgmVolume } from "./useBgm.ts";

export function Menu({ name, onLogout, admin }: { name?: string; onLogout?: () => void; admin?: boolean }) {
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const volume = useBgmVolume();
  const ref = useRef<HTMLDivElement>(null);

  // 外を押す・Esc で閉じる
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const percent = Math.round(volume * 100);
  return (
    <div className="menu" ref={ref}>
      <button
        className="small menu-button"
        aria-label="メニュー"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        ☰
      </button>
      {open && (
        <div className="menu-panel" role="menu">
          {name && <p className="menu-name">{name}</p>}
          <label className="menu-volume">
            <span>
              BGM <span className="menu-value">{percent === 0 ? "なし" : `${percent}%`}</span>
            </span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={percent}
              onChange={(e) => bgm.setVolume(Number(e.target.value) / 100)}
              aria-label="BGMの音量"
            />
          </label>
          <button
            role="menuitem"
            onClick={() => {
              setHelp(true);
              setOpen(false);
            }}
          >
            遊び方・規約・クレジット
          </button>
          {admin && (
            <a role="menuitem" className="button" href="/admin">
              運営の画面
            </a>
          )}
          {onLogout && (
            <button role="menuitem" onClick={onLogout}>
              ログアウト
            </button>
          )}
        </div>
      )}
      {help && <Help onClose={() => setHelp(false)} />}
    </div>
  );
}
