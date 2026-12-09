/**
 * 運営の画面（/admin）。運営だけが開ける（サーバーが ADMIN_DISCORD_IDS で確かめる）。
 * - 左：通報の事案の一覧（確認待ちが先。通報した人の人数）
 * - 右：事案の中身。その試合のチャット全体（伏せ字の前も）、通報された人の履歴と過去のチャット、判断
 * - 判断：違反なし／警告／重大な違反。待ち時間は空欄なら段階の初期値（決定事項10章）
 * - ゲーム内の嘘（「出す」と言って出さない）とチーミングは違反ではない。賞賛は判断に使わない
 */
import { useCallback, useEffect, useState } from "react";
import type { CaseDetail, ChatLine, ReportCase } from "@gishin-ankin/server/protocol";
import { seatLabel, waitText } from "./format.ts";

type Decision = "none" | "warning" | "serious";

async function getJson<T>(url: string, key: string): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin" });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : "読めませんでした");
  return body[key] as T;
}

const time = (iso: string) =>
  new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function AdminPage({ admin }: { admin: boolean }) {
  const [cases, setCases] = useState<ReportCase[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ matchId: string; accountId: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setCases(await getJson<ReportCase[]>("/api/admin/cases", "cases"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "読めませんでした");
    }
  }, []);

  useEffect(() => {
    if (admin) void load();
  }, [admin, load]);

  if (!admin) {
    return (
      <main className="screen center">
        <p className="lead">このページは開けません</p>
        <a className="button" href="/">
          戻る
        </a>
      </main>
    );
  }

  const open = cases?.filter((c) => c.status === "open") ?? [];
  const done = cases?.filter((c) => c.status === "resolved") ?? [];
  const item = (c: ReportCase) => {
    const active = selected?.matchId === c.matchId && selected.accountId === c.accountId;
    return (
      <li key={`${c.matchId}/${c.accountId}`}>
        <button className={`admin-case${active ? " active" : ""}`} onClick={() => setSelected({ matchId: c.matchId, accountId: c.accountId })}>
          <span className="admin-case-name">{c.name}</span>
          <span className="admin-case-meta">
            {c.reporters}人から ・ {time(c.lastAt)}
          </span>
          {c.decision && <span className="admin-case-decision">{c.decision}</span>}
        </button>
      </li>
    );
  };

  return (
    <main className="admin">
      <header className="admin-head">
        <h1>運営の画面</h1>
        <button className="small" onClick={() => void load()}>
          読み直す
        </button>
        <a className="button small" href="/">
          ゲームへ戻る
        </a>
      </header>
      {error && <p className="error-text">{error}</p>}
      <div className="admin-body">
        <nav className="admin-list" aria-label="通報の一覧">
          <h2>確認待ち（{open.length}）</h2>
          {cases && open.length === 0 && <p className="hint">確認待ちの通報はありません</p>}
          <ul>{open.map(item)}</ul>
          {done.length > 0 && (
            <>
              <h2>対応済み</h2>
              <ul>{done.map(item)}</ul>
            </>
          )}
        </nav>
        <section className="admin-detail">
          {selected ? (
            <CasePanel key={`${selected.matchId}/${selected.accountId}`} {...selected} onDecided={() => void load()} />
          ) : (
            <p className="hint">左の一覧から通報を選んでください。ゲーム内の嘘とチーミングは違反ではありません。賞賛は判断に使いません。</p>
          )}
        </section>
      </div>
    </main>
  );
}

