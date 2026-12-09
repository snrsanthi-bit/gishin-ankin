/**
 * 画面の配置は「claude/UI規則.md」に従う。
 * - 主役はチャット。真ん中に大きく置く。チャット欄には人間の言葉だけを流す
 * - 周りに4席（自分を下に、時計回り）、上に連続回数のランプと残り時間の輪、ゲームごとの●／×
 * - 出資の入力は下に固定。所持金確認など普段使わない操作はたたむ
 * - 状態は文字ではなく、形（封筒・ランプ・輪）で見せる。説明はカーソルを合わせたときだけ
 * 動き・音・カットインはまだ入れていない（次の作業）
 */
import { Help, type HelpTab } from "./Help.tsx";
import { Menu } from "./Menu.tsx";
import { useBgmScene } from "./useBgm.ts";
import { useEffect, useRef, useState } from "react";
import type { ChatMessage, ClientMessage, LifeView, QueueView, RoomView, SeatView, SettlementView, TutorialFocus } from "@gishin-ankin/server/protocol";
import { useGame, type Invite, type MoneyCheck, type Status } from "./useGame.ts";
import { useAuth, type AuthOptions } from "./useAuth.ts";
import { LifeEnded, Lobby, SettlementPanel } from "./Lobby.tsx";
import { AdminPage } from "./Admin.tsx";

/** 運営の画面（/admin）を開いているか。運営の画面では試合に自動で戻らない */
const onAdminPage = typeof location !== "undefined" && location.pathname === "/admin";
import { borrowFor, clockwise, man, parseAmount, remainingSec, seatLabel, seatShape, signedMan } from "./format.ts";

type MatchView = Extract<RoomView, { phase: "playing" | "finished" }>;
type Send = (m: ClientMessage) => void;

export function App() {
  const auth = useAuth();
  const g = useGame(() => void auth.refresh());
  const signedIn = auth.state.kind === "in";
  const { stop, start, settlement } = g;
  const { refresh } = auth;
  // ログインが切れたら、接続もやめる
  useEffect(() => {
    if (!signedIn) stop();
  }, [signedIn, stop]);

  // 試合の途中でリロードしたら、自動で試合に戻る（1回だけ。戻れなければタイトルのまま）
  const resumed = useRef(false);
  const playing = auth.state.kind === "in" && auth.state.playing;
  useEffect(() => {
    if (playing && !resumed.current && !onAdminPage) {
      resumed.current = true;
      start();
    }
  }, [playing, start]);

  // 試合後の処理の結果が届いたら、ロビーのお金も新しくしておく
  useEffect(() => {
    if (settlement) void refresh();
  }, [settlement, refresh]);

  // BGM：試合中は試合の曲、ロビー（待機中を含む）はロビーの曲。ログイン前と人生終了の画面は静かに
  const inMatch = g.view !== null && g.view.phase !== "waiting";
  const lifeEnded = auth.state.kind === "in" && auth.state.life?.status === "ended";
  useBgmScene(auth.state.kind !== "in" || (lifeEnded && !inMatch) ? null : inMatch ? "match" : "lobby");

  /** 試合や待機をやめてロビーへ戻る */
  const toLobby = () => {
    stop();
    void refresh();
  };

  switch (auth.state.kind) {
    case "loading":
      return <main className="screen center" />;
    case "offline":
      return <Offline onRetry={() => void auth.refresh()} />;
    case "out":
      return <Login options={auth.state.options} error={auth.error} onDevLogin={(name) => void auth.loginDev(name)} />;
  }
  if (onAdminPage) return <AdminPage admin={auth.state.admin} />;
  const me = auth.state.me;
  if (!g.view && auth.state.playing && g.status !== "idle") {
    return (
      <main className="screen center">
        <p className="lead">試合に戻っています…</p>
      </main>
    );
  }
  const life = auth.state.life;
  // 本番の誘いは、どの画面の上にも出す
  const inviteDialog =
    g.invite && life ? <InviteDialog invite={g.invite} life={life} offset={g.offset} onAnswer={g.answerInvite} /> : null;
  // 練習試合に途中参加を待っている間（次のゲームの受付が始まるまで）
  if (g.view?.phase === "waiting" && g.view.joiningNextGame) {
    return (
      <main className="screen center">
        <p className="lead">次のゲームから練習試合に参加します…</p>
        <button onClick={() => g.send({ type: "forfeit" })}>やめる</button>
        {inviteDialog}
      </main>
    );
  }
  // 試合を探している間（待機中）も、ロビー（部屋）のまま。下の欄が待機の帯になる
  if (!g.view || g.view.phase === "waiting") {
    if (life?.status === "ended") {
      return (
        <LifeEnded
          life={life}
          error={auth.error}
          onNewLife={() => void auth.startNewLife()}
          onLogout={() => void auth.logout()}
        />
      );
    }
    return (
      <>
        <Lobby
          me={me}
          life={life}
          status={g.status}
          search={g.view ? { joined: g.view.joined, players: g.view.players } : null}
          queue={g.queue}
          error={g.error}
          onStart={() => g.start()}
          onTutorial={() => g.start({ type: "tutorial" })}
          onCancel={toLobby}
          onPractice={() => g.send({ type: "practice" })}
          onLogout={() => void auth.logout()}
          onBuy={auth.buyItem}
          onBuyOre={auth.buyOre}
          onSellOre={auth.sellOre}
          onSellOreKind={auth.sellOreKind}
          standing={auth.state.standing}
          admin={auth.state.admin}
          onNoticesSeen={() => void auth.noticesSeen()}
        />
        {inviteDialog}
      </>
    );
  }
  return (
    <>
      <Table
        view={g.view}
        offset={g.offset}
        checks={g.checks}
        reacted={g.reacted}
        chat={g.chat}
        error={g.error}
        status={g.status}
        queue={g.queue}
        send={g.send}
        sendChat={g.sendChat}
        settlement={settlement}
        onLobby={toLobby}
      />
      {inviteDialog}
    </>
  );
}

