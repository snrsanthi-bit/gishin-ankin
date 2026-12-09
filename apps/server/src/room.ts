/**
 * 試合の部屋（4人）。通信や時計に依存しない純粋な状態管理だけを置く。
 * 時刻は呼び出し側から now（ミリ秒）で渡す。WebSocket などのつなぎ込みは別ファイルで行う。
 *
 * 情報の見え方は開発仕様 6-4 に従う：
 * - 他人の所持金・入力中の出資額は見せない（所持金確認で、ゲーム開始時の額だけ見られる）
 * - 誰が確定済みか・誰が離席中かは全員に見せる
 * - 出資の内訳（牌譜）は試合が終わってから
 *
 * 練習試合（kind = "practice"）では、人間のいない席にBotが座る（設計_epic-practice 3・4章）：
 * - Botは人間の画面に出る情報だけで決める。性格は席に座るたびに選び、画面には出さない
 * - 人間はいつでも棄権でき、席はBotが引き継ぐ。3ゲーム続けて不在になったときも同じ（棄権にはならない）
 * - 後から来た人は、次のゲームの受付が始まるときに、Botの席に入れ替わって座る
 */
import {
  BP,
  DEFAULT_CONFIG,
  PRACTICE_BOT_KINDS,
  botViewOf,
  createBot,
  createRng,
  newMatch,
  nextFeeOf,
  hangSeat,
  payFromSeat,
  resolveGame,
  shuffled,
  type Contribution,
  type GameResult,
  type Bot,
  type BotKind,
  type MatchState,
  type Rng,
  type RulesConfig,
} from "@gishin-ankin/rules";
import { fillText, stepOf, type TutorialFocus, type TutorialStep } from "./tutorial.ts";
import { DEFAULT_CHAT_CONFIG, RateLimiter, cleanChatText, type ChatConfig, type ChatMessage, type StoredChatMessage } from "./chat.ts";

export type RoomConfig = {
  players: number;
  /** 1ゲームの出資受付時間（ミリ秒） */
  thinkMs: number;
  /**
   * 締め切りから結果表示までの間（ミリ秒）。UI規則の REVEAL_DELAY_SEC。
   * 途切れたかどうかに関係なく毎回同じ長さにし、結果はこの間が終わるまで端末に渡さない
   */
  revealDelayMs: number;
  /** 1試合あたりの所持金確認の回数 */
  moneyChecksPerMatch: number;
  /**
   * 前のゲームの出資額の確認の値段（試合内の元手に対する割合、bp）。n回目に買うときは n 番目の値段で、並べた数が1試合に買える回数。
   * 所持金確認とはどちらか一方しか使えない（所持金確認を使ったら買えず、買ったら所持金確認は使えない。試算：claude/試算結果_2026-12-08_出資額確認の選択制.md）
   */
  lastCheckPricesBp: number[];
  rules: RulesConfig;
  chat: ChatConfig;
  /** Botが確定を押すまでの時間（受付開始から、この範囲でばらつかせる。性格とは関係なく決める） */
  botConfirmMinMs: number;
  botConfirmMaxMs: number;
  /** 人間が全員確定したあと、Botが確定を押すまでの最大の時間（全員確定による早期進行を止めないため） */
  botQuickMs: number;
  /** 投票が始まるのに必要な賛成の数（提案した人を含む。決定事項3-3） */
  voteProposalsNeeded: number;
  /** 吊るのに必要な票の数（一番多い席がこれ以上。同数なら吊らない） */
  votesToHang: number;
  /** 提案への賛成を受け付ける時間（ミリ秒）。2人目で打ち切らず、最後まで待つ */
  proposalWindowMs: number;
  /** 投票イベントの長さの上限（ミリ秒）。全員が投票したら早く終わる */
  voteMs: number;
  /** 受付の残りがこれを切ったら提案できない。賛成の受付もこの時点で打ち切る（ミリ秒） */
  voteCutoffMs: number;
};

export const DEFAULT_ROOM_CONFIG: RoomConfig = {
  players: 4,
  thinkMs: 180_000,
  revealDelayMs: 2_500,
  moneyChecksPerMatch: 1,
  lastCheckPricesBp: [1000, 2000],
  rules: DEFAULT_CONFIG,
  chat: DEFAULT_CHAT_CONFIG,
  botConfirmMinMs: 5_000,
  botConfirmMaxMs: 60_000,
  botQuickMs: 3_000,
  voteProposalsNeeded: 2,
  votesToHang: 2,
  proposalWindowMs: 15_000,
  voteMs: 30_000,
  voteCutoffMs: 60_000,
};

/** 本番か練習試合か。練習試合ではお金が動かず、空いた席にBotが座る */
/** real：本番／practice：練習試合（Bot入り、お金は動かない）／tutorial：チュートリアル（Bot入り、台本どおり。お金は動く） */
/** 席の名前（画面と同じ「P1〜P4」） */
const seatLabel = (seat: number): string => `P${seat + 1}`;

export type RoomKind = "real" | "practice" | "tutorial";

/** Botの id の頭につける印（アカウントの id とは重ならない） */
export const BOT_ID_PREFIX = "bot:";

export type RoomPhase = "waiting" | "playing" | "finished";

/**
 * 試合中の段階：出資の受付中／投票イベント中（出資の操作は止まる。時計は止めない）／締め切って集計中（結果表示待ち）
 */
export type RoomStage = "accepting" | "voting" | "revealing";

type Player = {
  id: string;
  /** 席番号（0から）。4人そろうまでは -1 */
  seat: number;
  connected: boolean;
  /** 入力中の出資額。一度も入力していなければ null（締め切りで不在＝0円扱い） */
  input: number | null;
  confirmed: boolean;
  moneyChecksLeft: number;
  /** 前のゲームの出資額の確認を、この試合で買った回数 */
  lastChecksBought: number;
  /** Botならその頭。人間なら null */
  bot: Bot | null;
  /** Botの推理（Botだけ）。人間に見える情報（自分の確認の結果）だけから作る */
  mind: BotMind | null;
  /** Bot住人か（本番の席に座るBot。id はアカウントの id で、人生のお金が動く） */
  resident: boolean;
  /** Botが確定を押す時刻 */
  botConfirmAt: number | null;
  /** 投票権（1試合に1回）。「投票を開く」に賛成して投票が始まると失う（決定事項3-3） */
  voteRight: boolean;
};

/**
 * Botの推理。他人の所持金は直接見ない。自分で確認した結果だけを手がかりにする（人間と同じ）。
 * - 確認の選び方は性格で決める：疑い深いBotは前のゲームの出資額の確認を買い、そうでないBotは所持金確認を使う
 * - 手がかり（怪しい席）があるときだけ、投票を提案・賛成し、その席に入れる。なければ票を入れない
 *   （試算：手がかりのないまま吊ると、まじめな人を吊ってただ乗りを助ける。claude/試算結果_2026-12-07_投票.md）
 */