function CasePanel(props: { matchId: string; accountId: string; onDecided: () => void }) {
  const [c, setCase] = useState<CaseDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wait, setWait] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setCase(await getJson<CaseDetail>(`/api/admin/case?match=${encodeURIComponent(props.matchId)}&account=${encodeURIComponent(props.accountId)}`, "case"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "読めませんでした");
    }
  }, [props.matchId, props.accountId]);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (decision: Decision) => {
    const minutes = wait.trim() === "" ? null : Number(wait);
    if (minutes !== null && (!Number.isFinite(minutes) || minutes < 0)) return setError("待ち時間は0以上の分で入れてください");
    if (decision !== "none" && minutes !== null && minutes >= 24 * 60 && !confirm(`${waitText(minutes)}の待ち時間をつけます。よいですか？`)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/decide", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ matchId: props.matchId, accountId: props.accountId, decision, waitMinutes: minutes, note }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(body.error ?? "判断を記録できませんでした");
      await load();
      props.onDecided();
    } finally {
      setBusy(false);
    }
  };

  if (!c) return <p className="hint">{error ?? "読んでいます…"}</p>;
  const t = c.target;
  const st = t.standing;
  const open = c.reports.some((r) => r.status === "open");
  const targetSeat = c.seats.find((s) => s.reported)?.seat;

  return (
    <div className="admin-case-panel">
      <h2>
        {t.name}（{targetSeat === undefined ? "席不明" : seatLabel(targetSeat)}）
      </h2>
      <p className="hint">
        試合 {c.matchId.slice(0, 8)} ・ {c.matchKind === "real" ? "本番" : c.matchKind === "practice" ? "練習" : "チュートリアル"} ・ {time(c.startedAt)}
        {" ・ "}席：
        {c.seats.map((s) => `${seatLabel(s.seat)} ${s.name ?? "Bot"}${s.resident ? "（住人）" : ""}`).join("、")}
      </p>

      <h3>通報（{c.reports.length}人）</h3>
      <ul className="admin-reports">
        {c.reports.map((r, i) => (
          <li key={i}>
            {r.from} ・ {time(r.at)} ・ {r.status === "open" ? "確認待ち" : r.decision}
          </li>
        ))}
      </ul>

      <h3>この試合のチャット</h3>
      <Chat lines={c.chat} highlight={targetSeat} />

      <h3>{t.name}の履歴</h3>
      <dl className="admin-standing">
        <dt>警告の段階</dt>
        <dd>
          {st.warningLevel}
          {st.warningFloor > 0 && `（重大な違反で、${st.warningFloor}より下がらない）`}
        </dd>
        <dt>棄権の段階</dt>
        <dd>{st.forfeitLevel}</dd>
        <dt>待ち時間</dt>
        <dd>{st.blockedUntil ? `${time(st.blockedUntil)}まで（${st.blockedReason === "forfeit" ? "棄権" : "処分"}）` : "なし"}</dd>
        <dt>受けた賞賛</dt>
        <dd>{t.praises}（判断には使わない）</dd>
        <dt>人生</dt>
        <dd>
          {t.lives.length}回目
          {t.lives.length > 0 && `（今の人生は${t.lives.at(-1)?.matches ?? 0}試合。${t.lives.filter((l) => l.endedAt).length}回終わっている）`}
        </dd>
      </dl>
      {st.sanctions.length > 0 && (
        <ul className="admin-reports">
          {st.sanctions.map((x) => (
            <li key={x.id}>
              {time(x.at)} ・ {x.kind === "forfeit" ? "棄権" : x.kind === "serious" ? "重大な違反" : "警告"}（段階{x.level}
              {x.waitMinutes > 0 && `、${waitText(x.waitMinutes)}`}）{x.note && ` ・ ${x.note}`}
            </li>
          ))}
        </ul>
      )}

      <details>
        <summary>{t.name}の最近のチャット（{t.recentChat.length}件）</summary>
        <Chat lines={t.recentChat} showMatch />
      </details>

      <h3>判断</h3>
      {open ? (
        <div className="admin-decide">
          <label>
            待ち時間（分）
            <input value={wait} onChange={(e) => setWait(e.target.value)} placeholder="空欄なら段階の初期値" inputMode="numeric" />
          </label>
          <label>
            本人に見せる理由
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="例：暴言" />
          </label>
          <div className="quick">
            <button disabled={busy} onClick={() => void decide("none")}>
              違反なし
            </button>
            <button className="primary" disabled={busy} onClick={() => void decide("warning")}>
              警告
            </button>
            <button className="danger" disabled={busy} onClick={() => void decide("serious")}>
              重大な違反
            </button>
          </div>
          <p className="hint">警告の待ち時間の初期値：1段階目は注意だけ、2段階目1時間、3段階目1日、4段階目から7日。違反のない日が30日続くと1段階下がる（重大な違反は下がらない）</p>
        </div>
      ) : (
        <p className="hint">対応済みです</p>
      )}
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

function Chat({ lines, highlight, showMatch }: { lines: ChatLine[]; highlight?: number | undefined; showMatch?: boolean }) {
  if (lines.length === 0) return <p className="hint">チャットはありません（保存期間を過ぎたか、話していない）</p>;
  return (
    <ol className="admin-chat">
      {lines.map((m, i) => (
        <li key={i} className={m.seat === highlight ? "mark" : undefined}>
          <span className="admin-chat-who">
            {showMatch ? `${m.matchId.slice(0, 8)} ` : ""}
            {seatLabel(m.seat)} {m.name ?? "Bot"}
          </span>
          <span className="admin-chat-time">{time(m.at)}</span>
          <span className="admin-chat-text">{m.text}</span>
          {m.original && <span className="admin-chat-original">伏せ字の前：{m.original}</span>}
        </li>
      ))}
    </ol>
  );
}
