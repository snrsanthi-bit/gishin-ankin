/**
 * ログイン状態。サーバーの /api/me で確かめる（ログインの印はクッキーで、画面からは読めない）
 */
import { useCallback, useEffect, useState } from "react";

export type AuthOptions = { dev: boolean; discord: boolean };
export type Me = { displayName: string };

export type AuthState =
  | { kind: "loading" }
  | { kind: "in"; me: Me }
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

export function useAuth() {
  const [state, setState] = useState<AuthState>({ kind: "loading" });
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const me = await fetchJson("/api/me");
      if (me.status === 200) {
        setState({ kind: "in", me: (me.body as { account: Me }).account });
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

  return { state, error, refresh, loginDev, logout };
}
