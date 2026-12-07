/**
 * Bot住人の頭（「claude/将来構想_Bot住人.md」、試算：「claude/試算結果_2026-12-07_Bot住人.md」）。
 *
 * - 生まれつきの性格（欲・許しやすさ・疑い深さ・気分の振れと偏り）は、人生が始まるときに引く
 * - 協力と罰は生まれつきの規範として持つ（崩れていなければ出す、崩れたら許しやすさの分だけまた出す、吊られたら出す）。
 *   自分の得だけを学ばせると裏切りに落ちるため（試算 結果1）
 * - 人生の中で学ぶのは「抜けどき」（何ゲーム目から0円にするか）と「見限り」（崩れたゲームが何回続いたら出すのをやめるか）だけ。
 *   試合のあとに牌譜を振り返り、「ほかの人の動きがそのままなら、別の手ならいくらだったか」を計算して覚える（試算 結果3）
 * - 人生が終わると、学んだことも消えて生まれ直す（人生＝経験）
 * - 使うのは人間に見える情報だけ（BotView と、自分の席の牌譜）。特定の相手は覚えない
 */
import type { Bot, BotView } from "./bots.ts";
import type { RulesConfig } from "./config.ts";
import { newMatch, resolveGame, type Contribution, type GameResult, type MatchState } from "./game.ts";
import { nextFeeOf } from "./life.ts";
import type { Rng } from "./random.ts";

/** 抜けどき：このゲーム（1から）から0円にする。99＝抜けない。7ゲーム目より前には抜けない（振り返りは裏切りを得に見積もるので、下限を置く） */
export const LATE_OPTIONS = [99, 10, 9, 8, 7] as const;
/** 見限り：崩れたゲームがこの回数続いたら、その試合は出すのをやめる。99＝見限らない */
export const PATIENCE_OPTIONS = [1, 2, 3, 99] as const;

/**
 * 頭の形の番号。性格の引き方を変えたときにも上げる（古い番号の頭は読まず、今の人生のまま性格を引き直す）。
 * 2：欲の上限を 0.4 → 1.0 に（2026-12-08。Drawが多すぎたため）
 * 3：欲の上限を 1.0 → 0.6 に、吊ったら立て直すように（2026-12-08。1.0 だと協力する人間が0円の人間より損をした）
 */
export const BRAIN_VERSION = 3;

export type ResidentBrain = {
  v: typeof BRAIN_VERSION;
  /** この頭を持っている人生。人生が変わったら生まれ直す */
  lifeId: string | null;
  /**
   * 許す住人か（生まれつき）。見限りを覚えず、連続が崩れても許しやすさの確率で出し続ける。
   * 学ぶ住人はほぼ全員が「崩れたら1回で見限る」を覚えるので、許す住人がいないと、崩れたあとに協力が戻る卓がなくなる
   */
  forgiver?: boolean;
  /** 生まれつきの性格（0〜1） */
  greed: number;
  forgive: number;
  suspicion: number;
  /** 気分の振れの大きさ（気分屋か）と、欲・許しやすさの寄り（気分の偏り） */
  moodVol: number;
  biasGreed: number;
  biasForgive: number;
  /** 抜けどき・見限りの手応え（選択肢ごとの、1試合の損得の見積もり。万円） */
  late: number[];
  patience: number[];
  /** この人生で振り返った試合の数 */
  matches: number;
};

export type ResidentOptions = {
  /** 手応えの差をどれだけ選び方に効かせるか（万円）。小さいほど一番よい手を選びやすい */
  temperature: number;
  /** 振り返り1回で手応えを動かす割合 */
  learningRate: number;
  /**
   * 生まれつきの欲の上限。0.4 だと本番のDrawが5割を超えた（人間が全額を出し続けると2試合に1回）。
   * 1.0 だとDrawは約3割になるが、いつも全額の人間がいつも0円の人間より損をする（協力が報われない）。間をとって 0.6
   */
  greedMax: number;
  /** 気分の振れの上限 */
  moodMax: number;
  /** 気分の偏りの大きさ */
  biasSd: number;
  /** 学ぶたびの揺らぎ（みんなが同じところに落ち着かないように） */
  noise: number;
  /** 許す住人として生まれる割合 */
  forgiverRate: number;
  /** 吊ったら立て直す：ほかの席が吊られたら、見限りを解いてもう一度出し始める（罰のあとの仲直り） */
  reconcile: boolean;
  /** 見限りを学ばず、許しやすさで決める（許さない住人は1回、許しやすい住人ほど長く付き合う） */
  patienceByForgive: boolean;
};

