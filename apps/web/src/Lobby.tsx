/**
 * ロビー（試合と試合の間）：プレイヤーの部屋、参加と待機の帯、人生終了。試合結果のお金の欄もここに置く
 */
import { useEffect, useRef, useState } from "react";
import { Menu } from "./Menu.tsx";
import type {
  LifeView,
  ProfileView,
  QueueView,
  RecordDetailView,
  RecordSummaryView,
  SettlementView,
  StandingNotice,
  StandingView,
  TrajectoryView,
} from "@gishin-ankin/server/protocol";
import { borrowFor, elapsed, feeBreakdown, man, seatLabel, signedMan, skyStage, waitLeft, waitText, type SkyStage } from "./format.ts";
import type { Me } from "./useAuth.ts";
import type { Status } from "./useGame.ts";
import { PHOTO_ROOM, PLACEHOLDER_ROOM, ownedItems, type ItemId, type SpotDef, type SpotId } from "./roomArt.ts";

/** マッチングの待機の様子（試合を探している間） */
export type Search = { joined: number; players: number } | null;

/**
 * ロビー＝プレイヤーの部屋（UI規則：ロビー）。
 * - 部屋は画面いっぱいに切り抜く。家具の当たり判定とテロップは絵と同じ座標で持つ
 * - 常に出すのは、上のお金の表示と、下の参加の欄だけ。家具の名前は触れたときだけ出す
 * - 試合を探している間も、部屋はそのまま触れる（下の欄が待機の帯になる）
 */
export function Lobby(props: {
  me: Me;
  life: LifeView | null;
  status: Status;
  search: Search;
  queue: QueueView | null;
  error: string | null;
  onStart: () => void;
  /** チュートリアルを始める */
  onTutorial: () => void;
  onCancel: () => void;
  onPractice: () => void;
  onLogout: () => void;
  /** 通販で買う。買えなければ理由を返す */
  onBuy: (item: string) => Promise<string | null>;
  /** 鉱石を買う・売る。できなければ理由を返す */
  onBuyOre: (kind: string) => Promise<string | null>;
  onSellOre: (oreId: string) => Promise<string | null>;
  onSellOreKind: (kind: string) => Promise<string | null>;
  /** 処分・棄権の待ち時間と知らせ */
  standing?: StandingView | null;
  /** 運営の画面を開けるか（メニューに入口を出す） */
  admin?: boolean;
  /** 知らせを見た */
  onNoticesSeen?: () => void;
}) {
  const { life } = props;
  const blocked = useWaitLeft(props.standing?.blockedUntil ?? null);
  const searching = props.status !== "idle";
  const sky = life ? skyStage(life.debt, life.borrowingCap) : 0;
  const [open, setOpen] = useState<SpotId | null>(null);
  // 棚に触れたときのテロップに、持っている鉱石を今売ったときの損益を添える（UI規則）
  const oreGain = life && life.ores.length > 0 ? life.ores.reduce((sum, o) => sum + o.sell - o.paid, 0) : null;
  return (
    <main className="room-viewport">
      <Room
        sky={sky}
        items={life?.items ?? []}
        oreKinds={[...new Set(life?.ores.map((o) => o.kind) ?? [])]}
        shelfNote={oreGain === null ? undefined : signedMan(oreGain)}
        onDoor={searching || life?.tutorial || blocked ? undefined : props.onStart}
        onOpen={(id) => {
          if (id === "pc" || id === "shelf" || id === "mirror" || id === "ledger") setOpen(id);
        }}
      />
      {open === "pc" && life && <Shop life={life} onBuy={props.onBuy} onClose={() => setOpen(null)} />}
      {open === "mirror" && <Profile onClose={() => setOpen(null)} />}
      {open === "ledger" && <Ledger onClose={() => setOpen(null)} />}
      {open === "shelf" && life && (
        <OreMarket
          life={life}
          onBuy={props.onBuyOre}
          onSell={props.onSellOre}
          onSellKind={props.onSellOreKind}
          onClose={() => setOpen(null)}
        />
      )}
      <TopHud me={props.me} life={life} onLogout={props.onLogout} admin={props.admin === true} />
      {props.standing && props.standing.notices.length > 0 && (
        <NoticeDialog notices={props.standing.notices} onClose={() => props.onNoticesSeen?.()} />
      )}
      {life?.tutorial ? (
        <TutorialBar stage={life.tutorial} searching={searching} error={props.error} onStart={props.onTutorial} />
      ) : (
        <JoinBar
          life={life}
          searching={searching}
          search={props.search}
          queue={props.queue}
          error={props.error}
          onStart={props.onStart}
          onCancel={props.onCancel}
          onPractice={props.onPractice}
          blocked={blocked === null ? null : { left: blocked, reason: props.standing?.blockedReason ?? null }}
        />
      )}
    </main>
  );
}

/** 待ち時間の残り（1秒ごとに数え直す）。待ち時間がなければ null */
function useWaitLeft(until: string | null): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [until]);
  return waitLeft(until, now);
}

/** 処分・棄権の知らせ（まだ見ていないもの）。閉じたら見たことにする */
function NoticeDialog({ notices, onClose }: { notices: StandingNotice[]; onClose: () => void }) {
  return (
    <div className="overlay">
      <div className="invite notice" role="dialog" aria-label="運営からのお知らせ">
        <p className="invite-title">お知らせ</p>
        <ul className="notice-list">
          {notices.map((n, i) => (
            <li key={i}>{noticeText(n)}</li>
          ))}
        </ul>
        <div className="quick">
          <button className="primary" onClick={onClose}>
            わかった
          </button>
        </div>
      </div>
    </div>
  );
}