/** 本番の誘い：「4人そろいました。本番の試合をしませんか？」。参加費と借入は人生のお金の状態から出す */
function InviteDialog(props: { invite: Invite; life: LifeView; offset: number; onAnswer: (accept: boolean) => void }) {
  const { invite, life } = props;
  const now = useServerNow(props.offset);
  const left = Math.max(0, Math.ceil((invite.deadline - now) / 1000));
  const borrow = borrowFor(life.nextFee, life.cash);
  return (
    <div className="overlay">
      <div className="invite" role="dialog" aria-label="本番の誘い">
        <p className="invite-title">4人そろいました。本番の試合をしませんか？</p>
        <p className="invite-fee">
          参加費 <strong>{life.nextFee}万</strong>
          {borrow > 0 && <span className="borrow">（うち{borrow}万を借ります）</span>}
        </p>
        <p className="hint">受けると練習試合を抜けて、すぐに本番が始まります。断ると本番の待ち行列から外れます（練習は続きます）</p>
        {invite.answered ? (
          <p className="lead">ほかの人の返事を待っています…（残り{left}秒）</p>
        ) : (
          <div className="quick">
            <button onClick={() => props.onAnswer(false)}>断る</button>
            <button className="primary" onClick={() => props.onAnswer(true)}>
              受ける（残り{left}秒）
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Login(props: { options: AuthOptions; error: string | null; onDevLogin: (name: string) => void }) {
  const [name, setName] = useState("");
  const { options } = props;
  return (
    <main className="screen center">
      <TitleLogo />
      <p className="lead">4人で出資額を決め合う心理戦</p>
      {options.discord && (
        <a className="button primary big" href="/auth/discord">
          Discordでログイン
        </a>
      )}
      {options.dev && (
        <form
          className="login-dev"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) props.onDevLogin(name);
          }}
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="名前"
            maxLength={20}
            autoFocus={!options.discord}
          />
          <button className={options.discord ? undefined : "primary"} type="submit" disabled={!name.trim()}>
            ログイン（開発用）
          </button>
        </form>
      )}
      {!options.dev && !options.discord && <p className="hint">ログインの準備中です</p>}
      {props.error && <p className="hint error-text">{props.error}</p>}
      <HelpLinks />
    </main>
  );
}

/** タイトルのロゴ（ログイン・つながらないときの画面） */
function TitleLogo() {
  return (
    <h1 className="title-logo">
      <img src="/logo.webp" alt="疑心暗金" width={780} height={267} />
    </h1>
  );
}

/** ログインの画面の下：遊び方・規約・クレジット */
function HelpLinks() {
  const [open, setOpen] = useState<HelpTab | null>(null);
  return (
    <>
      <nav className="help-links">
        <button className="link" onClick={() => setOpen("rules")}>
          遊び方
        </button>
        <button className="link" onClick={() => setOpen("terms")}>
          規約
        </button>
        <button className="link" onClick={() => setOpen("credits")}>
          クレジット
        </button>
      </nav>
      {open && <Help initial={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function Offline({ onRetry }: { onRetry: () => void }) {
  return (
    <main className="screen center">
      <TitleLogo />
      <p className="lead">サーバーにつながりません</p>
      <button onClick={onRetry}>もう一度</button>
    </main>
  );
}

/** 手元の時計をサーバーの時刻に合わせて進める */
function useServerNow(offset: number): number {
  const [now, setNow] = useState(() => Date.now() + offset);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() + offset), 200);
    return () => clearInterval(t);
  }, [offset]);
  return now;
}

function Table(props: {
  view: MatchView;
  offset: number;
  checks: MoneyCheck[];
  /** この試合で送った賞賛・通報（"praise:2" のような形） */
  reacted: string[];
  chat: ChatMessage[];
  error: string | null;
  status: Status;
  queue: QueueView | null;
  send: Send;
  sendChat: (text: string) => void;
  settlement: SettlementView | null;
  onLobby: () => void;
}) {
  const { view, send } = props;
  const practice = view.kind === "practice";
  const now = useServerNow(props.offset);
  const [, left, top, right] = clockwise(view.seats, view.you.seat);

  return (
    <main className="table">
      <header className="bar">
        <span className="logo small">疑心暗金</span>
        <GameMarks outcomes={view.outcomes} total={view.gamesPerMatch} current={view.game} finished={view.phase === "finished"} />
        <span className="bar-right">
          {props.status === "reconnecting" && <span className="badge warn">再接続中…</span>}
          {practice && (
            <>
              <span className="badge practice" title="練習試合ではお金も記録も動きません">
                練習試合
              </span>
              {props.queue?.queued ? (
                <span className="badge" title="4人そろったら、本番に誘います">
                  本番を待っています
                </span>
              ) : (
                <button className="small" onClick={() => send({ type: "join" })}>
                  本番を待つ
                </button>
              )}
              <button className="small" onClick={() => send({ type: "forfeit" })} title="練習試合なので、いつやめても何も起きません">
                やめる
              </button>
            </>
          )}
          <Menu />
        </span>
      </header>

      <div className="area-top">{top && <Seat seat={top} view={view} checks={props.checks} reacted={props.reacted} send={send} />}</div>
      <div className="area-left">{left && <Seat seat={left} view={view} checks={props.checks} reacted={props.reacted} send={send} />}</div>
      <div className="area-right">{right && <Seat seat={right} view={view} checks={props.checks} reacted={props.reacted} send={send} />}</div>

      <section className="area-center">
        <div className="center-head">
          <Lamps streak={view.streak} drawStreak={view.drawStreak} draw={view.finished?.draw ?? false} focus={tutFocus(view, "lamps")} />
          {view.poolYen > 0 && view.phase === "playing" && (
            <span className="pool" title="誰も出資しなかったゲームの罰がたまったもの。次に出資した人へ、出資額まで配られます">
              プール {man(view.poolYen)}
            </span>
          )}
          {view.phase === "playing" && view.stage !== "revealing" && view.kind !== "tutorial" && (
            <TimerRing deadline={view.deadline} thinkMs={view.thinkMs} now={now} voting={view.stage === "voting"} />
          )}
          {view.phase === "playing" && view.stage === "revealing" && <Tallying />}
        </div>
        <Chat messages={props.chat} mySeat={view.you.seat} onSend={props.sendChat} focus={tutFocus(view, "chat")} />
        <VoteBar view={view} send={send} now={now} />
        {view.tutorial && (
          <p className="tutorial-guide" role="status">
            <span className="tutorial-tag">チュートリアル</span>
            {view.tutorial.text}
          </p>
        )}
      </section>

      <section className="area-me">
        <MyArea view={view} send={send} settlement={props.settlement} onLobby={props.onLobby} />
        {props.error && <p className="toast">{props.error}</p>}
      </section>
    </main>
  );
}

/**
 * 賞賛・通報（試合中か結果発表中。1試合につき相手1人へ1回まで）。送ったことは相手に知らせない。
 * 通報は運営が目で確かめる。ゲーム内の嘘（「出す」と言って出さない）やチーミングは違反ではない
 */
function Reactions({ seat, reacted, send }: { seat: number; reacted: string[]; send: Send }) {
  const praised = reacted.includes(`praise:${seat}`);
  const reported = reacted.includes(`report:${seat}`);
  return (
    <>
      <button
        className={`icon-btn ${praised ? "done" : ""}`}
        disabled={praised}
        onClick={() => send({ type: "praise", seat })}
        title={praised ? "賞賛しました" : "賞賛する（いい振る舞いをたたえる。誰からかは相手に分かりません）"}
        aria-label={praised ? "賞賛しました" : "賞賛する"}
      >
        👏
      </button>
      {reported ? (
        <button className="icon-btn done" disabled title="通報しました" aria-label="通報しました">
          ⚑
        </button>
      ) : (
        <details className="fold report">
          <summary className="icon-btn" title="通報する" aria-label="通報する">
            ⚑
          </summary>
          <span className="report-confirm">
            <span className="hint">暴言や個人情報など、規約に反するチャットを運営に知らせます。ゲーム内の嘘やチーミングは違反ではありません。</span>
            <button className="small danger" onClick={() => send({ type: "report", seat })}>
              通報する
            </button>
          </span>
        </details>
      )}
    </>
  );
}

const HANGED_RULE =
  "投票で吊られた席。0円のときは分配を受け取れない。出資したときは普通どおり";

function HangedTag({ focus = "" }: { focus?: string }) {
  return (
    <span className={`hanged-tag${focus}`} title={HANGED_RULE}>
      吊
    </span>
  );
}

/** チュートリアルで「次に押すもの」。それ以外の強調は「案内が説明しているもの」 */
const TUTORIAL_ACTIONS: readonly TutorialFocus[] = ["allIn", "zero", "confirm", "check", "vote", "lobby"];

/**
 * チュートリアルで、案内が指している場所ならクラス名を返す（先頭に空白つき）。それ以外は ""。
 * 次に押すものは " tut-focus"（枠＋脈打つ光）、説明しているものは " tut-point"（点線の枠だけ）。
 * seat を渡したときは、その席を指しているときだけ（席の🔍・「吊る」）
 */
function tutFocus(view: MatchView, key: TutorialFocus, seat?: number): string {
  const t = view.tutorial;
  if (!t || !t.focus.includes(key)) return "";
  if (seat !== undefined && t.seat !== seat) return "";
  return TUTORIAL_ACTIONS.includes(key) ? " tut-focus" : " tut-point";
}

/**
 * 投票（決定事項3-3）。出資と投票は操作を分ける：
 * - 投票権が残っていれば「投票を提案」。提案が出ると、全員に15秒の賛成の受付がバーで出る（秒数は出さない）。
 *   2人目で打ち切らず最後まで待ち、賛成が2人以上なら投票イベントになる。賛成した人は投票権を失う
 * - 賛成の数・誰が提案したかは出さない（サーバーも送ってこない）。自分が賛成したかと、投票権が残っているかは本人にだけ見える
 * - 投票イベントの間は出資の操作が止まる（時計は止まらない）。席の「吊る」で票を入れ、吊られた席はそのゲームから罰が効く
 * チャットを読んでいる目線で気づけるよう、チャット欄のすぐ下（入力の上）に置く。
 * チャット欄には人間の言葉だけを流す（UI規則）ので、お知らせをチャットには混ぜない
 */
function VoteBar({ view, send, now }: { view: MatchView; send: Send; now: number }) {
  if (view.phase !== "playing" || view.you.forfeited) return null;
  const v = view.vote;
  const result =
    v.last && v.last.game === view.game + 1 ? (
      <span className="vote-result">
        {v.last.hangedSeat === null ? "投票：誰も吊られなかった" : <>投票：<SeatMark seat={v.last.hangedSeat} /> が吊られた</>}
      </span>
    ) : null;
  if (view.stage === "revealing") return result ? <div className="vote-bar">{result}</div> : null;
  if (v.open) {
    return (
      <div className={`vote-bar open ${v.myBallot === null ? "alert" : ""}${tutFocus(view, "voteBar")}`} title="2票以上集まった席が吊られる（同数なら誰も吊られない）。投票の間は票を変えられる。投票の間は出資できない">
        🗳 投票中：吊る席を選んでください{v.myBallot !== null && <>（<SeatMark seat={v.myBallot} /> に投票済み）</>}
      </div>
    );
  }
  // 1行にまとめる：結果・呼びかけ・ボタン。賛成の受付中は、行の下の縁を縮んでいくバーにする（秒数・賛成の数は出さない）
  const p = v.proposal;
  const left = p ? p.endsAt - now : 0;
  const ratio = p ? Math.max(0, Math.min(1, left / p.windowMs)) : 0;
  const tooLate = view.deadline !== null && view.deadline - now < v.cutoffMs;
  const call = p ? (p.mine ? "投票を提案しました" : "誰かが投票を提案しています") : null;
  return (
    <div className={`vote-bar ${p || result ? "alert" : ""} ${p ? "proposing" : ""}`}>
      {result}
      {call && <span className="vote-call">{call}</span>}
      {!v.right ? (
        <span className="muted" title="投票権は1試合に1回。もう使った">
          投票権なし
        </span>
      ) : p ? (
        <button
          className={`small ${v.mySupport ? "on" : ""}`}
          onClick={() => send({ type: "proposeVote", on: !v.mySupport })}
          title="時間内に2人以上が賛成すると投票が始まる。賛成した人は投票権を失う（1試合に1回）。もう一度押すと取り消し"
        >
          {v.mySupport ? "賛成した" : "賛成"}
        </button>
      ) : (
        <button
          className="small"
          disabled={v.proposed || tooLate}
          onClick={() => send({ type: "proposeVote", on: true })}
          title={
            v.proposed
              ? "提案は1ゲームに1回まで"
              : tooLate
                ? "残り時間が少ないので、このゲームでは提案できない"
                : "少しのあいだ賛成を受け付け、2人以上が賛成すると投票が始まる。賛成した人は投票権を失う（1試合に1回）"
          }
        >
          投票を提案
        </button>
      )}
      {p && (
        <span className={`proposal-track ${left <= 3000 ? "ending" : ""}`} aria-hidden="true">
          <span className="proposal-fill" style={{ width: `${ratio * 100}%` }} />
        </span>
      )}
    </div>
  );
}

/** ゲーム1〜10のマス：●＝全員が全額出資、×＝途切れた */
function GameMarks({ outcomes, total, current, finished }: { outcomes: boolean[]; total: number; current: number; finished: boolean }) {
  return (
    <ol className="marks" title="ゲームごとの結果（●＝全員が全額出資／×＝途切れた）">
      {Array.from({ length: total }, (_, i) => {
        const o = outcomes[i];
        const cls = o === undefined ? (i === current && !finished ? "mark now" : "mark") : o ? "mark ok" : "mark ng";
        return (
          <li key={i} className={cls} aria-label={`ゲーム${i + 1}`}>
            {o === undefined ? "" : o ? "●" : "×"}
          </li>
        );
      })}
    </ol>
  );
}

/** 連続回数：5つのランプ */
function Lamps({ streak, drawStreak, draw, focus = "" }: { streak: number; drawStreak: number; draw: boolean; focus?: string }) {
  return (
    <div className={`${draw ? "lamps draw" : "lamps"}${focus}`} title={`全員が全額出資した連続回数（${drawStreak}回でDraw）`}>
      {Array.from({ length: drawStreak }, (_, i) => (
        <span key={i} className={i < streak || draw ? "lamp on" : "lamp"} />
      ))}
    </div>
  );
}

/** 集計の間：封筒を開けて数えている。結果に関係なく毎回同じ見せ方 */
function Tallying() {
  return (
    <div className="tallying" title="集計中" aria-label="集計中">
      <span className="tally-env">✉</span>
      <span className="tally-dots">
        <span />
        <span />
        <span />
      </span>
    </div>
  );
}

/** 残り時間：縮んでいく輪 */
/** 残り時間の輪。投票イベントの間も時計は止まらないので、輪は1本のまま色だけ変える */
function TimerRing({ deadline, thinkMs, now, voting }: { deadline: number | null; thinkMs: number; now: number; voting: boolean }) {
  const left = remainingSec(deadline, now);
  if (left === null || deadline === null) return null;
  const ratio = Math.max(0, Math.min(1, (deadline - now) / thinkMs));
  const r = 18;
  const c = 2 * Math.PI * r;
  const cls = `ring${left <= 10 ? " urgent" : ""}${voting ? " voting" : ""}`;
  return (
    <svg className={cls} viewBox="0 0 44 44" width="44" height="44" aria-label={`${voting ? "投票中・" : ""}残り${left}秒`}>
      <title>{`${voting ? "投票中・" : ""}残り${left}秒`}</title>
      <circle cx="22" cy="22" r={r} className="ring-bg" />
      <circle cx="22" cy="22" r={r} className="ring-fg" strokeDasharray={c} strokeDashoffset={c * (1 - ratio)} />
    </svg>
  );
}

/** 席の印：色・形・P番号をまとめたもの。席とチャットで同じものを使う */
function SeatMark({ seat }: { seat: number }) {
  return (
    <span className={`seat-mark s${seat}`}>
      <span className="shape">{seatShape(seat)}</span>
      {seatLabel(seat)}
    </span>
  );
}

function seatState(s: SeatView, playing: boolean): { icon: string; label: string; cls: string } {
  if (s.forfeited) return { icon: "✕", label: "棄権", cls: "forfeited" };
  if (!s.connected) return { icon: "💤", label: "離席中", cls: "away" };
  if (playing && s.confirmed) return { icon: "✉", label: "確定済み", cls: "confirmed" };
  return { icon: "", label: playing ? "考え中" : "", cls: "" };
}

function Seat({
  seat,
  view,
  checks,
  reacted,
  send,
}: {
  seat: SeatView;
  view: MatchView;
  checks: MoneyCheck[];
  reacted: string[];
  send: Send;
}) {
  const state = seatState(seat, view.phase === "playing");
  const mine = checks.filter((c) => c.seat === seat.seat);
  // 確認は投票の間も使える。所持金確認（無料）と、前のゲームの出資額の確認（有料）はどちらか一方
  const canCheckNow = view.phase === "playing" && view.stage !== "revealing" && !view.you.forfeited && !seat.forfeited;
  // チュートリアルでは、確認する場面（案内が指している席）でだけ出す
  const canMoney = canCheckNow && view.you.moneyChecksLeft > 0 && (view.kind !== "tutorial" || tutFocus(view, "check", seat.seat) !== "");
  const lastPrice = view.you.lastCheck.nextPrice;
  const canLast = canCheckNow && lastPrice !== null && view.game >= 1;
  const bothOpen = view.you.moneyChecksLeft > 0 && view.you.lastCheck.bought === 0 && lastPrice !== null;
  // もう吊られた席には入れられない（2回吊っても効き目は同じなので、票が割れるだけになる）
  const canVote = view.phase === "playing" && view.vote.open && !view.you.forfeited && !seat.forfeited && !seat.hanged;
  const voted = view.vote.myBallot === seat.seat;
  return (
    <div className={`seat s${seat.seat} ${state.cls} ${seat.hanged ? "hanged" : ""}`} title={state.label}>
      <div className="seat-name">
        <SeatMark seat={seat.seat} />
        {seat.bot && (
          <span
            className="bot-tag"
            title={
              view.kind === "real"
                ? "住人（自分の人生を持つBot。本番なので、住人のお金も動く）"
                : view.kind === "tutorial"
                  ? "Bot（チュートリアルの相手）"
                  : "Bot（練習試合の相手）"
            }
          >
            Bot
          </span>
        )}
        {seat.hanged && <HangedTag />}
      </div>
      <div className="envelope" aria-label={state.label}>
        {state.icon}
      </div>
      {mine.map((c, i) =>
        c.kind === "money" ? (
          <div key={i} className="checked" title={`ゲーム${c.game + 1}開始時の所持金`}>
            {c.money}万
          </div>
        ) : (
          <div key={i} className="checked" title={`ゲーム${c.game + 1}に出した額`}>
            G{c.game + 1}の出資 {c.amount}万
          </div>
        ),
      )}
      {canVote && (
        <button
          className={`small vote-btn ${voted ? "on" : ""}${tutFocus(view, "vote", seat.seat)}`}
          onClick={() => send({ type: "vote", seat: seat.seat })}
          title="この席を吊る票を入れる（投票の間は変えられる）"
        >
          {voted ? "🗳 投票済み" : "🗳 吊る"}
        </button>
      )}
      <div className="seat-actions">
        {(canMoney || canLast) && (
          <details className="fold">
            <summary className={`icon-btn${tutFocus(view, "check", seat.seat)}`} title="確認する" aria-label="確認する">
              🔍
            </summary>
            {canMoney && (
              <button
                className={`small${tutFocus(view, "check", seat.seat)}`}
                onClick={() => send({ type: "checkMoney", seat: seat.seat })}
                title="この席の、このゲーム開始時の所持金を見る（無料）"
              >
                所持金を確認（無料・残り{view.you.moneyChecksLeft}回）
              </button>
            )}
            {canLast && (
              <button
                className="small"
                disabled={view.you.money < lastPrice}
                onClick={() => send({ type: "checkLast", seat: seat.seat })}
                title={`この席が、ゲーム${view.game}に出した額を見る（試合内のお金から${lastPrice}万払う）`}
              >
                前のゲームの出資額（{lastPrice}万）
              </button>
            )}
            {bothOpen && <div className="hint">どちらか一方だけ使えます</div>}
          </details>
        )}
        {!seat.bot && <Reactions seat={seat.seat} reacted={reacted} send={send} />}
      </div>
    </div>
  );
}

function Chat({ messages, mySeat, onSend, focus = "" }: { messages: ChatMessage[]; mySeat: number; onSend: (t: string) => void; focus?: string }) {
  const [text, setText] = useState("");
  const [unread, setUnread] = useState(false);
  const listRef = useRef<HTMLOListElement | null>(null);
  /** いちばん下を見ているか（読み返している最中は false） */
  const atBottom = useRef(true);
  const prevCount = useRef(0);

  const scrollToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    setUnread(false);
  };

  // 初回表示・入り直しで履歴をまとめて受け取ったとき・自分が送ったときは、いちばん下へ。
  // それ以外の新着は、いちばん下を見ているときだけ追いかける（読み返しの邪魔をしない）
  useEffect(() => {
    const added = messages.length - prevCount.current;
    const bulk = prevCount.current === 0 || added > 1 || added < 0;
    prevCount.current = messages.length;
    if (added === 0) return;
    const mine = messages.at(-1)?.seat === mySeat;
    if (bulk || mine || atBottom.current) scrollToBottom();
    else setUnread(true);
  }, [messages, mySeat]);

  const submit = () => {
    const t = text.trim();
    if (!t) return;
    onSend(t);
    setText("");
  };

  return (
    <div className="chat">
      <ol
        className="chat-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          if (atBottom.current) setUnread(false);
        }}
      >
        {messages.map((m, i) => {
          // LINEのように、自分の発言は右、ほかの人は左。席ごとの色と形の印で誰かが分かる。
          // 同じ人が続けて話したときは、印を最初の1回だけ出す
          const mine = m.seat === mySeat;
          const first = messages[i - 1]?.seat !== m.seat;
          return (
            <li key={m.id} className={`msg s${m.seat} ${mine ? "mine" : "other"} ${first ? "first" : "cont"}`}>
              {!mine && (
                <span className="avatar" aria-label={seatLabel(m.seat)} title={seatLabel(m.seat)}>
                  {first ? <SeatMark seat={m.seat} /> : null}
                </span>
              )}
              <span className="bubble">{m.text}</span>
            </li>
          );
        })}
      </ol>
      {unread && (
        <button className="unread" onClick={scrollToBottom}>
          ↓ 新しい発言
        </button>
      )}
      <div className={`chat-input${focus}`}>
        <input
          value={text}
          maxLength={200}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            // 日本語の変換を確定する Enter は IME に任せ、何もしない（送らない・止めない）。
            // Safari は確定の Enter で isComposing が false になることがあるので、keyCode 229 も見る
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            submit();
          }}
          placeholder="話しかける"
          aria-label="チャット"
        />
        <button onClick={submit} disabled={text.trim() === ""}>
          送る
        </button>
      </div>
    </div>
  );
}