type BotMind = {
  /** Botの性格（Bot住人は "resident"） */
  kind: BotKind | "resident";
  /** 前のゲームの出資額の確認を選ぶか（false なら所持金確認） */
  buysLastCheck: boolean;
  /** 席 → 確認の結果（1：怪しい／-1：怪しくない） */
  evidence: Map<number, number>;
};

export type SeatView = {
  seat: number;
  connected: boolean;
  confirmed: boolean;
  forfeited: boolean;
  bot: boolean;
  /** 投票で吊られたか（全員に見える） */
  hanged: boolean;
};

/**
 * 投票（決定事項3-3）の画面情報。
 * 賛成の数は送らない（残っている投票権の数が分からないようにするため。通信を覗いても分からないよう、そもそも渡さない）
 */
export type VoteView = {
  /** 自分の投票権が残っているか（本人にだけ見える） */
  right: boolean;
  /** 自分がこのゲームですでに提案したか（提案は1人1ゲームに1回） */
  proposed: boolean;
  /** 受付の残りがこれを切ったら提案できない（ミリ秒） */
  cutoffMs: number;
  /** 賛成の受付中なら、その締め切りと受付の長さ（バーの表示用）と、自分の提案か。ほかの人の誰が提案したか・何人が賛成したかは出さない */
  proposal: { endsAt: number; windowMs: number; mine: boolean } | null;
  /** 自分が今の提案に賛成しているか */
  mySupport: boolean;
  /** 投票イベント中か */
  open: boolean;
  /** 投票イベントの締め切り（チュートリアルでは時間の制限がないので null） */
  endsAt: number | null;
  /** 自分が票を入れた席 */
  myBallot: number | null;
  /** 直前に行われた投票の結果。game はその投票をしたゲームの番号（1から）。吊られた席がなければ null（同数や2票未満） */
  last: { game: number; hangedSeat: number | null } | null;
};

export type LastGameView = {
  /** そのゲームの開始時の自分の所持金 */
  moneyBefore: number;
  contribution: number;
  distributionYen: number;
  bonusYen: number;
  /** 誰も出資しなかったときに払った罰（円） */
  penaltyYen: number;
  /** プールから受け取った額（円） */
  poolYen: number;
  moneyAfter: number;
  streakAfter: number;
};

export type FinishedView = {
  draw: boolean;
  /** 持ち帰る試合内所持金（万円） */
  money: number;
  /** 順位（同率は同じ順位） */
  rank: number;
  nextFee: number;
  /** 牌譜：各ゲームの席ごとの出資額（棄権した席は null） */
  record: (number | null)[][];
  /** 牌譜：投票が開かれたゲームと、吊られた席（誰も吊られなければ null）。誰が誰に入れたかは残さない */
  votes: VoteRecord[];
};

/** 投票の記録。game はそのゲームの番号（1から） */
export type VoteRecord = { game: number; hangedSeat: number | null };

export type RoomView =
  | {
      phase: "waiting";
      joined: number;
      players: number;
      /** 練習試合に途中参加を待っている（次のゲームの受付が始まるときに座る） */
      joiningNextGame?: true;
    }
  | {
      phase: "playing" | "finished";
      kind: RoomKind;
      /** 試合中の段階。集計中は出資・確定・所持金確認ができない（チャットはできる） */
      stage: RoomStage;
      /** 集計中のとき、結果を表示する時刻（ミリ秒）。それ以外は null */
      revealAt: number | null;
      you: {
        seat: number;
        money: number;
        input: number | null;
        confirmed: boolean;
        forfeited: boolean;
        /** 所持金確認の残り（前のゲームの出資額の確認を買ったら0） */
        moneyChecksLeft: number;
        /**
         * 前のゲームの出資額の確認。nextPrice は次に買うときの値段（万円）。買えなければ null
         * （所持金確認を使った、買える回数を使い切った、チュートリアル）
         */
        lastCheck: { bought: number; nextPrice: number | null };
      };
      game: number;
      gamesPerMatch: number;
      /** 終わったゲームごとの結果：全員が全額出資したか（連続回数の推移から分かる情報） */
      outcomes: boolean[];
      /** 1ゲームの出資受付時間（残り時間の輪の表示用） */
      thinkMs: number;
      streak: number;
      drawStreak: number;
      /** 誰も出資しなかったときの罰がたまったプール（円）。次に出資した人へ配られる。全員に見える */
      poolYen: number;
      /** 出資の締め切り（ミリ秒）。終了後は null */
      deadline: number | null;
      /** 自分が1位か（同率を含む） */
      isTop: boolean;
      seats: SeatView[];
      vote: VoteView;
      /**
       * チュートリアルの案内（チュートリアルのときだけ）。focus は強調する場所（案内が触れている場所と、次にする操作）。
       * seat は、席の🔍・「吊る」を強調するときの席
       */
      tutorial: { text: string; focus: TutorialFocus[]; seat: number | null } | null;
      last: LastGameView | null;
      finished: FinishedView | null;
    };

/** 試合の結果のまとめ（人生のお金の処理と、DBへの保存に使う） */
export type MatchSummary = {
  /** forfeited：棄権した（3ゲーム続けて不在＝締め切りまでに何も入力していない。0円を入れた・確定したは不在ではない） */
  seats: { playerId: string; seat: number; money: number; bot: boolean; resident?: boolean; forfeited?: boolean }[];
  draw: boolean;
  bonusTotalYen: number;
  remainderYen: number;
  games: GameResult[];
  votes: VoteRecord[];
};

export type Result<T = void> = { ok: true; value: T } | { ok: false; error: string };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const err = (error: string): Result<never> => ({ ok: false, error });

export class Room {
  readonly config: RoomConfig;
  readonly kind: RoomKind;
  phase: RoomPhase = "waiting";
  private readonly rng: Rng;
  private readonly players: Player[] = [];
  private match: MatchState | null = null;
  private deadline: number | null = null;
  private stage: RoomStage = "accepting";
  private revealAt: number | null = null;
  /** 締め切ったが、まだ表示していない結果。表示の瞬間まで画面情報には出さない */
  private pending: { state: MatchState; result: GameResult } | null = null;
  private readonly history: GameResult[] = [];
  private nextFee: number | null = null;
  private readonly chatLog: StoredChatMessage[] = [];
  private nextChatId = 1;
  private readonly chatLimiter: RateLimiter;
  private nextBotId = 1;
  /** 練習試合に途中参加を待っている人（来た順） */
  private readonly joining: string[] = [];
  /** Botに席を引き継いで部屋を出た人（受け付け係が取り出して、部屋とのつながりを外す） */
  private replaced: string[] = [];
  /** 賛成を受け付けている提案。supporters は提案した人を含む賛成した席 */
  private proposal: { endsAt: number; proposer: number; supporters: Set<number> } | null = null;
  /** このゲームで提案した席（提案は1人1ゲームに1回） */
  private proposedThisGame = new Set<number>();
  /** 投票イベントの締め切り（チュートリアルでは無限） */
  private voteEndsAt: number | null = null;
  /** 投票：票を入れた席 → 入れた先の席（そのゲームの間は残す。チュートリアルの確認に使う） */
  private ballots = new Map<number, number>();
  /** 投票イベントで、手がかりがないので票を入れなかったBotの席 */
  private abstained = new Set<number>();
  /** この試合で行われた投票（牌譜に残す） */
  private readonly votes: VoteRecord[] = [];
  /** チュートリアル：このゲームで所持金確認をしたか */
  private tutorialChecked = false;