function noticeText(n: StandingNotice): string {
  const wait = waitText(n.waitMinutes);
  if (n.kind === "forfeit") {
    return wait
      ? `棄権が続いたため（${n.level}回目）、${wait}は試合を探せません。棄権のない日が7日続くと1段階戻ります。`
      : "本番の試合で3ゲーム続けて、締め切りまでに何も入力しなかったので、棄権として記録しました。続くと、試合を探せない待ち時間がつきます。";
  }
  const what = n.kind === "serious" ? "重大な違反として、運営から警告を受けました" : "運営から警告を受けました";
  const why = n.note ? `理由：${n.note}。` : "";
  return `${what}（段階${n.level}）。${why}${wait ? `${wait}は試合を探せません。` : "次に違反があると、待ち時間がつきます。"}`;
}

/**
 * チュートリアルの案内（新しい人生の最初）。試合を終えたら、パソコンで鏡を買うまで本番には入れない。
 * スキップはない（人生が終わるたびにやり直すことも、人生終了の重みの一部。チュートリアル設計）
 */
function TutorialBar(props: { stage: "match" | "mirror"; searching: boolean; error: string | null; onStart: () => void }) {
  return (
    <footer className="room-bar tutorial-bar">
      {props.stage === "match" ? (
        <>
          <span className="tutorial-text">
            新しい人生が始まりました。まずはチュートリアルの試合で、遊び方を覚えましょう（参加費100万。結果は人生のお金に入ります）。
          </span>
          <button className="primary" disabled={props.searching} onClick={props.onStart}>
            チュートリアルを始める
          </button>
        </>
      ) : (
        <span className="tutorial-text">
          試合の結果が人生のお金に入りました。最後に、部屋のパソコン（通販）で鏡を買いましょう。鏡には、今の人生の記録が映ります。
        </span>
      )}
      {props.error && <span className="error-text">{props.error}</span>}
    </footer>
  );
}

/** 上：何日目・安全／危険・所持金・借金・借入の上限 */
function TopHud({ me, life, onLogout, admin }: { me: Me; life: LifeView | null; onLogout: () => void; admin: boolean }) {
  const debtRatio = life && life.borrowingCap > 0 ? Math.min(1, life.debt / life.borrowingCap) : 0;
  return (
    <header className="room-hud">
      <div className="hud-pill">
        <span className="hud-logo">疑心暗金</span>
        {life && <span className="hud-day">{life.matchesPlayed + 1}日目</span>}
        {life && (
          <span className={life.danger ? "hud-state danger" : "hud-state safe"}>{life.danger ? "危険" : "安全"}</span>
        )}
      </div>
      <div className="hud-right">
        {life && (
          <div className="hud-pill hud-money" aria-label="所持金と借金">
            <span>
              所持金 <strong>{life.cash}万</strong>
            </span>
            <span>
              借金 <strong className={life.debt > 0 ? "debt" : ""}>{life.debt}万</strong>
            </span>
            <span
              className="hud-gauge"
              title={`借入 ${life.debt}万 ／ 上限 ${life.borrowingCap}万`}
              aria-hidden="true"
            >
              <span style={{ width: `${debtRatio * 100}%` }} />
            </span>
            <span className="hud-limit">上限 {life.borrowingCap}万</span>
            {life.interestAccYen > 0 && (
              <span className="hud-limit" title="1万円に達すると借金に加わります">
                利息の端数 {man(life.interestAccYen)}円
              </span>
            )}
          </div>
        )}
        <Menu name={me.displayName} onLogout={onLogout} admin={admin} />
      </div>
    </header>
  );
}