export const DEFAULT_RESIDENT_OPTIONS: ResidentOptions = {
  temperature: 8,
  learningRate: 0.05,
  greedMax: 0.6,
  moodMax: 0.6,
  biasSd: 0.2,
  noise: 0.5,
  forgiverRate: 0,
  reconcile: true,
  patienceByForgive: false,
};

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
function gauss(rng: Rng): number {
  const u = Math.max(1e-9, rng());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

/** 生まれる：性格を引き、経験は初期値（抜けない・見限らないを少しだけ好む新人） */
export function newBrain(rng: Rng, lifeId: string | null, options: ResidentOptions = DEFAULT_RESIDENT_OPTIONS): ResidentBrain {
  return {
    v: BRAIN_VERSION,
    lifeId,
    forgiver: rng() < options.forgiverRate,
    greed: options.greedMax * rng(),
    forgive: rng(),
    suspicion: rng(),
    moodVol: options.moodMax * rng(),
    biasGreed: options.biasSd * gauss(rng),
    biasForgive: options.biasSd * gauss(rng),
    late: LATE_OPTIONS.map((o) => (o === 99 ? 3 : 0)),
    patience: PATIENCE_OPTIONS.map(() => 0),
    matches: 0,
  };
}

/** 保存していた頭を読む。形がおかしければ null（生まれ直させる） */
export function parseBrain(data: unknown): ResidentBrain | null {
  if (typeof data !== "object" || data === null) return null;
  const b = data as Partial<ResidentBrain>;
  const nums = (a: unknown, n: number) => Array.isArray(a) && a.length === n && a.every((x) => typeof x === "number" && Number.isFinite(x));
  if (b.v !== BRAIN_VERSION) return null;
  for (const k of ["greed", "forgive", "suspicion", "moodVol", "biasGreed", "biasForgive", "matches"] as const) {
    if (typeof b[k] !== "number" || !Number.isFinite(b[k])) return null;
  }
  if (!nums(b.late, LATE_OPTIONS.length) || !nums(b.patience, PATIENCE_OPTIONS.length)) return null;
  if (b.lifeId !== null && typeof b.lifeId !== "string") return null;
  return b as ResidentBrain;
}

/** 手応えから、確率で1つ選ぶ（よい手ほど選ばれやすいが、ほかも試す） */
function pick(q: readonly number[], temperature: number, rng: Rng): number {
  const m = Math.max(...q);
  const w = q.map((x) => Math.exp((x - m) / temperature));
  let r = rng() * w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < w.length; i++) {
    r -= w[i] ?? 0;
    if (r <= 0) return i;
  }
  return w.length - 1;
}

/** 前のゲームを「捕まえたい」度合い：疑い深く、許さない性格ほど高い（0〜1） */
export const catcherOf = (brain: ResidentBrain): number => (brain.suspicion + (1 - brain.forgive)) / 2;

/** 懐事情（人生のお金）。苦しいほど欲が出る */
export type Wealth = { cash: number; debt: number; nextFee: number };

export type ResidentPlay = {
  bot: Bot;
  /** この試合で選んだ抜けどき・見限り（振り返りで使う） */
  late: number;
  patience: number;
  /** 確認で、前のゲームの出資額の確認を買うか（false なら所持金確認） */
  buysLastCheck: boolean;
};

/** 1試合分の住人を作る。抜けどき・見限りを選び、その日の気分を決める */
export function residentPlay(brain: ResidentBrain, wealth: Wealth, rng: Rng, options: ResidentOptions = DEFAULT_RESIDENT_OPTIONS): ResidentPlay {
  const late = LATE_OPTIONS[pick(brain.late, options.temperature, rng)] ?? 99;
  const patience = brain.forgiver
    ? 99
    : options.patienceByForgive
      ? brain.forgive < 1 / 3
        ? 1
        : brain.forgive < 2 / 3
          ? 2
          : 3
      : (PATIENCE_OPTIONS[pick(brain.patience, options.temperature, rng)] ?? 99);
  // 借金があると欲が出る（守りに入って抜け駆けしやすい）
  const pressure = wealth.debt > 0 ? 0.1 : wealth.cash < wealth.nextFee ? 0.05 : 0;
  const greed = clamp(brain.greed + brain.biasGreed + pressure + brain.moodVol * gauss(rng), 0, 1);
  const forgive = clamp(brain.forgive + brain.biasForgive + brain.moodVol * gauss(rng), 0, 1);
  const catcher = catcherOf(brain);
  const buysLastCheck = rng() < clamp(0.5 + 3 * (catcher - 0.5), 0, 1);

  let brokenRun = 0;
  let gaveUp = false;
  let othersHanged = 0;
  const bot: Bot = {
    label: "住人",
    decide: (v: BotView) => {
      // 吊ったら立て直す：怪しい席が罰を受けたので、見限りを解いてもう一度出す
      if (options.reconcile && v.othersHanged > othersHanged) {
        gaveUp = false;
        brokenRun = 0;
        othersHanged = v.othersHanged;
        if (v.game + 1 < late) return v.money;
      }
      othersHanged = v.othersHanged;
      if (v.streakBroken) brokenRun++;
      else if (v.lastKind !== null) brokenRun = 0;
      if (v.hanged) return rng() < 0.97 ? v.money : 0; // 疑いを晴らすには出すしかない
      if (v.game + 1 >= late) return 0;
      if (brokenRun >= patience) gaveUp = true;
      if (gaveUp) return 0;
      if (!v.streakBroken) return rng() < 1 - greed * 0.15 ? v.money : 0;
      return rng() < forgive ? v.money : 0;
    },
  };
  return { bot, late, patience, buysLastCheck };
}