  constructor(config: RoomConfig = DEFAULT_ROOM_CONFIG, seed = Math.floor(Math.random() * 1e9), kind: RoomKind = "real") {
    this.config = config;
    this.kind = kind;
    this.rng = createRng(seed);
    this.chatLimiter = new RateLimiter(config.chat.maxPerWindow, config.chat.windowMs);
  }

  /** 入室。試合中に同じ id で入り直すと再接続になる */
  join(id: string, now: number): Result {
    const existing = this.players.find((p) => p.id === id);
    if (existing) {
      existing.connected = true;
      return ok(undefined);
    }
    if (this.phase !== "waiting") return err("試合はすでに始まっています");
    if (this.players.length >= this.config.players) return err("満員です");
    this.players.push(newPlayer(id));
    if (this.players.length === this.config.players) this.start(now);
    return ok(undefined);
  }

  /** チュートリアル：1人とBot3人で始める。台本どおりにしか動かない（tutorial.ts） */
  startTutorial(id: string, now: number): Result {
    if (this.kind !== "tutorial") return err("チュートリアルではありません");
    if (this.phase !== "waiting" || this.players.length > 0) return err("試合はすでに始まっています");
    this.players.push(newPlayer(id));
    while (this.players.length < this.config.players) {
      const p = newPlayer(this.newBotId());
      this.seatBot(p);
      this.players.push(p);
    }
    this.start(now);
    return ok(undefined);
  }

  /** チュートリアルで裏切るBotの席（最初に座ったBot） */
  private betrayerSeat(): number {
    return this.players.filter((p) => p.bot).sort((a, b) => a.id.localeCompare(b.id))[0]?.seat ?? 0;
  }

  private tutorialStep(): TutorialStep | null {
    return this.kind === "tutorial" && this.match ? stepOf(this.match.gamesPlayed) : null;
  }

  /** チュートリアル：人間の操作が台本どおりか。違えば、何をすればよいかを返す */
  private tutorialGuard(player: Player, action: "input" | "confirm" | "check" | "propose" | "vote", arg = 0): string | null {
    const step = this.tutorialStep();
    if (!step || player.bot || !this.match) return null;
    const money = this.match.seats[player.seat]?.money ?? 0;
    const want = step.you === "all" ? money : 0;
    const betrayer = seatLabel(this.betrayerSeat());
    switch (action) {
      case "input":
        return arg === want ? null : step.you === "all" ? "このゲームは全額を出してください" : "このゲームは0円にしてください";
      case "check":
        if (!step.check) return "このゲームでは所持金確認は使いません";
        return arg === this.betrayerSeat() ? null : `${betrayer} の所持金を確認してください`;
      case "propose":
        return "チュートリアルでは、投票の提案はBotがします";
      case "vote":
        if (step.check && !this.tutorialChecked) return `先に ${betrayer} の所持金を確認してください`;
        return arg === this.betrayerSeat() ? null : `${betrayer} に票を入れてください`;
      case "confirm":
        if (step.check && !this.tutorialChecked) return `先に ${betrayer} の所持金を確認してください`;
        if (step.check && this.ballots.get(player.seat) !== this.betrayerSeat()) return `先に ${betrayer} に票を入れてください`;
        return player.input === want ? null : step.you === "all" ? "全額を出してから確定してください" : "0円にしてから確定してください";
    }
  }

  /** 練習試合：空いた席をBotで埋めて始める（人間が1人以上いるとき） */
  startWithBots(now: number): Result {
    if (this.kind !== "practice") return err("練習試合ではありません");
    if (this.phase !== "waiting") return err("試合はすでに始まっています");
    if (this.players.length === 0) return err("参加者がいません");
    while (this.players.length < this.config.players) {
      const p = newPlayer(this.newBotId());
      this.seatBot(p);
      this.players.push(p);
    }
    this.start(now);
    return ok(undefined);
  }

  /**
   * 本番の空いた席にBot住人を座らせる（待っている人間のあとで）。そろったら試合を始める。
   * 住人の id はアカウントの id。頭（出資の決め方）と、確認の選び方を渡す
   */
  addResidents(residents: readonly { id: string; bot: Bot; buysLastCheck: boolean }[], now: number): Result {
    if (this.kind !== "real") return err("本番ではありません");
    if (this.phase !== "waiting") return err("試合はすでに始まっています");
    if (this.players.length + residents.length > this.config.players) return err("席が足りません");
    for (const r of residents) {
      if (this.players.some((p) => p.id === r.id)) return err("同じ住人が2回座ろうとしています");
      const p = newPlayer(r.id);
      p.bot = r.bot;
      p.resident = true;
      p.mind = { kind: "resident", buysLastCheck: r.buysLastCheck, evidence: new Map() };
      this.players.push(p);
    }
    if (this.players.length === this.config.players) this.start(now);
    return ok(undefined);
  }

  /**
   * 練習試合への途中参加の予約。次のゲームの受付が始まるときに、Botの席に入れ替わって座る。
   * 予約できるのは、まだ予約で埋まっていないBotの席があるときだけ
   */
  reserveSeat(id: string): Result {
    if (this.kind !== "practice") return err("練習試合ではありません");
    if (this.phase !== "playing") return err("試合中ではありません");
    if (this.players.some((p) => p.id === id) || this.joining.includes(id)) return err("すでに参加しています");
    if (this.freeBotSeats() <= 0) return err("空いている席がありません");
    this.joining.push(id);
    return ok(undefined);
  }

  /** 予約で埋まっていないBotの席の数 */
  freeBotSeats(): number {
    return this.players.filter((p) => p.bot).length - this.joining.length;
  }

  /** 練習試合の棄権：いつでもできる。席はBotが引き継ぐ（所持金もそのまま） */
  forfeit(id: string, now: number): Result {
    if (this.kind !== "practice") return err("本番の試合は棄権できません");
    const pending = this.joining.indexOf(id);
    if (pending >= 0) {
      this.joining.splice(pending, 1);
      return ok(undefined);
    }
    const player = this.players.find((p) => p.id === id && !p.bot);
    if (!player) return err("この部屋の参加者ではありません");
    if (this.phase === "waiting") {
      this.players.splice(this.players.indexOf(player), 1);
      return ok(undefined);
    }
    this.handToBot(player, now);
    return ok(undefined);
  }