/** 下：次の参加費と「参加する」。押したあとは待機の帯になる。借りるときだけ確認する */
function JoinBar(props: {
  life: LifeView | null;
  searching: boolean;
  search: Search;
  queue: QueueView | null;
  error: string | null;
  onStart: () => void;
  onCancel: () => void;
  onPractice: () => void;
  /** 処分・棄権の待ち時間中なら、残りと理由 */
  blocked: { left: string; reason: "warning" | "forfeit" | null } | null;
}) {
  const { life, searching } = props;
  const [confirming, setConfirming] = useState(false);
  const since = useRef<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  if (searching && since.current === null) since.current = Date.now();
  if (!searching && since.current !== null) since.current = null;
  useEffect(() => {
    if (!searching) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [searching]);

  if (!life) return null;
  const borrow = borrowFor(life.nextFee, life.cash);
  const fee = feeBreakdown(life.nextFee);

  return (
    <footer className="room-bar">
      {props.error && <p className="room-error">{props.error}</p>}
      <div className="bar-panel">
        {searching ? (
          <>
            <div className="bar-text">
              <span className="bar-label">
                {props.queue?.inviting ? "4人そろいました。ほかの人の返事を待っています" : "対戦相手を探しています"}
              </span>
              <span className="bar-sub">人がそろわなければ、空いた席に住人が座ります</span>
              <span className="bar-search">
                <span className="chairs" aria-label={`${props.search?.joined ?? 1}/${props.search?.players ?? 4}人`}>
                  {Array.from({ length: props.search?.players ?? 4 }, (_, i) => (
                    <span key={i} className={i < (props.search?.joined ?? 1) ? "chair taken" : "chair"} />
                  ))}
                </span>
                <span className="bar-elapsed">{elapsed(now - (since.current ?? now))}</span>
              </span>
            </div>
            {props.queue?.canPractice && (
              <button onClick={props.onPractice} title="待っている間、Botと練習できます（お金は動きません）。本番の順番はそのままです">
                練習試合で遊ぶ
              </button>
            )}
            <button onClick={props.onCancel}>やめる</button>
          </>
        ) : confirming ? (
          <>
            <div className="bar-text">
              <span className="bar-label">参加費 {life.nextFee}万のうち、{borrow}万を借りて入ります</span>
              <span className="bar-sub">
                借金 {life.debt}万 → {life.debt + borrow}万（試合ごとに利息がつきます）
              </span>
            </div>
            <button onClick={() => setConfirming(false)}>やめる</button>
            <button
              className="primary"
              onClick={() => {
                setConfirming(false);
                props.onStart();
              }}
            >
              借りて入る
            </button>
          </>
        ) : (
          <>
            <div className="bar-text">
              <span className="bar-label">次の参加費</span>
              <span className="bar-fee" title={`元手 ${fee.stake}万${fee.surcharge > 0 ? ` ＋ 上乗せ分 ${fee.surcharge}万` : ""}`}>
                {life.nextFee}万
              </span>
              {borrow > 0 && <span className="bar-sub borrow">うち{borrow}万を借ります</span>}
            </div>
            {props.blocked ? (
              <span className="bar-blocked" role="status">
                {props.blocked.reason === "forfeit" ? "棄権が続いたため" : "運営の判断により"}、{props.blocked.left}は試合を探せません
              </span>
            ) : (
              <button className="primary big" onClick={() => (borrow > 0 ? setConfirming(true) : props.onStart())}>
                参加する
              </button>
            )}
            <button className="rank" disabled title="準備中">
              ランクマッチ <span className="soon">準備中</span>
            </button>
          </>
        )}
      </div>
      <p className="bar-note">参加費は、4人そろって試合が始まったときに払います</p>
    </footer>
  );
}

/** 上の表示（所持金など）の高さ。テロップがこれより下に出るようにする（画面の px） */
const HUD_BOTTOM_PX = 64;
/** テロップの高さ（画面の px） */
const TELOP_PX = 40;

/**
 * 絵が画面にどう切り抜かれているか（中央基準で画面いっぱい）。
 * scale：絵の1単位が画面の何 px か。top：画面の上端が、絵のどこ（絵の座標）にあたるか
 */
function useSliceFit(width: number, height: number): { scale: number; top: number } {
  const measure = () => {
    if (typeof window === "undefined") return { scale: 1, top: 0 };
    const scale = Math.max(window.innerWidth / width, window.innerHeight / height);
    return { scale, top: (height - window.innerHeight / scale) / 2 };
  };
  const [fit, setFit] = useState(measure);
  useEffect(() => {
    const onResize = () => setFit(measure());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [width, height]);
  return fit;
}

/** 一度読み込めた画像（試合から戻ったときに、また待たないように） */
const loadedImages = new Set<string>();

/**
 * 部屋の絵の読み込み：loading＝読んでいる／ready＝読めた／missing＝置いていない（開発中など）。
 * 読んでいる間は仮の絵を出さない（一瞬だけ仮の部屋が見えて、すぐ差し替わるのを避ける）
 */
function useImageState(src: string): "loading" | "ready" | "missing" {
  const [state, setState] = useState<"loading" | "ready" | "missing">(() => (loadedImages.has(src) ? "ready" : "loading"));
  useEffect(() => {
    if (loadedImages.has(src)) return setState("ready");
    const img = new Image();
    img.onload = () => {
      loadedImages.add(src);
      setState("ready");
    };
    img.onerror = () => setState("missing");
    img.src = src;
    return () => {
      img.onload = null;
      img.onerror = null;
    };
  }, [src]);
  return state;
}

/**
 * 部屋。絵・当たり判定・テロップを1つのSVGにまとめ、同じ座標で持つ。
 * 画面いっぱいに切り抜く（中央基準）ので、画面の形が変わっても当たり判定とテロップは家具からずれない。
 * 画像（public/room/）があれば重ねて出し、なければコードで描いた仮の絵にする
 */
function Room({
  sky,
  items,
  oreKinds,
  shelfNote,
  onDoor,
  onOpen,
}: {
  sky: SkyStage;
  items: readonly string[];
  oreKinds: readonly string[];
  /** 棚のテロップに添える損益 */
  shelfNote: string | undefined;
  onDoor: (() => void) | undefined;
  /** 扉以外の家具を開く */
  onOpen: (id: SpotId) => void;
}) {
  const [armed, setArmed] = useState<SpotId | null>(null);
  const lastPointer = useRef<string>("mouse");
  const image = useImageState(PHOTO_ROOM.base);
  const photo = image === "ready";
  const owned = ownedItems(typeof location === "undefined" ? "" : location.search, items, oreKinds);
  const art = photo ? PHOTO_ROOM : PLACEHOLDER_ROOM;
  const night = sky >= 2;
  // テロップは画面の大きさに関係なく同じ大きさにし、上の表示と重ならない高さに下げる
  const fit = useSliceFit(art.width, art.height);
  const telopH = TELOP_PX / fit.scale;
  const telopW = 800 / fit.scale;
  const minTelopBottom = fit.top + (HUD_BOTTOM_PX + TELOP_PX + 8) / fit.scale;

  // 持ち物の当たり判定は、持っているときだけ。扉は、探している間は押せない
  const spots = art.spots
    .filter((s) => !s.item || owned.has(s.item))
    .map((s) =>
      s.id === "door" && !onDoor
        ? { ...s, label: "扉：試合を探しています", soon: true }
        : s.id === "shelf" && shelfNote
          ? { ...s, label: `${s.label} ${shelfNote}` }
          : s,
    );

  /** タッチは1回目で名前を出し、2回目で開く。マウス・キーボードはすぐ開く */
  const activate = (spot: SpotDef, viaKey = false) => {
    if (!viaKey && lastPointer.current === "touch" && armed !== spot.id) {
      setArmed(spot.id);
      return;
    }
    setArmed(spot.soon ? spot.id : null);
    if (spot.soon) return;
    if (spot.id === "door") onDoor?.();
    else onOpen(spot.id);
  };

  // 絵を読んでいる間は、部屋も家具の名前も出さない（暗い背景だけ）。読めたらふわっと出す
  if (image === "loading") return null;

  return (
    <svg
      className={`room sky-${sky}${night ? " night" : ""}${photo ? " photo" : ""}`}
      viewBox={`0 0 ${art.width} ${art.height}`}
      preserveAspectRatio="xMidYMid slice"
      style={{ ["--telop-scale" as string]: String(fit.scale) }}
      onClick={() => setArmed(null)}
    >
      {photo ? <PhotoArt sky={sky} owned={owned} /> : <RoomArt />}
      {spots.map((s) => (
        <g
          key={s.id}
          className={armed === s.id ? "spot armed" : "spot"}
          role="button"
          tabIndex={0}
          aria-label={s.soon ? `${s.label}（準備中）` : s.label}
          onPointerDown={(e) => {
            lastPointer.current = e.pointerType;
          }}
          onClick={(e) => {
            e.stopPropagation();
            activate(s);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              activate(s, true);
            }
          }}
        >
          <polygon className="furniture-hit" points={s.points} />
          <foreignObject
            className="telop"
            x={s.telop[0] - telopW / 2}
            y={Math.max(s.telop[1], minTelopBottom) - telopH}
            width={telopW}
            height={telopH}
          >
            <div className="telop-box">
              <span className="telop-pill">
                {s.label}
                {s.soon && <span className="soon">準備中</span>}
              </span>
            </div>
          </foreignObject>
        </g>
      ))}
    </svg>
  );
}

/** 画像の部屋：空 → 土台 → 持っている物、の順に重ねる。日暮れ・夜は部屋を少し暗くし、明かりを足す */
function PhotoArt({ sky, owned }: { sky: SkyStage; owned: Set<ItemId> }) {
  const { width, height } = PHOTO_ROOM;
  return (
    <g aria-hidden="true">
      <defs>
        <radialGradient id="photo-lamp" cx="0.55" cy="0.55" r="0.6">
          <stop offset="0" stopColor="#ffcf8a" stopOpacity="0.22" />
          <stop offset="1" stopColor="#ffcf8a" stopOpacity="0" />
        </radialGradient>
      </defs>
      {PHOTO_ROOM.skies.map((src, i) => (
        <image key={i} className={i === sky ? "sky-img on" : "sky-img"} href={src} width={width} height={height} />
      ))}
      <image href={PHOTO_ROOM.base} width={width} height={height} />
      {PHOTO_ROOM.items
        .filter(([id]) => owned.has(id))
        .map(([id, src]) => (
          <image key={id} href={src} width={width} height={height} />
        ))}
      <rect className="room-shade" width={width} height={height} />
      <rect className="room-lamp" width={width} height={height} fill="url(#photo-lamp)" />
    </g>
  );
}

/** 仮の絵（あとで重ね絵に差し替える）。座標は 1600×900 */
function RoomArt() {
  return (
    <g className="room-art" aria-hidden="true">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="sky-top" />
          <stop offset="1" className="sky-bottom" />
        </linearGradient>
        <radialGradient id="lamp" cx="0.5" cy="0.35" r="0.6">
          <stop offset="0" stopColor="#ffd89a" stopOpacity="0.16" />
          <stop offset="1" stopColor="#ffd89a" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="sunlight" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff6dc" stopOpacity="0.16" />
          <stop offset="1" stopColor="#fff6dc" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* 壁と床 */}
      <rect className="wall" x="0" y="0" width="1600" height="690" />
      <rect className="floor" x="0" y="690" width="1600" height="210" />
      <rect className="baseboard" x="0" y="680" width="1600" height="12" />
      {/* 窓と外の空 */}
      <rect x="960" y="175" width="220" height="280" fill="url(#sky)" />
      <circle className="sun" cx="1120" cy="245" r="28" />
      <circle className="moon" cx="1020" cy="230" r="18" />
      <rect className="frame" x="960" y="175" width="220" height="280" fill="none" strokeWidth="12" />
      <line className="frame" x1="1070" y1="175" x2="1070" y2="455" strokeWidth="7" />
      <line className="frame" x1="960" y1="315" x2="1180" y2="315" strokeWidth="7" />
      <polygon className="sunlight" points="960,455 1180,455 1080,900 700,900" fill="url(#sunlight)" />
      {/* 扉 */}
      <rect className="door" x="230" y="240" width="210" height="450" rx="4" />
      <rect className="door-panel" x="256" y="268" width="158" height="165" rx="3" />
      <rect className="door-panel" x="256" y="462" width="158" height="200" rx="3" />
      <circle className="knob" cx="414" cy="478" r="9" />
      {/* 鏡（持ち物） */}
      <rect className="mirror-frame" x="500" y="262" width="100" height="298" rx="46" />
      <rect className="mirror-glass" x="512" y="274" width="76" height="274" rx="36" />
      {/* 机とパソコン */}
      <rect className="desk" x="640" y="560" width="300" height="20" rx="3" />
      <rect className="desk" x="654" y="580" width="15" height="110" />
      <rect className="desk" x="911" y="580" width="15" height="110" />
      <rect className="pc" x="700" y="425" width="160" height="108" rx="6" />
      <rect className="pc-screen" x="710" y="435" width="140" height="86" rx="3" />
      <rect className="pc" x="768" y="533" width="24" height="18" />
      <rect className="pc" x="740" y="550" width="80" height="10" rx="3" />
      {/* 棚（家に付いている設備） */}
      <rect className="shelf-back" x="1220" y="190" width="160" height="320" />
      <rect className="shelf" x="1210" y="190" width="180" height="12" />
      <rect className="shelf" x="1210" y="296" width="180" height="12" />
      <rect className="shelf" x="1210" y="402" width="180" height="12" />
      <rect className="shelf" x="1210" y="500" width="180" height="12" />
      {/* 夜の部屋の明かり */}
      <rect className="lamp-glow" x="0" y="0" width="1600" height="900" fill="url(#lamp)" />
    </g>
  );
}