/** 振り返りで使う、自分の決まった動き（その抜けどき・見限りなら、どう出したか） */
function policyAct(game: number, late: number, patience: number, brokenRun: number): "all" | "zero" {
  if (game + 1 >= late) return "zero";
  if (brokenRun >= patience) return "zero";
  return "all";
}

/**
 * 牌譜を振り返って、「ほかの人の動き（所持金に対する出資の割合）がそのままなら、自分がその手を選んでいたらいくらだったか」を計算する。
 * 損得 ＝ 持ち帰り − 次の参加費。記録より先に試合が続くなら、ほかの人は0円とみなす（崩れたあとは見限られるため）
 */
export function replayPayoff(config: RulesConfig, games: readonly GameResult[], seat: number, late: number, patience: number): number {
  const n = games[0]?.seats.length ?? 4;
  // ほかの人：ゲームごとの「所持金に対する出資の割合」（棄権した席は null）
  const ratios = games.map((g) =>
    g.seats.map((s) => (s === null ? null : s.moneyBefore > 0 ? s.contribution / s.moneyBefore : 0)),
  );
  let state: MatchState = newMatch(config, n);
  let brokenRun = 0;
  let gaveUp = false;
  for (let g = 0; g < config.gamesPerMatch && !state.finished; g++) {
    if (brokenRun >= patience) gaveUp = true;
    const mine = gaveUp ? "zero" : policyAct(g, late, patience, brokenRun);
    const inputs: Contribution[] = state.seats.map((s, i) => {
      if (s.forfeited) return null;
      if (i === seat) return mine === "all" ? s.money : 0;
      const r = ratios[g]?.[i];
      if (r === undefined) return 0; // 記録より先：ほかの人は出さない
      if (r === null) return null;
      return Math.floor(s.money * r);
    });
    const { state: next, result } = resolveGame(config, state, inputs);
    state = next;
    brokenRun = result.streakAfter === 0 ? brokenRun + 1 : 0;
  }
  const money = state.seats[seat]?.money ?? 0;
  const fee = nextFeeOf(config, { money, draw: state.draw, bonusTotalYen: state.bonusTotalYen, remainderYen: state.remainderYen }).fee;
  return money - fee;
}

/**
 * 試合のあとの振り返り：抜けどきは「見限りはそのまま」、見限りは「抜けどきはそのまま」で、それぞれの選択肢の損得を計算し、手応えを近づける。
 * 新しい頭を返す（元は変えない）
 */
export function reviewMatch(
  brain: ResidentBrain,
  config: RulesConfig,
  games: readonly GameResult[],
  seat: number,
  played: { late: number; patience: number },
  rng: Rng,
  options: ResidentOptions = DEFAULT_RESIDENT_OPTIONS,
): ResidentBrain {
  if (games.length === 0) return brain;
  const lr = options.learningRate;
  const jitter = () => options.noise * gauss(rng);
  const late = brain.late.map((q, i) => {
    const p = replayPayoff(config, games, seat, LATE_OPTIONS[i] ?? 99, played.patience);
    return q + lr * (p - q) + jitter() * lr;
  });
  const patience = brain.patience.map((q, i) => {
    const p = replayPayoff(config, games, seat, played.late, PATIENCE_OPTIONS[i] ?? 99);
    return q + lr * (p - q) + jitter() * lr;
  });
  return { ...brain, late, patience, matches: brain.matches + 1 };
}