  /** Botに席を引き継いで部屋を出た人を取り出す（取り出すと空になる） */
  takeReplaced(): string[] {
    const out = this.replaced;
    this.replaced = [];
    return out;
  }

  /** 人間の席を、その場でBotに引き継ぐ */
  private handToBot(player: Player, now: number): void {
    this.replaced.push(player.id);
    player.id = this.newBotId();
    this.seatBot(player);
    player.connected = true;
    player.moneyChecksLeft = 0;
    player.lastChecksBought = 0;
    player.input = null;
    player.confirmed = false;
    player.botConfirmAt = null;
    if (this.phase === "playing" && this.stage !== "revealing") this.prepareBot(player, now);
  }

  private newBotId(): string {
    return `${BOT_ID_PREFIX}${this.nextBotId++}`;
  }

  /** 席にBotを座らせる。性格は席に座るたびに選ぶ（前の試合の印象が当てにならないように） */
  private seatBot(player: Player): void {
    const kind = PRACTICE_BOT_KINDS[Math.floor(this.rng() * PRACTICE_BOT_KINDS.length)] ?? "reader";
    player.bot = createBot(kind, this.rng);
    // 疑い深さと許さなさから「捕まえたい」度合いを決め、高いほど出資額の確認を買う（約半々に分かれる）
    const catcher = (this.rng() + this.rng()) / 2;
    const p = Math.min(1, Math.max(0, 0.5 + 3 * (catcher - 0.5)));
    player.mind = { kind, buysLastCheck: this.rng() < p, evidence: new Map() };
  }

  /** Botの出資額を決め、確定を押す時刻を決める（受付の始まりに呼ぶ） */
  private prepareBot(player: Player, now: number): void {
    const bot = player.bot;
    const match = this.match;
    if (!bot || !match || match.seats[player.seat]?.forfeited) return;
    const step = this.tutorialStep();
    if (step) {
      // チュートリアル：台本どおりに出し、人間が確定するまで確定しない
      const money = match.seats[player.seat]?.money ?? 0;
      const plan = player.seat === this.betrayerSeat() ? step.betrayer : "all";
      player.input = plan === "all" ? money : 0;
      player.confirmed = false;
      player.botConfirmAt = Number.POSITIVE_INFINITY;
      return;
    }
    player.input = bot.decide(botViewOf(this.config.rules, match, player.seat, this.history.at(-1) ?? null));
    player.confirmed = false;
    const { botConfirmMinMs: min, botConfirmMaxMs: max } = this.config;
    player.botConfirmAt = now + min + Math.floor(this.rng() * Math.max(0, max - min));
    this.botVote(player, now);
  }

  /** 受付の始まり：途中参加の人をBotの席に座らせ、Botに決めさせる */
  private beginAccepting(now: number): void {
    while (this.joining.length > 0) {
      const bots = this.players.filter((p) => p.bot);
      const seatOwner = bots[Math.floor(this.rng() * bots.length)];
      const id = this.joining.shift();
      if (!seatOwner || id === undefined) break;
      seatOwner.id = id;
      seatOwner.bot = null;
      seatOwner.mind = null;
      seatOwner.botConfirmAt = null;
      seatOwner.connected = true;
      seatOwner.input = null;
      seatOwner.confirmed = false;
      seatOwner.moneyChecksLeft = this.config.moneyChecksPerMatch;
      seatOwner.lastChecksBought = 0;
    }
    // 提案・票はゲームごとに数え直す（投票権は試合を通して1回）
    this.proposal = null;
    this.proposedThisGame.clear();
    this.voteEndsAt = null;
    this.ballots.clear();
    this.abstained.clear();
    this.tutorialChecked = false;
    for (const p of this.players) if (p.bot) this.botCheck(p);
    for (const p of this.players) if (p.bot) this.prepareBot(p, now);
    // チュートリアル：台本のゲームでは、裏切っていないBotの1人が提案し、もう1人が賛成して、すぐ投票イベントになる
    // （チュートリアルには時間の制限がないので、賛成の受付は待たない）
    if (this.tutorialStep()?.botsVote) {
      const supporters = this.players.filter((x) => x.bot && x.seat !== this.betrayerSeat()).slice(0, this.config.voteProposalsNeeded);
      for (const p of supporters) this.proposedThisGame.add(p.seat);
      this.openVoting(now, new Set(supporters.map((p) => p.seat)));
    }
  }

  /**
   * 投票の提案と賛成（決定事項3-3）。賛成の受付中でなければ新しく提案し、受付中ならその提案に賛成する（on=false で取り消し）。
   * 受付は proposalWindowMs のあいだ最後まで続き、締め切りの時点で賛成（提案した人を含む）が2人以上なら投票イベントが始まる。
   * そのとき賛成した全員が投票権を失う。1人だけなら提案は消え、誰も投票権を失わない
   */
  proposeVote(id: string, on: boolean, now: number): Result {
    const player = this.players.find((p) => p.id === id && !p.bot);
    if (!player) return err("この部屋の参加者ではありません");
    return this.propose(player, on, now);
  }

  private propose(player: Player, on: boolean, now: number): Result {
    const match = this.match;
    if (this.phase !== "playing" || !match) return err("試合中ではありません");
    if (this.stage === "voting") return err("投票はもう始まっています");
    if (this.stage !== "accepting") return err("集計中は提案できません");
    if (match.seats[player.seat]?.forfeited) return err("棄権した席は提案できません");
    if (!on) {
      this.proposal?.supporters.delete(player.seat);
      return ok(undefined);
    }
    if (!player.voteRight) return err("投票権はもう使いました");
    if (!player.bot) {
      const guard = this.tutorialGuard(player, "propose");
      if (guard) return err(guard);
    }
    if (this.proposal) {
      this.proposal.supporters.add(player.seat);
      return ok(undefined);
    }
    if (this.proposedThisGame.has(player.seat)) return err("提案は1ゲームに1回までです");
    const deadline = this.deadline ?? now;
    if (deadline - now < this.config.voteCutoffMs) return err("残り時間が少ないので、このゲームでは提案できません");
    this.proposedThisGame.add(player.seat);
    this.proposal = {
      endsAt: Math.min(now + this.config.proposalWindowMs, deadline - this.config.voteCutoffMs),
      proposer: player.seat,
      supporters: new Set([player.seat]),
    };
    this.botsConsiderSupport();
    return ok(undefined);
  }