/** 人生が終わった */
/**
 * 人生終了と、人生の軌跡（決定事項10章）。記録を消す前に1回だけ見せる。
 * 「新しい人生を始める」を押すと、この人生の記録（プロフィール・牌譜・持ち物）は見られなくなる
 */
export function LifeEnded(props: { life: LifeView; error: string | null; onNewLife: () => void; onLogout: () => void }) {
  const { life } = props;
  const { data: t } = useFetched<TrajectoryView>("/api/trajectory", "trajectory");
  const [sure, setSure] = useState(false);
  return (
    <main className="screen center life-ended">
      <h1 className="logo">人生終了</h1>
      <p className="lead">次の参加費を払えなくなりました</p>
      <dl className="life-detail">
        <dt>生き延びた日数</dt>
        <dd>{life.matchesPlayed}日</dd>
        <dt>最後の人生所持金</dt>
        <dd>{life.cash}万</dd>
        <dt>最後の借金</dt>
        <dd>{life.debt}万</dd>
        <dt>払えなかった参加費</dt>
        <dd>{life.nextFee}万</dd>
      </dl>
      {t && (
        <section className="trajectory" aria-label="人生の軌跡">
          <h2 className="trajectory-title">この人生の軌跡</h2>
          <NetWorthChart history={t.history} />
          <dl className="life-detail">
            <dt>最高の純資産</dt>
            <dd>{t.bestNetWorth}万</dd>
            <dt>試合で持ち帰った最高額</dt>
            <dd>{t.bestMoneyOut}万</dd>
            <dt>Draw</dt>
            <dd>{t.draws}回</dd>
            <dt>裏切られても信じた</dt>
            <dd>{t.keptFaith}回</dd>
          </dl>
          {t.achievements.some((a) => a.done) && (
            <ul className="achievements">
              {t.achievements
                .filter((a) => a.done)
                .map((a) => (
                  <li key={a.id} className="done">
                    ★ {a.name}
                  </li>
                ))}
            </ul>
          )}
          {t.items.length > 0 && <p className="hint">差し押さえられた物：{t.items.join("・")}（持っていた鉱石も）</p>}
        </section>
      )}
      {props.error && <p className="hint error-text">{props.error}</p>}
      {sure ? (
        <button className="primary big" onClick={props.onNewLife}>
          この人生の記録を消して、新しい人生を始める
        </button>
      ) : (
        <button className="primary big" onClick={() => setSure(true)}>
          新しい人生を始める
        </button>
      )}
      <button className="small" onClick={props.onLogout}>
        ログアウト
      </button>
    </main>
  );
}

