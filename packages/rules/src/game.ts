/**
 * 1ゲームの計算と、1試合の進行（開発仕様 4章・6-3）。
 * 画面やサーバーに依存しない純粋な関数だけを置く。
 */
import { type RulesConfig, YEN_PER_MAN, BP } from "./config.ts";

export type Seat = {
  /** 試合内所持金（万円） */
  money: number;
  /** 連続で不在だったゲーム数 */
  absentStreak: number;
  /** 棄権済みか（以降の分配・Draw判定から外れる） */
  forfeited: boolean;
  /**
   * 投票で吊られたか（決定事項3-3）。吊られた席は、0円のときの取り分が減る。
   * 吊る前の記録にはない
   */
  hanged?: boolean;
};

export type MatchState = {
  seats: Seat[];
  /** 何ゲーム目まで終わったか */
  gamesPlayed: number;
  /** 全員が全額出資した連続回数 */
  streak: number;
  /** ボーナス原資の合計（円）。次回参加費の上乗せ分に使う */
  bonusTotalYen: number;
  /** 切り捨てた端数の積立（円）。次回参加費の割引に使う */
  remainderYen: number;
  /** 誰も出資しなかったときの罰がたまったプール（円）。試合が終わって残った分は運営に入る */
  poolYen: number;
  draw: boolean;
  finished: boolean;
};

/**
 * 1席分の入力。
 * - number：出資額（万円）。所持金を超える分・負の値は丸める
 * - null：締め切りまでに入力がなかった（不在を含む）→ 0円出資として扱う
 */
export type Contribution = number | null;

/**
 * none：誰も出資しなかった（罰）／solo：1人だけ出資／allIn：全員が全額出資／normal：それ以外。
 * few は、少人数なら返金していた頃（2026-12-04 の一時期）の記録にだけある
 */
export type GameKind = "none" | "solo" | "few" | "allIn" | "normal";

export type SeatResult = {
  contribution: number;
  /** 受け取った分配（円。表示用） */
  distributionYen: number;
  /** 受け取ったボーナス（円。表示用） */
  bonusYen: number;
  /** 誰も出資しなかったときに払った罰（円。表示用）。罰を入れる前の記録にはない */
  penaltyYen?: number;
  /** プールから受け取った額（円。表示用）。プールを入れる前の記録にはない */
  poolYen?: number;
  moneyBefore: number;
  moneyAfter: number;
};

export type GameResult = {
  kind: GameKind;
  totalContribution: number;
  seats: (SeatResult | null)[];
  streakAfter: number;
  draw: boolean;
};

export function newMatch(config: RulesConfig, players = 4): MatchState {
  return {
    seats: Array.from({ length: players }, () => ({ money: config.stake, absentStreak: 0, forfeited: false })),
    gamesPlayed: 0,
    streak: 0,
    bonusTotalYen: 0,
    remainderYen: 0,
    poolYen: 0,
    draw: false,
    finished: false,
  };
}

/** 円 → 万円（切り捨て）と、切り捨てた端数（円） */
function splitYen(yen: number): [man: number, remainderYen: number] {
  const man = Math.floor(yen / YEN_PER_MAN);
  return [man, yen - man * YEN_PER_MAN];
}

/**
 * 1ゲームを解決する。state は変更せず、新しい state と結果を返す。
 * 分け方（決定事項3章。公共財ゲーム）：
 * - 出資総額 S を、参加中（棄権していない）の全員で分け合う
 * - ボーナス：1人だけ出資なら β、全員が全額出資なら α＋γ、それ以外は α。原資 = 倍率 × S を出資比率で配る
 * - 誰も出資しなかったら、全員が所持金の idlePenaltyBp を払い、プールに入る
 * - プールは、次に出資した人へ出資比率で配る（1人あたり自分の出資額まで。残りは持ち越し）
 * - 吊られた席（決定事項3-3）は、0円のときの取り分が減る：出資した人が半数以下なら0、
 *   過半数なら出資した人の freeRiderShareBp 倍。浮いた分はほかの人で分ける。出資したときは今までどおり
 * 1万円未満は切り捨てて、端数の積立に入れる。
 */