  /** 新しい提案が出たら、投票権の残っているBotが賛成するかを決める。手がかり（怪しい席）があるときだけ賛成する */
  private botsConsiderSupport(): void {
    const match = this.match;
    const proposal = this.proposal;
    if (!match || !proposal || this.kind === "tutorial") return;
    for (const p of this.players) {
      if (!p.bot || !p.voteRight || proposal.supporters.has(p.seat) || match.seats[p.seat]?.forfeited) continue;
      if (this.botSuspect(p) !== null && this.rng() < 0.9) proposal.supporters.add(p.seat);
    }
  }

  /** 賛成の受付の締め切り：2人以上なら投票イベントを始め、そうでなければ提案を消す */
  private resolveProposal(at: number): void {
    const proposal = this.proposal;
    if (!proposal) return;
    this.proposal = null;
    if (proposal.supporters.size >= this.config.voteProposalsNeeded) this.openVoting(at, proposal.supporters);
  }

  /** 投票イベントを始める：賛成した人は投票権を失う。出資の操作は止まり、確定は全員分外れる（入力した額は残す） */
  private openVoting(at: number, supporters: Set<number>): void {
    for (const p of this.players) if (supporters.has(p.seat)) p.voteRight = false;
    this.proposal = null;
    this.stage = "voting";
    this.voteEndsAt = this.kind === "tutorial" ? Number.POSITIVE_INFINITY : at + this.config.voteMs;
    this.ballots.clear();
    this.abstained.clear();
    for (const p of this.players) p.confirmed = false;
    for (const p of this.players) if (p.bot) this.botVote(p, at);
  }

  /** 投票イベントの終わり：集計して、吊られた席はそのゲームから罰が効く。出資の受付に戻る（時計は止めていない） */
  private endVoting(at: number): void {
    const match = this.match;
    if (!match) return;
    const hangedSeat = this.tallyVotes();
    if (hangedSeat !== null) this.match = hangSeat(match, hangedSeat);
    this.votes.push({ game: match.gamesPlayed + 1, hangedSeat });
    this.stage = "accepting";
    this.voteEndsAt = null;
    if (this.kind === "tutorial") return;
    // 確定が外れたので、Botはもう一度確定を押す
    const { botConfirmMinMs: min, botConfirmMaxMs: max } = this.config;
    for (const p of this.players) {
      if (p.bot && !match.seats[p.seat]?.forfeited) p.botConfirmAt = at + min + Math.floor(this.rng() * Math.max(0, max - min));
    }
  }

  /** 投票：吊る席を選ぶ（投票イベントの間は変えられる）。投票権がなくても票は入れられる。自分と、もう吊られた席には入れられない */
  castVote(id: string, targetSeat: number, now: number): Result {
    const player = this.players.find((p) => p.id === id && !p.bot);
    if (!player) return err("この部屋の参加者ではありません");
    const r = this.ballot(player, targetSeat);
    // 全員が投票したら、その場で集計して出資に戻る
    if (r.ok && this.match && this.players.filter((p) => !this.match?.seats[p.seat]?.forfeited).every((p) => this.hasVoted(p.seat))) {
      this.endVoting(now);
    }
    return r;
  }

  private ballot(player: Player, targetSeat: number): Result {
    const match = this.match;
    if (this.phase !== "playing" || !match) return err("試合中ではありません");
    if (this.stage !== "voting") return err("投票は開いていません");
    if (match.seats[player.seat]?.forfeited) return err("棄権した席は投票できません");
    if (targetSeat === player.seat) return err("自分には投票できません");
    const target = match.seats[targetSeat];
    if (!target || target.forfeited) return err("その席には投票できません");
    if (target.hanged) return err("その席はもう吊られています");
    const guard = this.tutorialGuard(player, "vote", targetSeat);
    if (guard) return err(guard);
    this.ballots.set(player.seat, targetSeat);
    return ok(undefined);
  }

  /** 集計：一番票が多い席が、決めた票数以上なら吊る。同数なら誰も吊らない */
  private tallyVotes(): number | null {
    const counts = new Map<number, number>();
    for (const target of this.ballots.values()) counts.set(target, (counts.get(target) ?? 0) + 1);
    let best: number | null = null;
    let bestCount = 0;
    let tie = false;
    for (const [seat, count] of counts) {
      if (count > bestCount) {
        best = seat;
        bestCount = count;
        tie = false;
      } else if (count === bestCount) {
        tie = true;
      }
    }
    if (tie || best === null || bestCount < this.config.votesToHang) return null;
    return best;
  }

  /**
   * Botの投票：手がかり（自分の確認で怪しかった席）があるときだけ提案し、投票イベントではその席に入れる。
   * 手がかりがなければ票を入れない。他人の所持金は直接見ない（人間に見えない情報は使わない）
   */
  private botVote(player: Player, now: number): void {
    const match = this.match;
    if (!match || match.seats[player.seat]?.forfeited) return;
    if (this.stage === "accepting") {
      if (this.kind === "tutorial" || this.proposal || this.proposedThisGame.has(player.seat) || !player.voteRight) return;
      if (this.botSuspect(player) !== null && this.rng() < 0.8) this.propose(player, true, now);
      return;
    }
    if (this.stage !== "voting" || this.hasVoted(player.seat)) return;
    if (this.kind === "tutorial") {
      // 台本：Botは全員、人間に入れる（人間が吊られる）
      const human = this.players.find((p) => !p.bot)?.seat ?? 0;
      this.ballots.set(player.seat, human);
      return;
    }
    const target = this.botSuspect(player);
    if (target === null) this.abstained.add(player.seat);
    else this.ballot(player, target);
  }

  /** Botが怪しいと見ている席（まだ吊られていない席のうち、自分の確認で怪しかった席）。なければ null */
  private botSuspect(player: Player): number | null {
    const match = this.match;
    if (!match || !player.mind) return null;
    const cands = [...player.mind.evidence]
      .filter(([seat, e]) => e > 0 && seat !== player.seat && !match.seats[seat]?.forfeited && !match.seats[seat]?.hanged)
      .map(([seat]) => seat);
    return cands.length > 0 ? (cands[Math.floor(this.rng() * cands.length)] ?? null) : null;
  }