/** 試合結果の画面に出す、試合後の処理の結果（利息・返済・次の参加費） */
export function SettlementPanel({ settlement }: { settlement: SettlementView | null }) {
  if (!settlement) return <p className="hint settlement">人生のお金を計算しています…</p>;
  const s = settlement;
  const borrow = borrowFor(s.nextFee, s.cash);
  return (
    <div className={s.lifeEnded ? "settlement ended" : "settlement"}>
      <dl className="life-detail">
        <dt>持ち帰り</dt>
        <dd>{s.moneyOut}万</dd>
        {s.interestAdded > 0 && (
          <>
            <dt>利息</dt>
            <dd className="bad">{signedMan(s.interestAdded)}</dd>
          </>
        )}
        {s.repaid > 0 && (
          <>
            <dt>返済</dt>
            <dd>{s.repaid}万</dd>
          </>
        )}
        <dt>人生所持金</dt>
        <dd>
          <strong>{s.cash}万</strong>
        </dd>
        {(s.debt > 0 || s.interestAdded > 0) && (
          <>
            <dt>借金</dt>
            <dd>{s.debt}万</dd>
          </>
        )}
        <dt>次の参加費</dt>
        <dd>
          {s.nextFee}万
          {(s.surcharge > 0 || s.discount > 0) && (
            <span className="muted">
              {" "}
              （上乗せ分 {s.surcharge}万{s.discount > 0 ? ` − 端数の割引 ${s.discount}万` : ""}）
            </span>
          )}
          {borrow > 0 && !s.lifeEnded && <span className="muted">　{borrow}万を借りて入ることになります</span>}
        </dd>
      </dl>
      {s.lifeEnded && <p className="life-ended-note">次の参加費を払えません。人生が終わりました</p>}
    </div>
  );
}

/**
 * パソコン：通販（決定事項6-1）。値段は決まっていて、現金でだけ買える。
 * 持ち物は売れず、担保にもならない「持っているだけの物」。人生が終わると差し押さえられる
 */