function MyArea(props: { view: MatchView; send: Send; settlement: SettlementView | null; onLobby: () => void }) {
  const { view, send } = props;
  const l = view.last;
  return (
    <div className={`me-row s${view.you.seat}`}>
      <div className="me-seat">
        <div className="seat-name">
          <SeatMark seat={view.you.seat} />
          {view.isTop && view.phase === "playing" && (
            <span className={`crown${tutFocus(view, "crown")}`} title="あなたが1位です">
              ♛
            </span>
          )}
          {view.seats.find((x) => x.seat === view.you.seat)?.hanged && <HangedTag focus={tutFocus(view, "hanged")} />}
        </div>
        <div className={`me-money${tutFocus(view, "money") || tutFocus(view, "last")}`}>
          <div className="coins" title="あなたの試合内所持金">
            <span className="coin-icon">◎</span>
            <span className="money">{view.you.money}</span>
            <span className="unit">万</span>
          </div>
          {l && l.penaltyYen > 0 && (
            <div className="last" title="前のゲーム：誰も出資しなかったので、所持金の一部を払った">
              −{man(l.penaltyYen)}（誰も出資せず）
            </div>
          )}
          {l && l.penaltyYen === 0 && (
            <div className="last" title="前のゲーム：出資／分配／ボーナス（／プールから受け取った額）">
              −{l.contribution} ＋{man(l.distributionYen)} ＋{man(l.bonusYen)}
              {l.poolYen > 0 && <> ＋プール{man(l.poolYen)}</>}
            </div>
          )}
        </div>
      </div>
      {view.phase === "playing" && !view.you.forfeited && <ContributionForm key={view.game} view={view} send={send} />}
      {view.phase === "playing" && view.you.forfeited && <div className="note">棄権しました</div>}
      {view.finished && <Finished view={view} send={send} settlement={props.settlement} onLobby={props.onLobby} />}
    </div>
  );
}