  /**
   * Botの確認（受付の始まりに呼ぶ）。連続が途切れたあと、まだ手がかりがなければ、まだ見ていない席を1人ずつ確かめる。
   * 性格で選んだ方だけを使う：所持金確認なら1回、前のゲームの出資額の確認なら手がかりが出るまで買う
   * （所持金の4分の1を超える値段なら買わない）。いつも0円のBotは確かめない
   */
  private botCheck(player: Player): void {
    const match = this.match;
    const mind = player.mind;
    if (!match || !mind || this.kind === "tutorial" || mind.kind === "freeRider" || match.seats[player.seat]?.forfeited) return;
    if (this.history.at(-1)?.streakAfter !== 0) return;
    const unchecked = () =>
      match.seats.map((s, i) => ({ s, i })).filter(({ s, i }) => i !== player.seat && !s.forfeited && !s.hanged && !mind.evidence.has(i));
    const pick = () => {
      const c = unchecked();
      return c.length > 0 ? (c[Math.floor(this.rng() * c.length)]?.i ?? null) : null;
    };
    if (!mind.buysLastCheck) {
      if (player.moneyChecksLeft <= 0 || this.botSuspect(player) !== null) return;
      const target = pick();
      if (target === null) return;
      const r = this.checkMoneyOf(player, target);
      // 自分より1割5分以上多ければ怪しい（ただ乗りの分だけ多くなる）
      if (r.ok) mind.evidence.set(target, r.value > (this.match?.seats[player.seat]?.money ?? 0) * 1.15 ? 1 : -1);
      return;
    }
    while (this.botSuspect(player) === null) {
      const price = this.lastCheckPrice(player);
      const money = this.match?.seats[player.seat]?.money ?? 0;
      if (price === null || price * 4 > money) return;
      const target = pick();
      if (target === null) return;
      const r = this.checkLastOf(player, target);
      if (!r.ok) return;
      // 0円なら怪しい。出していれば、全額だったかまでは読まない
      mind.evidence.set(target, r.value.amount === 0 ? 1 : -1);
    }
  }

  /** 投票イベントで、票を入れたか（手がかりがないBotが票を入れないと決めた場合を含む） */
  private hasVoted(seat: number): boolean {
    return this.ballots.has(seat) || this.abstained.has(seat);
  }

  /** 退室・切断。待機中なら部屋から外し、試合中なら離席中として扱う */
  leave(id: string): void {
    const i = this.players.findIndex((p) => p.id === id);
    if (i < 0) return;
    if (this.phase === "waiting") this.players.splice(i, 1);
    else {
      const p = this.players[i];
      if (p) p.connected = false;
    }
  }

  private start(now: number): void {
    // 席番号は入室順ではなくランダム（番号から相手を推測されにくくする）
    const seats = shuffled(
      this.players.map((_, i) => i),
      this.rng,
    );
    this.players.forEach((p, i) => {
      p.seat = seats[i] ?? i;
      p.moneyChecksLeft = this.config.moneyChecksPerMatch;
      p.lastChecksBought = 0;
    });
    this.players.sort((a, b) => a.seat - b.seat);
    this.match = newMatch(this.config.rules, this.config.players);
    this.phase = "playing";
    this.deadline = now + this.config.thinkMs;
    this.beginAccepting(now);
  }

  /** 試合中の操作の前提。投票イベント中は出資の操作（入力・確定）ができない。所持金確認はできる */
  private playing(id: string, allowDuringVote = false): Result<{ player: Player; match: MatchState }> {
    const player = this.players.find((p) => p.id === id);
    if (!player) return err("この部屋の参加者ではありません");
    if (this.phase !== "playing" || !this.match) return err("試合中ではありません");
    if (this.match.seats[player.seat]?.forfeited) return err("棄権しています");
    if (this.stage === "revealing") return err("集計中です");
    if (this.stage === "voting" && !allowDuringVote) return err("投票中は出資の操作ができません");
    return ok({ player, match: this.match });
  }

  /** 出資額の入力。締め切りまで何度でも変えられる。変えたら確定は取り消し */
  setInput(id: string, amount: number): Result {
    const r = this.playing(id);
    if (!r.ok) return r;
    const money = r.value.match.seats[r.value.player.seat]?.money ?? 0;
    if (!Number.isInteger(amount) || amount < 0 || amount > money) return err(`出資額は0〜${money}万の整数です`);
    const guard = this.tutorialGuard(r.value.player, "input", amount);
    if (guard) return err(guard);
    r.value.player.input = amount;
    r.value.player.confirmed = false;
    return ok(undefined);
  }

  /** 確定・確定の取り消し。入力していなければ0円で確定する */
  confirm(id: string, confirmed = true): Result {
    const r = this.playing(id);
    if (!r.ok) return r;
    if (confirmed) {
      const guard = this.tutorialGuard(r.value.player, "confirm");
      if (guard) return err(guard);
    }
    if (confirmed && r.value.player.input === null) r.value.player.input = 0;
    r.value.player.confirmed = confirmed;
    return ok(undefined);
  }

  /** 所持金確認：相手の「ゲーム開始時の」所持金。入力中の出資額は反映しない。相手には通知しない */
  checkMoney(id: string, targetSeat: number): Result<number> {
    const player = this.players.find((p) => p.id === id && !p.bot);
    if (!player) return err("この部屋の参加者ではありません");
    return this.checkMoneyOf(player, targetSeat);
  }

  private checkMoneyOf(player: Player, targetSeat: number): Result<number> {
    const r = this.playing(player.id, true);
    if (!r.ok) return r;
    const { match } = r.value;
    if (player.lastChecksBought > 0) return err("この試合では、前のゲームの出資額の確認を選んだので、所持金確認は使えません");
    if (player.moneyChecksLeft <= 0) return err("所持金確認は、この試合ではもう使いました");
    const target = match.seats[targetSeat];
    if (!target || targetSeat === player.seat) return err("確認できない席です");
    const guard = this.tutorialGuard(player, "check", targetSeat);
    if (guard) return err(guard);
    if (this.kind === "tutorial") this.tutorialChecked = true;
    player.moneyChecksLeft--;
    return ok(target.money);
  }

  /** 次に前のゲームの出資額の確認を買うときの値段（万円）。買えなければ null */
  private lastCheckPrice(player: Player): number | null {
    if (this.kind === "tutorial") return null;
    if (player.moneyChecksLeft < this.config.moneyChecksPerMatch) return null; // 所持金確認を使った
    const bp = this.config.lastCheckPricesBp[player.lastChecksBought];
    if (bp === undefined) return null;
    return Math.floor((this.config.rules.stake * bp) / BP);
  }

  /**
   * 前のゲームの出資額の確認：試合内所持金で買い、相手が直前のゲームに出した額を見る。相手には通知しない。
   * 所持金確認とはどちらか一方しか使えない。買うたびに値段が上がる。払ったお金は運営に入る
   */
  checkLast(id: string, targetSeat: number): Result<{ game: number; amount: number; price: number }> {
    const player = this.players.find((p) => p.id === id && !p.bot);
    if (!player) return err("この部屋の参加者ではありません");
    return this.checkLastOf(player, targetSeat);
  }