function Shop({ life, onBuy, onClose }: { life: LifeView; onBuy: (item: string) => Promise<string | null>; onClose: () => void }) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const buy = async (id: string) => {
    setBusy(true);
    setError(await onBuy(id));
    setBusy(false);
    setConfirming(null);
  };
  return (
    <div className="overlay" onClick={onClose}>
      <div className="shop" role="dialog" aria-label="通販" onClick={(e) => e.stopPropagation()}>
        <header className="shop-head">
          <span className="shop-title">通販</span>
          <span className="shop-cash">現金 {life.cash}万</span>
          <button className="small" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </header>
        <ul className="shop-list">
          {life.shop.map((d) => {
            const short = life.cash < d.price;
            return (
              <li key={d.id} className={d.owned ? "owned" : ""}>
                <span className="shop-name">{d.name}</span>
                <span className="shop-note">{d.note}</span>
                <span className="shop-price">{d.price}万</span>
                {d.owned ? (
                  <span className="shop-owned">持っている</span>
                ) : confirming === d.id ? (
                  <span className="shop-confirm">
                    <button className="primary small" disabled={busy} onClick={() => void buy(d.id)}>
                      買う（残り {life.cash - d.price}万）
                    </button>
                    <button className="small" disabled={busy} onClick={() => setConfirming(null)}>
                      やめる
                    </button>
                  </span>
                ) : (
                  <button
                    className="small"
                    disabled={short || busy}
                    title={short ? "現金が足りません（借りて買うことはできません）" : undefined}
                    onClick={() => {
                      setError(null);
                      setConfirming(d.id);
                    }}
                  >
                    買う
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {error && <p className="shop-error">{error}</p>}
        <p className="shop-foot">買った物は部屋に置かれます。売ることはできず、人生が終わると差し押さえられます。</p>
      </div>
    </div>
  );
}

/**
 * 棚：鉱石市場（決定事項6章）。取引の相場は、自分の試合が終わった時点の相場（次の試合に入るまで同じ）。
 * 買うと担保評価額（買値 × 担保率、買ったときに固定）のぶん借入の上限が上がる。現金でだけ買える。
 * 売った代金は、借金があれば先に返済に充てる。次の参加費を払えなくなる売却はできない
 */
function OreMarket({
  life,
  onBuy,
  onSell,
  onSellKind,
  onClose,
}: {
  life: LifeView;
  onBuy: (kind: string) => Promise<string | null>;
  onSell: (oreId: string) => Promise<string | null>;
  onSellKind: (kind: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<string | null>) => {
    setBusy(true);
    setError(await fn());
    setBusy(false);
    setConfirming(null);
  };
  const ask = (key: string) => {
    setError(null);
    setConfirming(key);
  };
  const nameOf = (kind: string) => life.market.find((m) => m.kind === kind)?.name ?? kind;
  const worth = life.ores.reduce((sum, o) => sum + o.sell, 0);
  const gain = life.ores.reduce((sum, o) => sum + o.sell - o.paid, 0);
  return (
    <div className="overlay" onClick={onClose}>
      <div className="shop ore-market" role="dialog" aria-label="鉱石市場" onClick={(e) => e.stopPropagation()}>
        <header className="shop-head">
          <span className="shop-title">棚：鉱石市場</span>
          <button className="small" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </header>
        <dl className="ore-summary">
          <div>
            <dt>手元の現金</dt>
            <dd>{life.cash}万</dd>
          </div>
          <div>
            <dt title="持っている鉱石の担保評価額の合計（買ったときに決まり、相場が動いても変わらない）">担保</dt>
            <dd className="gold">{life.collateral}万</dd>
          </div>
          <div>
            <dt title="基本の限度額 ＋ 担保">借入の上限</dt>
            <dd>{life.borrowingCap}万</dd>
          </div>
          <div>
            <dt title="持っている鉱石を今売ったときの合計と、買った値段からの損益">今売ると</dt>
            <dd>
              {worth}万 <span className="muted">（{signedMan(gain)}）</span>
            </dd>
          </div>
        </dl>
        <section className="ore-cards" aria-label="鉱石">
          {life.market.map((m) => {
            const mine = life.ores.filter((o) => o.kind === m.kind);
            const prev = m.history.length >= 2 ? m.history[m.history.length - 2] : undefined;
            const latest = m.history.at(-1);
            const change = prev !== undefined && latest !== undefined ? latest - prev : 0;
            const buyKey = `buy:${m.kind}`;
            const sellKey = `sell:${m.kind}`;
            const short = life.cash < m.buy;
            return (
              <article key={m.kind} className={`ore-card ${m.kind}`}>
                <header className="ore-card-head">
                  <OreIcon kind={m.kind} />
                  <h3>{m.name}</h3>
                  {change !== 0 && (
                    <span className={change > 0 ? "ore-change up" : "ore-change down"} title="前回の相場からの変化">
                      {change > 0 ? "▲" : "▼"}
                      {Math.abs(change)}万
                    </span>
                  )}
                </header>
                <div className="ore-price" title="あなたが取引できる相場（あなたの試合が終わった時点）">
                  <span className="ore-price-big">{m.price}万</span>
                  {prev !== undefined && <span className="muted">前回 {prev}万</span>}
                </div>
                <Sparkline values={m.history} label={`${m.name}の相場の推移`} />
                <p className="ore-traits">
                  担保率 {m.collateralBp / 100}%・買値は相場の{m.buyBp / 100}%・売値は{m.sellBp / 100}%・在庫 {m.stock}
                </p>
                <div className="ore-own">
                  <span className="muted">持っている数</span>
                  <span>
                    <strong>{mine.length}個</strong>
                    {mine.length > 0 && (
                      <span className="muted">
                        （担保 {mine.reduce((s, o) => s + o.collateral, 0)}万・損益{" "}
                        {signedMan(mine.reduce((s, o) => s + o.sell - o.paid, 0))}）
                      </span>
                    )}
                  </span>
                </div>
                {confirming === buyKey || confirming === sellKey ? (
                  <div className="ore-actions">
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() => void run(() => (confirming === buyKey ? onBuy(m.kind) : onSellKind(m.kind)))}
                    >
                      {confirming === buyKey ? `${m.buy}万で買う` : `${m.sell}万で売る`}
                    </button>
                    <button disabled={busy} onClick={() => setConfirming(null)}>
                      やめる
                    </button>
                  </div>
                ) : (
                  <div className="ore-actions">
                    <button
                      disabled={busy || mine.length === 0}
                      title={
                        mine.length === 0
                          ? "持っていません"
                          : `損の少ないものから1個売ります${life.debt > 0 ? "（代金は先に借金の返済に充てます）" : ""}`
                      }
                      onClick={() => ask(sellKey)}
                    >
                      売る {m.sell}万
                    </button>
                    <button
                      className="primary"
                      disabled={busy || short || m.stock === 0}
                      title={m.stock === 0 ? "在庫がありません" : short ? "現金が足りません（借りて買うことはできません）" : undefined}
                      onClick={() => ask(buyKey)}
                    >
                      買う {m.buy}万
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </section>
        {life.ores.length > 0 && (
          <details className="ore-list">
            <summary>持っている鉱石を1個ずつ見る</summary>
            <ul className="shop-list">
              {life.ores.map((o) => {
                const key = `one:${o.id}`;
                return (
                  <li key={o.id}>
                    <span className="shop-name">{nameOf(o.kind)}</span>
                    <span className="shop-note">
                      買値 {o.paid}万・担保 {o.collateral}万・損益 {signedMan(o.sell - o.paid)}
                    </span>
                    <span className="shop-price">{o.sell}万</span>
                    {confirming === key ? (
                      <span className="shop-confirm">
                        <button className="primary small" disabled={busy} onClick={() => void run(() => onSell(o.id))}>
                          売る
                        </button>
                        <button className="small" disabled={busy} onClick={() => setConfirming(null)}>
                          やめる
                        </button>
                      </span>
                    ) : (
                      <button className="small" disabled={busy} onClick={() => ask(key)}>
                        これを売る
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </details>
        )}
        {error && <p className="shop-error">{error}</p>}
        <p className="shop-foot">
          鉱石を持つと、担保のぶん借りられる額が増えます（借りた分は返す必要があります）。相場は本番の試合が終わるたびに動き、あなたが取引できるのは、あなたの試合が終わった時点の相場です。人生が終わると差し押さえられます。
        </p>
      </div>
    </div>
  );
}

/** 鉱石の絵（延べ棒）。色だけ種類ごとに変える */
function OreIcon({ kind }: { kind: string }) {
  const color: Record<string, [string, string, string]> = {
    copper: ["#B87352", "#4A2B1D", "#D99B78"],
    silver: ["#9CA3AF", "#374151", "#D1D5DB"],
    gold: ["#C9A45C", "#523E19", "#E6C98B"],
  };
  const [front, side, top] = color[kind] ?? color.gold ?? ["#888", "#444", "#aaa"];
  return (
    <svg className="ore-icon" viewBox="0 0 80 52" aria-hidden="true">
      <polygon points="10,16 52,16 62,40 4,40" fill={front} />
      <polygon points="52,16 68,12 76,34 62,40" fill={side} />
      <polygon points="10,16 28,12 68,12 52,16" fill={top} />
    </svg>
  );
}

/**
 * 相場の推移（1系列なので凡例なし。名前はカードの見出し）。点に触れると、その時の相場を出す。
 * 縦軸は最安〜最高に合わせる（変化を見やすくするため）。最安・最高は下に文字で出す
 */
function Sparkline({ values, label }: { values: number[]; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  if (values.length < 2) return <p className="ore-spark-empty muted">推移は、試合が終わるたびに増えていきます</p>;
  const W = 240;
  const H = 48;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const x = (i: number) => 4 + (i * (W - 8)) / (values.length - 1);
  const y = (v: number) => (hi === lo ? H / 2 : 6 + ((hi - v) * (H - 12)) / (hi - lo));
  const shown = hover === null ? values.at(-1) : values[hover];
  return (
    <figure className="ore-spark">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${label}：${values.join("、")}万`} onMouseLeave={() => setHover(null)}>
        <polyline points={values.map((v, i) => `${x(i)},${y(v)}`).join(" ")} />
        {values.map((v, i) => (
          <rect key={i} x={x(i) - W / values.length / 2} y={0} width={W / values.length} height={H} className="spark-hit" onMouseEnter={() => setHover(i)}>
            <title>{v}万</title>
          </rect>
        ))}
        <circle cx={x(hover ?? values.length - 1)} cy={y(values[hover ?? values.length - 1] ?? 0)} r={3} />
      </svg>
      <figcaption className="muted">
        <span>
          最安 {lo}万・最高 {hi}万
        </span>
        <span>{hover === null ? "今" : `${values.length - 1 - hover}回前`}：{shown}万</span>
      </figcaption>
    </figure>
  );
}

/** 本人だけが見る情報を読む（開いたときに1回）。失敗したら理由 */
function useFetched<T>(url: string | null, key: string): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    if (!url) return;
    let alive = true;
    setState({ data: null, error: null });
    fetch(url, { credentials: "same-origin" })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!alive) return;
        if (!res.ok) setState({ data: null, error: typeof body.error === "string" ? body.error : "読めませんでした" });
        else setState({ data: (body[key] ?? null) as T, error: null });
      })
      .catch(() => alive && setState({ data: null, error: "サーバーにつながりません" }));
    return () => {
      alive = false;
    };
  }, [url, key]);
  return state;
}

/** 鏡：プロフィール（決定事項10章）。本人だけが見る、今の人生の記録。人生が終わると消える */
function Profile({ onClose }: { onClose: () => void }) {
  const { data: p, error } = useFetched<ProfileView>("/api/profile", "profile");
  return (
    <div className="overlay" onClick={onClose}>
      <div className="shop profile" role="dialog" aria-label="プロフィール" onClick={(e) => e.stopPropagation()}>
        <header className="shop-head">
          <span className="shop-title">鏡</span>
          <button className="small" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </header>
        {error && <p className="shop-error">{error}</p>}
        {!p && !error && <p className="shop-foot">読んでいます…</p>}
        {p && (
          <>
            <dl className="profile-stats">
              <dt title="現金 ＋ 鉱石の時価 − 借金">純資産</dt>
              <dd>
                {p.netWorth}万 <span className="profile-rank">（{p.players}人中 {p.rank}位）</span>
              </dd>
              <dt>生き延びた日数</dt>
              <dd>{p.days}日</dd>
              <dt>最高の純資産</dt>
              <dd>{p.bestNetWorth}万</dd>
              <dt>試合で持ち帰った最高額</dt>
              <dd>{p.bestMoneyOut}万</dd>
              <dt>Draw</dt>
              <dd>{p.draws}回</dd>
              <dt title="全額を出したのに崩れたゲームの次も、全額を出した回数">裏切られても信じた</dt>
              <dd>{p.keptFaith}回</dd>
              <dt title="ほかのプレイヤーから受けた賞賛（人生が終わっても消えません）">受けた賞賛</dt>
              <dd>{p.praises}回</dd>
            </dl>
            <p className="shop-sub">実績</p>
            <ul className="achievements">
              {p.achievements.map((a) => (
                <li key={a.id} className={a.done ? "done" : ""}>
                  {a.done ? "★" : "☆"} {a.name}
                </li>
              ))}
            </ul>
          </>
        )}
        <p className="shop-foot">あなたにしか見えません。人生が終わると、すべて消えます。</p>
      </div>
    </div>
  );
}

/** 手帳：牌譜（決定事項7-1）。今の人生で終えた試合の一覧と、各ゲームで誰がいくら出したか */
function Ledger({ onClose }: { onClose: () => void }) {
  const { data: list, error } = useFetched<RecordSummaryView[]>("/api/records", "records");
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <div className="overlay" onClick={onClose}>
      <div className="shop ledger" role="dialog" aria-label="牌譜" onClick={(e) => e.stopPropagation()}>
        <header className="shop-head">
          {selected ? (
            <button className="small" onClick={() => setSelected(null)}>
              ← 一覧
            </button>
          ) : null}
          <span className="shop-title">手帳</span>
          <button className="small" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </header>
        {error && <p className="shop-error">{error}</p>}
        {selected ? (
          <RecordDetail matchId={selected} />
        ) : list && list.length === 0 ? (
          <p className="shop-foot">まだ試合の記録がありません。</p>
        ) : (
          <ul className="shop-list">
            {list?.map((r, i) => (
              <li key={r.matchId} className="ledger-row" onClick={() => setSelected(r.matchId)}>
                <span className="shop-name">{list.length - i}日目</span>
                <span className="shop-note">
                  {new Date(r.at).toLocaleString()}
                  {r.draw && "・Draw"}
                  {r.hanged && "・吊られた"}
                </span>
                <span className="shop-price">{r.moneyOut}万</span>
                <span className="shop-owned">{r.rank}位</span>
              </li>
            ))}
          </ul>
        )}
        <p className="shop-foot">席の番号は試合ごとに違い、誰だったかは分かりません。人生が終わると消えます。</p>
      </div>
    </div>
  );
}

function RecordDetail({ matchId }: { matchId: string }) {
  const { data: r, error } = useFetched<RecordDetailView>(`/api/records/${encodeURIComponent(matchId)}`, "record");
  if (error) return <p className="shop-error">{error}</p>;
  if (!r) return <p className="shop-foot">読んでいます…</p>;
  const seats = Array.from({ length: r.seats }, (_, i) => i);
  return (
    <table className="record ledger-record">
      <thead>
        <tr>
          <th />
          {seats.map((s) => (
            <th key={s} className={s === r.mySeat ? "me" : ""}>
              {seatLabel(s)}
              {s === r.mySeat && "（あなた）"}
            </th>
          ))}
          <th />
          <th>投票</th>
        </tr>
      </thead>
      <tbody>
        {r.contributions.map((row, gi) => {
          const vote = r.votes.find((v) => v.game === gi + 1);
          return (
            <tr key={gi}>
              <th>{gi + 1}</th>
              {row.map((c, si) => (
                <td key={si} className={`${si === r.mySeat ? "me" : ""} ${vote?.hangedSeat === si ? "hanged-cell" : ""}`}>
                  {c === null ? "✕" : c}
                </td>
              ))}
              <td>{r.allIn[gi] ? "●" : "×"}</td>
              <td className="vote-col">{vote ? (vote.hangedSeat === null ? "なし" : `🗳 ${seatLabel(vote.hangedSeat)}`) : ""}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * 純資産（現金 − 借金）の推移。1系列なので凡例は出さず、見出しで名前を出す。
 * 点に触れると、何日目にいくらだったかを出す。0の線を引く（借金のほうが多い日が分かるように）
 */
function NetWorthChart({ history }: { history: { at: string; netWorth: number }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  if (history.length === 0) return <p className="hint">試合の記録がありません。</p>;
  const W = 480;
  const H = 160;
  const pad = { l: 44, r: 12, t: 12, b: 22 };
  const values = history.map((h) => h.netWorth);
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values, 1);
  const x = (i: number) => pad.l + (history.length === 1 ? (W - pad.l - pad.r) / 2 : (i * (W - pad.l - pad.r)) / (history.length - 1));
  const y = (v: number) => pad.t + ((hi - v) * (H - pad.t - pad.b)) / (hi - lo);
  const points = history.map((h, i) => `${x(i)},${y(h.netWorth)}`).join(" ");
  const shown = hover === null ? null : history[hover];
  return (
    <figure className="networth">
      <figcaption>純資産の推移（現金 − 借金、万円）</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`純資産の推移：${values.join("、")}万`} onMouseLeave={() => setHover(null)}>
        <line className="nw-zero" x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} />
        <text className="nw-axis" x={pad.l - 6} y={y(hi) + 4} textAnchor="end">
          {hi}
        </text>
        <text className="nw-axis" x={pad.l - 6} y={y(0) + 4} textAnchor="end">
          0
        </text>
        {lo < 0 && (
          <text className="nw-axis" x={pad.l - 6} y={y(lo) + 4} textAnchor="end">
            {lo}
          </text>
        )}
        <text className="nw-axis" x={x(0)} y={H - 4} textAnchor="middle">
          1日目
        </text>
        {history.length > 1 && (
          <text className="nw-axis" x={x(history.length - 1)} y={H - 4} textAnchor="middle">
            {history.length}日目
          </text>
        )}
        <polyline className="nw-line" points={points} />
        {history.map((h, i) => (
          <g key={i} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0}>
            <rect className="nw-hit" x={x(i) - 12} y={pad.t} width={24} height={H - pad.t - pad.b} />
            <circle className={hover === i ? "nw-dot on" : "nw-dot"} cx={x(i)} cy={y(h.netWorth)} r={hover === i ? 5 : 3} />
          </g>
        ))}
      </svg>
      <p className="nw-tip" aria-live="polite">
        {shown && hover !== null ? `${hover + 1}日目：${shown.netWorth}万` : "\u00a0"}
      </p>
    </figure>
  );
}
