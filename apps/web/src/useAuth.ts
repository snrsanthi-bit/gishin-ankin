/**
 * ログイン状態。サーバーの /api/me で確かめる（ログインの印はクッキーで、画面からは読めない）
 */
import { useCallback, useEffect, useState } from "react";
import type { LifeView, StandingView } from "@gishin-ankin/server/protocol";

export type AuthOptions = { dev: boolean; discord: boolean };
export type Me = { displayName: string };

export type AuthState =
  | { kind: "loading" }
  /**
   * playing：試合の途中（リロードしたあとなど）。画面は自動で試合に戻る。life：今の人生のお金。
   * standing：処分・棄権の待ち時間と、まだ見ていない知らせ。admin：運営の画面を開けるか
   */
  | { kind: "in"; me: Me; playing: boolean; life: LifeView | null; standing: StandingView | null; admin: boolean }
  | { kind: "out"; options: AuthOptions }
  | { kind: "offline" };

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { credentials: "same-origin", ...init });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // 本文がなくてもよい
  }
  return { status: res.status, body };
}

const postJson = (url: string, body: unknown) =>
  fetchJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const errorOf = (body: unknown, fallback: string) =>
  typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" ? body.error : fallback;

/** Discord から戻ってきたときの結果（/?login=failed など）。読んだら URL から消す */
function takeLoginResult(): string | null {
  const params = new URLSearchParams(location.search);
  const result = params.get("login");
  if (result === null) return null;
  params.delete("login");
  const rest = params.toString();
  history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  if (result === "cancelled") return "Discordでのログインをやめました";
  return "Discordでログインできませんでした。もう一度試してください";
}

// ページを開いたときに1回だけ読む（React の開発モードで2回呼ばれても困らないように、ここで読む）
const initialLoginResult = takeLoginResult();

export function useAuth() {
  const [state, setState] = useState<AuthState>({ kind: "loading" });
  const [error, setError] = useState<string | null>(initialLoginResult);

  const refresh = useCallback(async () => {
    try {
      const me = await fetchJson("/api/me");
      if (me.status === 200) {
        const body = me.body as { account: Me; playing?: boolean; life?: LifeView | null; standing?: StandingView | null; admin?: boolean };
        setState({
          kind: "in",
          me: body.account,
          playing: body.playing === true,
          life: body.life ?? null,
          standing: body.standing ?? null,
          admin: body.admin === true,
        });
        return;
      }
      const options = await fetchJson("/api/auth-options");
      setState({ kind: "out", options: options.body as AuthOptions });
    } catch {
      setState({ kind: "offline" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const loginDev = useCallback(
    async (name: string) => {
      setError(null);
      try {
        const r = await postJson("/auth/dev", { name });
        if (r.status !== 200) return setError(errorOf(r.body, "ログインできませんでした"));
        await refresh();
      } catch {
        setError("サーバーにつながりません");
      }
    },
    [refresh],
  );

  const logout = useCallback(async () => {
    try {
      await postJson("/auth/logout", {});
    } finally {
      await refresh();
    }
  }, [refresh]);

  /** 人生が終わったあと、新しい人生を始める */
  const startNewLife = useCallback(async () => {
    setError(null);
    try {
      const r = await postJson("/api/lives", {});
      if (r.status !== 200) setError(errorOf(r.body, "新しい人生を始められませんでした"));
    } catch {
      setError("サーバーにつながりません");
    }
    await refresh();
  }, [refresh]);

  /** ロビーでの売り買い（通販・鉱石）。できなければ理由を返す（できたら人生の状態を受け取った形に変える） */
  const trade = useCallback(
    async (url: string, body: unknown): Promise<string | null> => {
      try {
        const r = await postJson(url, body);
        if (r.status !== 200) return errorOf(r.body, "できませんでした");
        const life = (r.body as { life?: LifeView }).life;
        if (life) setState((s) => (s.kind === "in" ? { ...s, life } : s));
        return null;
      } catch {
        return "サーバーにつながりません";
      }
    },
    [],
  );

  const buyItem = useCallback((item: string) => trade("/api/items", { item }), [trade]);
  const buyOre = useCallback((kind: string) => trade("/api/ores/buy", { kind }), [trade]);
  const sellOre = useCallback((oreId: string) => trade("/api/ores/sell", { oreId }), [trade]);
  const sellOreKind = useCallback((kind: string) => trade("/api/ores/sell", { kind }), [trade]);

  /** 処分・棄権の知らせを見た */
  const noticesSeen = useCallback(async () => {
    setState((s) => (s.kind === "in" && s.standing ? { ...s, standing: { ...s.standing, notices: [] } } : s));
    try {
      await postJson("/api/standing/seen", {});
    } catch {
      // 次に開いたときにまた出るだけ
    }
  }, []);

  return { state, error, refresh, loginDev, logout, startNewLife, buyItem, buyOre, sellOre, sellOreKind, noticesSeen };
}