  private checkLastOf(player: Player, targetSeat: number): Result<{ game: number; amount: number; price: number }> {
    const r = this.playing(player.id, true);
    if (!r.ok) return r;
    const { match } = r.value;
    if (this.kind === "tutorial") return err("チュートリアルでは使えません");
    if (player.moneyChecksLeft < this.config.moneyChecksPerMatch) {
      return err("この試合では所持金確認を使ったので、前のゲームの出資額の確認は買えません");
    }
    const price = this.lastCheckPrice(player);
    if (price === null) return err("前のゲームの出資額の確認は、この試合ではもう買えません");
    const last = this.history.at(-1);
    if (!last) return err("まだ前のゲームがありません");
    if (targetSeat === player.seat || !match.seats[targetSeat]) return err("確認できない席です");
    const seen = last.seats[targetSeat];
    if (!seen || match.seats[targetSeat]?.forfeited) return err("その席は前のゲームに参加していません");
    const money = match.seats[player.seat]?.money ?? 0;
    if (money < price) return err(`所持金が足りません（${price}万かかります）`);
    this.match = payFromSeat(match, player.seat, price);
    player.lastChecksBought++;
    // 入力中の出資額が所持金を超えたら、所持金まで下げる（全額のつもりなら全額のまま）
    if (player.input !== null && player.input > money - price) player.input = money - price;
    return ok({ game: this.history.length - 1, amount: seen.contribution, price });
  }

  /**
   * 時間を進める。状態が変わったら true。
   * 1. 賛成の受付の締め切りを過ぎたら、2人以上なら投票イベントを始め、そうでなければ提案を消す
   * 2. 投票イベント中：全員が投票したか、時間が来たら集計して吊り、出資の受付に戻る（時計は止めていない）
   * 3. 受付中：締め切りを過ぎたか、参加中の全員が確定していたら締め切って、集計中にする
   *    （賛成の受付中は、全員確定でも早く締め切らない）
   * 4. 集計中：表示の時刻になったら、結果を反映して次のゲーム（または試合終了）へ
   * 間が0なら、3と4が同じ呼び出しで続けて起きる
   */
  tick(now: number): boolean {
    if (this.phase !== "playing" || !this.match) return false;
    let changed = false;
    const active = () => this.players.filter((p) => !this.match?.seats[p.seat]?.forfeited);
    if (this.stage === "accepting" && this.proposal && now >= this.proposal.endsAt) {
      this.resolveProposal(Math.min(now, this.proposal.endsAt));
      changed = true;
    }
    if (this.stage === "voting") {
      // 途中でBotに引き継がれた席なども、票を入れる
      for (const p of active()) if (p.bot && !this.hasVoted(p.seat)) this.botVote(p, now);
      const allVoted = active().every((p) => this.hasVoted(p.seat));
      const timeUp = now >= (this.voteEndsAt ?? now) || (this.deadline !== null && now >= this.deadline);
      if (allVoted || timeUp) {
        this.endVoting(now);
        changed = true;
      }
    }
    if (this.stage === "accepting" && this.deadline !== null) {
      const players = active();
      // 人間が全員確定したら、Botも少しあとに確定する（Botが早期進行を止めないように）
      const humans = players.filter((p) => !p.bot);
      if (humans.length > 0 && humans.every((p) => p.confirmed)) {
        for (const p of players) {
          if (p.bot && !p.confirmed && p.botConfirmAt !== null) p.botConfirmAt = Math.min(p.botConfirmAt, now + this.config.botQuickMs);
        }
      }
      for (const p of players) {
        if (p.bot && !p.confirmed && p.botConfirmAt !== null && now >= p.botConfirmAt) {
          p.confirmed = true;
          changed = true;
        }
      }
      const allConfirmed = players.length > 0 && players.every((p) => p.confirmed);
      if ((allConfirmed && !this.proposal) || now >= this.deadline) {
        this.close(now);
        changed = true;
      }
    }
    if (this.stage === "revealing" && this.revealAt !== null && now >= this.revealAt) {
      this.reveal(this.revealAt);
      changed = true;
    }
    return changed;
  }

  /** 締め切り：出資を確定して計算はしておくが、結果は表示の時刻まで出さない */
  private close(now: number): void {
    if (!this.match) return;
    // 練習試合：このまま締め切ると棄権になる人は、先にBotへ引き継ぐ（練習では棄権にしない）
    if (this.kind === "practice") {
      const limit = this.config.rules.absentForfeitGames;
      for (const p of this.players) {
        const seat = this.match.seats[p.seat];
        if (p.bot || p.input !== null || !seat || seat.forfeited) continue;
        if (seat.absentStreak + 1 >= limit) this.handToBot(p, now);
      }
    }
    const inputs: Contribution[] = this.players.map((p) => p.input);
    this.pending = resolveGame(this.config.rules, this.match, inputs);
    this.proposal = null;
    for (const p of this.players) {
      p.input = null;
      p.confirmed = false;
    }
    this.stage = "revealing";
    this.deadline = null;
    this.revealAt = now + this.config.revealDelayMs;
  }

  /** 結果の表示：4人そろって同じ時刻に。次のゲームの締め切りも表示の時刻から数える */
  private reveal(at: number): void {
    if (!this.pending) return;
    const { state, result } = this.pending;
    this.pending = null;
    this.match = state;
    this.history.push(result);
    this.stage = "accepting";
    this.revealAt = null;
    if (state.finished) {
      this.phase = "finished";
      this.deadline = null;
      this.nextFee = nextFeeOf(this.config.rules, {
        money: 0,
        draw: state.draw,
        bonusTotalYen: state.bonusTotalYen,
        remainderYen: state.remainderYen,
      }).fee;
    } else {
      this.deadline = at + this.config.thinkMs;
      this.beginAccepting(at);
    }
  }