export function resolveGame(
  config: RulesConfig,
  state: MatchState,
  inputs: Contribution[],
): { state: MatchState; result: GameResult } {
  if (state.finished) throw new Error("試合はすでに終了しています");
  if (inputs.length !== state.seats.length) throw new Error("入力の数が席の数と一致しません");

  const active = state.seats.map((s) => !s.forfeited);
  const n = active.filter(Boolean).length;
  if (n === 0) throw new Error("参加中の席がありません");

  const contributions = state.seats.map((s, i) => {
    if (!active[i]) return 0;
    const raw = inputs[i];
    if (raw === null || raw === undefined) return 0;
    return Math.max(0, Math.min(s.money, Math.floor(raw)));
  });

  const total = contributions.reduce((a, b) => a + b, 0);
  const contributors = contributions.filter((c) => c > 0).length;
  const allIn = state.seats.every((s, i) => !active[i] || (s.money >= 1 && contributions[i] === s.money));

  let kind: GameKind;
  let rateBp: number;
  if (contributors === 0) {
    kind = "none";
    rateBp = 0;
  } else if (contributors === 1) {
    kind = "solo";
    rateBp = config.betaBp;
  } else if (allIn) {
    kind = "allIn";
    rateBp = config.alphaBp + config.gammaBp;
  } else {
    kind = "normal";
    rateBp = config.alphaBp;
  }

  // 分け合う重み：ふつうは全員 BP。吊られた席が0円なら減らす（出資が半数以下なら0、過半数なら freeRiderShareBp）
  const few = contributors * 2 <= n;
  const weightOf = (i: number) => {
    const s = state.seats[i];
    if (!active[i] || !s) return 0;
    if (s.hanged && (contributions[i] ?? 0) === 0) return few ? 0 : config.freeRiderShareBp;
    return BP;
  };
  const totalWeight = state.seats.reduce((a, _, i) => a + weightOf(i), 0);
  let poolYen = state.poolYen;
  const poolOf = (c: number) => (total > 0 ? Math.min(c * YEN_PER_MAN, Math.floor((state.poolYen * c) / total)) : 0);

  let remainderYen = state.remainderYen;
  const seatResults: (SeatResult | null)[] = [];
  const seats: Seat[] = state.seats.map((s, i) => {
    if (!active[i]) {
      seatResults.push(null);
      return { ...s };
    }
    const c = contributions[i] ?? 0;
    let distributionYen = 0;
    let penaltyYen = 0;
    if (kind === "none") {
      penaltyYen = Math.floor((s.money * YEN_PER_MAN * config.idlePenaltyBp) / BP);
    } else {
      distributionYen = Math.floor((total * YEN_PER_MAN * weightOf(i)) / totalWeight);
    }
    const bonusYen = (c * rateBp * YEN_PER_MAN) / BP; // c は万円、rateBp/BP を掛けて円に
    const fromPool = poolOf(c);
    poolYen += penaltyYen - fromPool;
    const yen = (s.money - c) * YEN_PER_MAN + distributionYen + bonusYen + fromPool - penaltyYen;
    const [money, rem] = splitYen(yen);
    remainderYen += rem;
    const absent = inputs[i] === null || inputs[i] === undefined;
    const absentStreak = absent ? s.absentStreak + 1 : 0;
    seatResults.push({ contribution: c, distributionYen, bonusYen, penaltyYen, poolYen: fromPool, moneyBefore: s.money, moneyAfter: money });
    return { ...s, money, absentStreak, forfeited: absentStreak >= config.absentForfeitGames };
  });

  const bonusTotalYen = state.bonusTotalYen + (total * rateBp * YEN_PER_MAN) / BP;
  const streak = kind === "allIn" ? state.streak + 1 : 0;
  const gamesPlayed = state.gamesPlayed + 1;

  let draw = false;
  if (streak >= config.drawStreak) {
    draw = true;
    const idx = seats.map((s, i) => (s.forfeited ? -1 : i)).filter((i) => i >= 0);
    const sumYen = idx.reduce((a, i) => a + (seats[i]?.money ?? 0), 0) * YEN_PER_MAN;
    const avg = Math.floor(sumYen / idx.length / YEN_PER_MAN);
    // 平均化で切り捨てた分（全員分の合計）を積立へ
    remainderYen += sumYen - avg * YEN_PER_MAN * idx.length;
    for (const i of idx) {
      const seat = seats[i];
      if (seat) seat.money = avg;
    }
  }

  const finished = draw || gamesPlayed >= config.gamesPerMatch || seats.every((s) => s.forfeited);

  return {
    state: { seats, gamesPlayed, streak, bonusTotalYen, remainderYen, poolYen, draw, finished },
    result: { kind, totalContribution: total, seats: seatResults, streakAfter: streak, draw },
  };
}

/** 投票で吊る（決定事項3-3）。吊られた席は、次のゲームから0円のときの取り分が減る。何度吊っても効果は同じ */
export function hangSeat(state: MatchState, seat: number): MatchState {
  if (!state.seats[seat]) throw new Error("その席はありません");
  return { ...state, seats: state.seats.map((s, i) => (i === seat ? { ...s, hanged: true } : s)) };
}

/**
 * 試合内所持金から払う（前のゲームの出資額の確認を買うときなど。払ったお金は運営に入り、試合からは消える）。
 * 所持金が足りなければ例外
 */
export function payFromSeat(state: MatchState, seat: number, amount: number): MatchState {
  const s = state.seats[seat];
  if (!s) throw new Error("その席はありません");
  if (!Number.isInteger(amount) || amount < 0 || amount > s.money) throw new Error("所持金が足りません");
  return { ...state, seats: state.seats.map((x, i) => (i === seat ? { ...x, money: x.money - amount } : x)) };
}