function ContributionForm({ view, send }: { view: MatchView; send: Send }) {
  const money = view.you.money;
  const [text, setText] = useState(view.you.input === null ? "" : String(view.you.input));
  const amount = parseAmount(text, money);
  const confirmed = view.you.confirmed;
  // 集計中は締め切った後なので、入力も確定もできない。投票の間も出資の操作は止まる
  const closed = view.stage !== "accepting";
  const locked = confirmed || closed;

  const set = (v: number) => {
    setText(String(v));
    send({ type: "input", amount: v });
  };
  const onText = (t: string) => {
    setText(t);
    const a = parseAmount(t, money);
    if (a !== null) send({ type: "input", amount: a });
  };

  return (
    <div className="contribute">
      <div className="amount">
        <input
          inputMode="numeric"
          value={text}
          disabled={locked}
          onChange={(e) => onText(e.target.value)}
          placeholder="0"
          aria-label={`出資額（0〜${money}万）`}
          className={text !== "" && amount === null ? "invalid" : ""}
        />
        <span className="unit">/ {money}万</span>
      </div>
      <div className="quick">
        <button className={tutFocus(view, "zero").trim() || undefined} onClick={() => set(0)} disabled={locked}>
          0
        </button>
        <button onClick={() => set(Math.floor(money / 2))} disabled={locked}>
          半分
        </button>
        <button className={tutFocus(view, "allIn").trim() || undefined} onClick={() => set(money)} disabled={locked}>
          全額
        </button>
      </div>
      {closed ? (
        <button className="confirm done" disabled title={view.stage === "voting" ? "投票中" : "集計中"}>
          ✉
        </button>
      ) : confirmed ? (
        <button className="confirm done" onClick={() => send({ type: "confirm", confirmed: false })} title="確定を取り消す">
          ✉ 確定済み
        </button>
      ) : (
        <button
          className={`confirm primary${tutFocus(view, "confirm")}`}
          onClick={() => send({ type: "confirm", confirmed: true })}
          disabled={text !== "" && amount === null}
          title="締め切りまでは取り消せます。確定しなくても、締め切りの時点で入力している額が出資になります"
        >
          確定
        </button>
      )}
    </div>
  );
}

