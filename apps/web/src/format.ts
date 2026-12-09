/** 画面表示用の小さな計算。React に依存しないのでテストしやすい */

/** 円 → 「12.5万」のような表示 */
export function man(yen: number): string {
  const v = yen / 10000;
  if (Number.isInteger(v)) return `${v}万`;
  return `${v.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}万`;
}

/** 席番号（0から）→ 「P1」 */
export const seatLabel = (seat: number): string => `P${seat + 1}`;

/** 自分を先頭に、時計回り（席番号の順）に並べる */
export function clockwise<T extends { seat: number }>(seats: readonly T[], mySeat: number): T[] {
  const n = seats.length;
  return [...seats].sort((a, b) => ((a.seat - mySeat + n) % n) - ((b.seat - mySeat + n) % n));
}

/** 締め切りまでの残り秒（切り上げ、0未満にしない） */
export function remainingSec(deadline: number | null, serverNow: number): number | null {
  if (deadline === null) return null;
  return Math.max(0, Math.ceil((deadline - serverNow) / 1000));
}

/** 入力欄の文字列を出資額にする。読めなければ null */
export function parseAmount(text: string, max: number): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n <= max ? n : null;
}

/** 実質の増減の表示（+147万 / −23万） */
export function signedMan(v: number): string {
  return v >= 0 ? `+${v}万` : `−${-v}万`;
}

/** 席ごとの形。色だけに頼らず、形でも見分けられるようにする（UI規則 8） */
export const SEAT_SHAPES = ["●", "▲", "■", "◆"] as const;
export const seatShape = (seat: number): string => SEAT_SHAPES[seat % SEAT_SHAPES.length] ?? "●";

/** 試合の元手（参加費のうち、試合内の所持金になる分）。サーバーの設定（stake）と同じ値 */
export const STAKE = 100;

/** 参加費の内訳：元手と上乗せ分（端数の割引は差し引いたあと） */
export function feeBreakdown(nextFee: number): { stake: number; surcharge: number } {
  return { stake: Math.min(STAKE, nextFee), surcharge: Math.max(0, nextFee - STAKE) };
}

/** 次の試合に入るときに借りる額（現金で足りない分） */
export const borrowFor = (nextFee: number, cash: number): number => Math.max(0, nextFee - cash);

/**
 * 窓の外の空（UI規則：ロビー「借金の重さを窓の外の空で見せる」）
 * 借入の上限に対して、どれだけ借りているかで4段階：0 昼・1 夕方・2 日暮れ・3 夜
 */
export type SkyStage = 0 | 1 | 2 | 3;
export function skyStage(debt: number, borrowingCap: number): SkyStage {
  if (debt <= 0) return 0;
  if (borrowingCap <= 0) return 3;
  const r = debt / borrowingCap;
  if (r < 1 / 3) return 1;
  if (r < 2 / 3) return 2;
  return 3;
}

/** 経過時間の表示（0:35、12:05） */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** 待ち時間（分）を「10分」「2時間」「3日」のように。0なら空 */
export function waitText(minutes: number): string {
  if (minutes <= 0) return "";
  if (minutes < 60) return `${Math.ceil(minutes)}分`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return `${hours}時間`;
  return `${Math.ceil(hours / 24)}日`;
}

/** 今から until（ISO）までの残りを「あと12分」のように。過ぎていれば null */
export function waitLeft(until: string | null, now: number): string | null {
  if (!until) return null;
  const ms = Date.parse(until) - now;
  return ms > 0 ? `あと${waitText(ms / 60_000)}` : null;
}