  /** 参加者ごとの画面に出す情報 */
  viewFor(id: string): Result<RoomView> {
    if (this.joining.includes(id)) {
      return ok({ phase: "waiting", joined: this.humanIds().length, players: this.config.players, joiningNextGame: true });
    }
    if (this.phase === "waiting") {
      if (!this.players.some((p) => p.id === id)) return err("この部屋の参加者ではありません");
      return ok({ phase: "waiting", joined: this.players.length, players: this.config.players });
    }
    const player = this.players.find((p) => p.id === id && !p.bot);
    const match = this.match;
    if (!player || !match) return err("この部屋の参加者ではありません");
    const mySeat = match.seats[player.seat];
    const money = mySeat?.money ?? 0;
    const activeMoney = match.seats.filter((s) => !s.forfeited).map((s) => s.money);
    const lastResult = this.history.at(-1);
    const lastMine = lastResult?.seats[player.seat];

    let finished: FinishedView | null = null;
    if (this.phase === "finished") {
      finished = {
        draw: match.draw,
        money,
        rank: 1 + match.seats.filter((s) => s.money > money).length,
        nextFee: this.nextFee ?? this.config.rules.stake,
        record: this.history.map((g) => g.seats.map((s) => (s ? s.contribution : null))),
        votes: [...this.votes],
      };
    }

    return ok({
      phase: this.phase,
      kind: this.kind,
      stage: this.stage,
      revealAt: this.revealAt,
      you: {
        seat: player.seat,
        money,
        input: player.input,
        confirmed: player.confirmed,
        forfeited: mySeat?.forfeited ?? false,
        moneyChecksLeft: player.lastChecksBought > 0 ? 0 : player.moneyChecksLeft,
        lastCheck: { bought: player.lastChecksBought, nextPrice: this.lastCheckPrice(player) },
      },
      game: match.gamesPlayed,
      gamesPerMatch: this.config.rules.gamesPerMatch,
      outcomes: this.history.map((g) => g.kind === "allIn"),
      thinkMs: this.config.thinkMs,
      streak: match.streak,
      drawStreak: this.config.rules.drawStreak,
      poolYen: match.poolYen,
      deadline: this.deadline,
      isTop: !mySeat?.forfeited && money >= Math.max(...activeMoney),
      seats: this.players.map((p) => ({
        seat: p.seat,
        connected: p.connected,
        confirmed: p.confirmed,
        forfeited: match.seats[p.seat]?.forfeited ?? false,
        bot: p.bot !== null,
        hanged: match.seats[p.seat]?.hanged ?? false,
      })),
      vote: {
        right: player.voteRight,
        proposed: this.proposedThisGame.has(player.seat),
        cutoffMs: this.config.voteCutoffMs,
        proposal: this.proposal
          ? { endsAt: this.proposal.endsAt, windowMs: this.config.proposalWindowMs, mine: this.proposal.proposer === player.seat }
          : null,
        mySupport: this.proposal?.supporters.has(player.seat) ?? false,
        open: this.stage === "voting",
        endsAt: this.voteEndsAt !== null && Number.isFinite(this.voteEndsAt) ? this.voteEndsAt : null,
        myBallot: this.ballots.get(player.seat) ?? null,
        last: this.votes.at(-1) ?? null,
      },
      tutorial: this.tutorialView(),
      last:
        lastResult && lastMine
          ? {
              moneyBefore: lastMine.moneyBefore,
              contribution: lastMine.contribution,
              distributionYen: lastMine.distributionYen,
              bonusYen: lastMine.bonusYen,
              penaltyYen: lastMine.penaltyYen ?? 0,
              poolYen: lastMine.poolYen ?? 0,
              moneyAfter: lastMine.moneyAfter,
              streakAfter: lastResult.streakAfter,
            }
          : null,
      finished,
    });
  }

  /**
   * チャットを送る。試合中と、試合後の結果発表中に使える（席番号が決まっている間）。
   * 参加者に見せるのは伏せ字の後の文章だけ。元の文章は運営用に残す
   */
  sendChat(id: string, raw: string, now: number): Result<ChatMessage> {
    const player = this.players.find((p) => p.id === id && !p.bot);
    if (!player) return err("この部屋の参加者ではありません");
    if (this.phase === "waiting") return err("試合が始まってから話せます");
    const cleaned = cleanChatText(raw, this.config.chat);
    if (!cleaned.ok) return cleaned;
    if (!this.chatLimiter.take(id, now)) return err("少し間をあけてから送ってください");
    const message: ChatMessage = { id: this.nextChatId++, seat: player.seat, text: cleaned.text, at: now };
    this.chatLog.push({ ...message, original: raw, playerId: id, masked: cleaned.masked });
    if (this.chatLog.length > this.config.chat.maxHistory) this.chatLog.shift();
    return ok(message);
  }

  /** 参加者に見せるチャットの履歴（伏せ字の後） */
  chatHistory(): ChatMessage[] {
    return this.chatLog.map(({ id, seat, text, at }) => ({ id, seat, text, at }));
  }

  /** 運営用：元の文章と送った人を含む記録（モデレーション・保存用） */
  chatRecordForOperator(): readonly StoredChatMessage[] {
    return this.chatLog;
  }

  /** 席の割り当て（試合が始まってから）。Botの席も含む。resident はBot住人（人生のお金が動く） */
  seatAssignments(): { playerId: string; seat: number; bot: boolean; resident: boolean }[] {
    if (this.phase === "waiting") return [];
    return this.players.map((p) => ({ playerId: p.id, seat: p.seat, bot: p.bot !== null, resident: p.resident }));
  }

  private tutorialView(): { text: string; focus: TutorialFocus[]; seat: number | null } | null {
    if (this.kind !== "tutorial" || !this.match) return null;
    if (this.phase === "finished") return { text: "Drawで試合が終わりました。「ロビーへ」を押してください。", focus: ["lobby"], seat: null };
    const step = this.tutorialStep();
    if (!step) return null;
    const betrayer = this.betrayerSeat();
    const action = this.tutorialAction(step);
    const onSeat = action === "check" || action === "vote";
    const focus: TutorialFocus[] = [...(step.points ?? []), ...(action ? [action] : []), ...(action === "vote" ? (["voteBar"] as const) : [])];
    return { text: fillText(step.text, seatLabel(betrayer)), focus, seat: onSeat ? betrayer : null };
  }

  /** チュートリアルで次にする操作（台本の順：所持金確認 → 投票 → 出資額 → 確定）。集計中や確定のあとは null */
  private tutorialAction(step: TutorialStep): TutorialFocus | null {
    const human = this.players.find((p) => !p.bot);
    const match = this.match;
    if (!human || !match || this.stage === "revealing") return null;
    if (step.check && !this.tutorialChecked) return "check";
    if (this.stage === "voting") return this.ballots.has(human.seat) ? null : "vote";
    const want = step.you === "all" ? (match.seats[human.seat]?.money ?? 0) : 0;
    if (human.input !== want) return step.you === "all" ? "allIn" : "zero";
    return human.confirmed ? null : "confirm";
  }

  /** 試合の結果のまとめ。試合が始まる前は null。途中なら、その時点まで */
  summary(): MatchSummary | null {
    const match = this.match;
    if (!match) return null;
    return {
      seats: this.players.map((p) => ({
        playerId: p.id,
        seat: p.seat,
        money: match.seats[p.seat]?.money ?? 0,
        bot: p.bot !== null,
        resident: p.resident,
        forfeited: match.seats[p.seat]?.forfeited === true,
      })),
      draw: match.draw,
      bonusTotalYen: match.bonusTotalYen,
      remainderYen: match.remainderYen,
      games: [...this.history],
      votes: [...this.votes],
    };
  }

  /** 部屋にいる人間の id（途中参加を待っている人を含む。Botは含まない） */
  playerIds(): string[] {
    return [...this.humanIds(), ...this.joining];
  }

  /** 席に座っている人間の id */
  humanIds(): string[] {
    return this.players.filter((p) => !p.bot).map((p) => p.id);
  }
}

function newPlayer(id: string): Player {
  return { id, seat: -1, connected: true, input: null, confirmed: false, moneyChecksLeft: 0, lastChecksBought: 0, bot: null, mind: null, resident: false, botConfirmAt: null, voteRight: true };
}