function Finished(props: { view: MatchView; send: Send; settlement: SettlementView | null; onLobby: () => void }) {
  const { view, send, settlement } = props;
  const [showRecord, setShowRecord] = useState(false);
  const f = view.finished;
  if (!f) return null;
  const ended = settlement?.lifeEnded === true;
  const practice = view.kind === "practice";
  return (
    <div className="finished">
      <div className="result">
        <span className="result-title">{f.draw ? "Draw" : "終了"}</span>
        <strong>{f.money}万</strong>
        <span>{f.rank}位</span>
        {!practice && <span title={`次の参加費 ${f.nextFee}万`}>実質 {signedMan(f.money - f.nextFee)}</span>}
      </div>
      {!practice && <SettlementPanel settlement={settlement} />}
      <div className="quick">
        <button onClick={() => setShowRecord((s) => !s)}>{showRecord ? "牌譜を閉じる" : "牌譜を見る"}</button>
        {practice ? (
          <span className="hint">次の練習試合がまもなく始まります</span>
        ) : view.kind === "tutorial" ? (
          <button className={`primary${tutFocus(view, "lobby")}`} onClick={props.onLobby} disabled={!settlement}>
            ロビーへ
          </button>
        ) : ended ? (
          <button className="primary" onClick={props.onLobby}>
            人生の結果へ
          </button>
        ) : (
          <>
            <button onClick={props.onLobby}>ロビーへ</button>
            <button className="primary" onClick={() => send({ type: "next" })} disabled={!settlement}>
              次の試合へ
            </button>
          </>
        )}
      </div>
      {showRecord && (
        <div className="overlay" onClick={() => setShowRecord(false)}>
          <table className="record" onClick={(e) => e.stopPropagation()}>
            <thead>
              <tr>
                <th />
                {view.seats.map((s) => (
                  <th key={s.seat} className={s.seat === view.you.seat ? "me" : ""}>
                    {seatLabel(s.seat)}
                  </th>
                ))}
                <th />
                <th title="投票が開かれたゲーム。吊られた席（票が割れたら「なし」）">投票</th>
              </tr>
            </thead>
            <tbody>
              {f.record.map((row, gi) => {
                const vote = f.votes.find((v) => v.game === gi + 1);
                return (
                  <tr key={gi}>
                    <th>{gi + 1}</th>
                    {row.map((c, si) => (
                      <td key={si} className={`${si === view.you.seat ? "me" : ""} ${vote?.hangedSeat === si ? "hanged-cell" : ""}`}>
                        {c === null ? "✕" : c}
                        {vote?.hangedSeat === si && <HangedTag />}
                      </td>
                    ))}
                    <td>{view.outcomes[gi] ? "●" : "×"}</td>
                    <td className="vote-col">
                      {vote ? vote.hangedSeat === null ? "なし" : <>🗳 {seatLabel(vote.hangedSeat)}</> : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
