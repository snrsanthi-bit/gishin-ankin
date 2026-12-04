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
  DEFAULT_CONFIG,
  PRACTICE_BOT_KINDS,
  botViewOf,
  createBot,
  createRng,
  newMatch,
  nextFeeOf,
  hangSeat,
  resolveGame,
  shuffled,
  type Contribution,
  type GameResult,
  type Bot,
  type MatchState,
  type Rng,
  type RulesConfig,
} from "@gishin-ankin/rules";
import { fillText, stepOf, type TutorialStep } from "./tutorial.ts";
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
  rules: RulesConfig;
  chat: ChatConfig;
  /** Botが確定を押すまでの時間（受付開始から、この範囲でばらつかせる。性格とは関係なく決める） */
  botConfirmMinMs: number;
  botConfirmMaxMs: number;
  /** 人間が全員確定したあと、Botが確定を押すまでの最大の時間（全員確定による早期進行を止めないため） */
  botQuickMs: number;
  /** 投票が始まるのに必要な「開く」の賛成の数（決定事項3-3） */
  voteProposalsNeeded: number;
  /** 吊るのに必要な票の数（一番多い席がこれ以上。同数なら吊らない） */
  votesToHang: number;
};

export const DEFAULT_ROOM_CONFIG: RoomConfig = {
  players: 4,
  thinkMs: 180_000,
  revealDelayMs: 2_500,
  moneyChecksPerMatch: 1,
  rules: DEFAULT_CONFIG,
  chat: DEFAULT_CHAT_CONFIG,
  botConfirmMinMs: 5_000,
  botConfirmMaxMs: 60_000,
  botQuickMs: 3_000,
  voteProposalsNeeded: 2,
  votesToHang: 2,
};

/** 本番か練習試合か。練習試合ではお金が動かず、空いた席にBotが座る */
/** real：本番／practice：練習試合（Bot入り、お金は動かない）／tutorial：チュートリアル（Bot入り、台本どおり。お金は動く） */
/** 席の名前（画面と同じ「P1〜P4」） */
const seatLabel = (seat: number): string => `P${seat + 1}`;

export type RoomKind = "real" | "practice" | "tutorial";

/** Botの id の頭につける印（アカウントの id とは重ならない） */
export const BOT_ID_PREFIX = "bot:";

export type RoomPhase = "waiting" | "playing" | "finished";

/** 試合中の段階：出資の受付中か、締め切って集計中（結果表示待ち）か */
export type RoomStage = "accepting" | "revealing";

type Player = {
  id: string;
  /** 席番号（0から）。4人そろうまでは -1 */
  seat: number;
  connected: boolean;
  /** 入力中の出資額。一度も入力していなければ null（締め切りで不在＝0円扱い） */
  input: number | null;
  confirmed: boolean;
  moneyChecksLeft: number;
  /** Botならその頭。人間なら null */
  bot: Bot | null;
  /** Botが確定を押す時刻 */
  botConfirmAt: number | null;
  /** 投票権（1試合に1回）。「投票を開く」に賛成して投票が始まると失う（決定事項3-3） */
  voteRight: boolean;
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

/** 投票（決定事項3-3）の画面情報 */
export type VoteView = {
  /** 自分の投票権が残っているか */
  right: boolean;
  /** このゲームで「投票を開く」に賛成した人数（誰かは出さない） */
  proposals: number;
  /** 投票が始まるのに必要な賛成の数 */
  needed: number;
  /** 自分が賛成しているか */
  myProposal: boolean;
  /** このゲームで投票が開いているか（締め切りで集計し、結果発表で吊られた席を出す） */
  open: boolean;
  /** 自分が票を入れた席 */
  myBallot: number | null;
  /** 直前に行われた投票の結果。吊られた席がなければ null（同数や2票未満） */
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
      you: { seat: number; money: number; input: number | null; confirmed: boolean; forfeited: boolean; moneyChecksLeft: number };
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
      /** チュートリアルの案内（チュートリアルのときだけ） */
      tutorial: { text: string } | null;
      last: LastGameView | null;
      finished: FinishedView | null;
    };

/** 試合の結果のまとめ（人生のお金の処理と、DBへの保存に使う） */
export type MatchSummary = {
  seats: { playerId: string; seat: number; money: number; bot: boolean }[];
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
  /** このゲームで「投票を開く」に賛成した席 */
  private proposals = new Set<number>();
  /** このゲームで投票が開いているか */
  private voteOpen = false;
  /** 投票：票を入れた席 → 入れた先の席 */
  private ballots = new Map<number, number>();
  /** 締め切りで集計したが、まだ表示していない投票の結果（表示の瞬間に吊る） */
  private pendingVote: { hangedSeat: number | null } | null = null;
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
      p.bot = this.newBot();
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
        return step.vote ? null : "このゲームでは投票しません";
      case "vote":
        return arg === this.betrayerSeat() ? null : `${betrayer} に票を入れてください`;
      case "confirm":
        if (step.check && !this.tutorialChecked) return `先に ${betrayer} の所持金を確認してください`;
        if (step.vote && !this.voteOpen) return "先に「投票を提案」を押してください";
        if (step.vote && this.ballots.get(player.seat) !== this.betrayerSeat()) return `先に ${betrayer} に票を入れてください`;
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
      p.bot = this.newBot();
      this.players.push(p);
    }
    this.start(now);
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
    player.bot = this.newBot();
    player.connected = true;
    player.moneyChecksLeft = 0;
    player.input = null;
    player.confirmed = false;
    player.botConfirmAt = null;
    if (this.phase === "playing" && this.stage === "accepting") this.prepareBot(player, now);
  }

  private newBotId(): string {
    return `${BOT_ID_PREFIX}${this.nextBotId++}`;
  }

  /** 性格は席に座るたびに選ぶ（前の試合の印象が当てにならないように） */
  private newBot(): Bot {
    const kind = PRACTICE_BOT_KINDS[Math.floor(this.rng() * PRACTICE_BOT_KINDS.length)] ?? "reader";
    return createBot(kind, this.rng);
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
    this.botVote(player);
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
      seatOwner.botConfirmAt = null;
      seatOwner.connected = true;
      seatOwner.input = null;
      seatOwner.confirmed = false;
      seatOwner.moneyChecksLeft = this.config.moneyChecksPerMatch;
    }
    // 投票の賛成・票はゲームごとに数え直す（投票権は試合を通して1回）
    this.proposals.clear();
    this.voteOpen = false;
    this.ballots.clear();
    this.tutorialChecked = false;
    for (const p of this.players) if (p.bot) this.prepareBot(p, now);
  }

  /**
   * 「投票を開く」への賛成（on=false で取り消し）。投票権のある2人以上が賛成したら投票が始まり、
   * 賛成した人は投票権を失う（決定事項3-3）
   */
  proposeVote(id: string, on: boolean): Result {
    const player = this.players.find((p) => p.id === id && !p.bot);
    if (!player) return err("この部屋の参加者ではありません");
    return this.propose(player, on);
  }

  private propose(player: Player, on: boolean): Result {
    const match = this.match;
    if (this.phase !== "playing" || !match) return err("試合中ではありません");
    if (this.stage !== "accepting") return err("集計中は提案できません");
    if (match.seats[player.seat]?.forfeited) return err("棄権した席は提案できません");
    if (this.voteOpen) return err("投票はもう始まっています");
    if (!player.voteRight) return err("投票権はもう使いました");
    if (on) {
      const guard = this.tutorialGuard(player, "propose");
      if (guard) return err(guard);
    }
    if (!on) {
      this.proposals.delete(player.seat);
      return ok(undefined);
    }
    this.proposals.add(player.seat);
    // チュートリアル：人間が提案したら、裏切っていないBotが1人賛成する
    if (this.kind === "tutorial" && !player.bot) {
      const helper = this.players.find((p) => p.bot && p.seat !== this.betrayerSeat());
      if (helper) this.proposals.add(helper.seat);
    }
    if (this.proposals.size >= this.config.voteProposalsNeeded) {
      this.voteOpen = true;
      for (const p of this.players) if (this.proposals.has(p.seat)) p.voteRight = false;
      this.proposals.clear();
    }
    return ok(undefined);
  }

  /** 投票：吊る席を選ぶ（締め切りまで変えられる）。投票権がなくても票は入れられる。自分と、もう吊られた席には入れられない */
  castVote(id: string, targetSeat: number): Result {
    const player = this.players.find((p) => p.id === id && !p.bot);
    if (!player) return err("この部屋の参加者ではありません");
    return this.ballot(player, targetSeat);
  }

  private ballot(player: Player, targetSeat: number): Result {
    const match = this.match;
    if (this.phase !== "playing" || !match) return err("試合中ではありません");
    if (this.stage !== "accepting") return err("集計中は投票できません");
    if (!this.voteOpen) return err("投票は開いていません");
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
   * Botの投票：連続が途切れたあとは「開く」に賛成しやすい。投票が開いたら、ほかの席で一番お金を持っている席に入れる
   * （人間が所持金確認や1位の通知から推理するのに近い形。外れることもある）
   */
  private botVote(player: Player): void {
    const match = this.match;
    if (!match || this.stage !== "accepting") return;
    if (this.kind === "tutorial") {
      // 台本：自分からは提案しない。投票が開いたら、裏切ったBotに入れる（裏切ったBot自身は人間に入れる）
      if (!this.voteOpen || this.ballots.has(player.seat)) return;
      const betrayer = this.betrayerSeat();
      const human = this.players.find((p) => !p.bot)?.seat ?? 0;
      this.ballots.set(player.seat, player.seat === betrayer ? human : betrayer);
      return;
    }
    if (!this.voteOpen) {
      const broke = this.history.length > 0 && this.history.at(-1)?.streakAfter === 0;
      if (broke && player.voteRight && !this.proposals.has(player.seat) && this.rng() < 0.4) this.propose(player, true);
      return;
    }
    if (this.ballots.has(player.seat)) return;
    const others = match.seats.map((s, i) => ({ s, i })).filter(({ s, i }) => i !== player.seat && !s.forfeited && !s.hanged);
    if (others.length === 0) return;
    const richest = others.reduce((a, b) => (b.s.money > a.s.money ? b : a));
    const pick = this.rng() < 0.7 ? richest : (others[Math.floor(this.rng() * others.length)] ?? richest);
    this.ballot(player, pick.i);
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
    });
    this.players.sort((a, b) => a.seat - b.seat);
    this.match = newMatch(this.config.rules, this.config.players);
    this.phase = "playing";
    this.deadline = now + this.config.thinkMs;
    this.beginAccepting(now);
  }

  private playing(id: string): Result<{ player: Player; match: MatchState }> {
    const player = this.players.find((p) => p.id === id);
    if (!player) return err("この部屋の参加者ではありません");
    if (this.phase !== "playing" || !this.match) return err("試合中ではありません");
    if (this.match.seats[player.seat]?.forfeited) return err("棄権しています");
    if (this.stage === "revealing") return err("集計中です");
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
    const r = this.playing(id);
    if (!r.ok) return r;
    const { player, match } = r.value;
    if (player.moneyChecksLeft <= 0) return err("所持金確認は、この試合ではもう使いました");
    const target = match.seats[targetSeat];
    if (!target || targetSeat === player.seat) return err("確認できない席です");
    const guard = this.tutorialGuard(player, "check", targetSeat);
    if (guard) return err(guard);
    if (this.kind === "tutorial") this.tutorialChecked = true;
    player.moneyChecksLeft--;
    return ok(target.money);
  }

  /**
   * 時間を進める。状態が変わったら true。
   * 1. 受付中：締め切りを過ぎたか、参加中の全員が確定していたら締め切って、集計中にする
   * 2. 集計中：表示の時刻になったら、結果を反映して次のゲーム（または試合終了）へ
   * 間が0なら、1と2が同じ呼び出しで続けて起きる
   */
  tick(now: number): boolean {
    if (this.phase !== "playing" || !this.match) return false;
    let changed = false;
    if (this.stage === "accepting" && this.deadline !== null) {
      const match = this.match;
      const active = this.players.filter((p) => !match.seats[p.seat]?.forfeited);
      // 人間が全員確定したら、Botも少しあとに確定する（Botが早期進行を止めないように）
      const humans = active.filter((p) => !p.bot);
      if (humans.length > 0 && humans.every((p) => p.confirmed)) {
        for (const p of active) {
          if (p.bot && !p.confirmed && p.botConfirmAt !== null) p.botConfirmAt = Math.min(p.botConfirmAt, now + this.config.botQuickMs);
        }
      }
      // 投票が開いたら、Botも票を入れる（開いたのが人間の賛成でも）
      if (this.voteOpen) for (const p of active) if (p.bot && !this.ballots.has(p.seat)) this.botVote(p);
      for (const p of active) {
        if (p.bot && !p.confirmed && p.botConfirmAt !== null && now >= p.botConfirmAt) {
          p.confirmed = true;
          changed = true;
        }
      }
      const allConfirmed = active.length > 0 && active.every((p) => p.confirmed);
      if (allConfirmed || now >= this.deadline) {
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
    this.pendingVote = this.voteOpen ? { hangedSeat: this.tallyVotes() } : null;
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
    if (this.pendingVote) {
      const { hangedSeat } = this.pendingVote;
      if (hangedSeat !== null) this.match = hangSeat(this.match, hangedSeat);
      this.votes.push({ game: this.history.length, hangedSeat });
      this.pendingVote = null;
    }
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
        moneyChecksLeft: player.moneyChecksLeft,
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
        proposals: this.proposals.size,
        needed: this.config.voteProposalsNeeded,
        myProposal: this.proposals.has(player.seat),
        open: this.voteOpen && this.stage === "accepting",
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

  /** 席の割り当て（試合が始まってから）。Botの席も含む */
  seatAssignments(): { playerId: string; seat: number; bot: boolean }[] {
    if (this.phase === "waiting") return [];
    return this.players.map((p) => ({ playerId: p.id, seat: p.seat, bot: p.bot !== null }));
  }

  private tutorialView(): { text: string } | null {
    if (this.kind !== "tutorial" || !this.match) return null;
    if (this.phase === "finished") return { text: "Drawで試合が終わりました。「ロビーへ」を押してください。" };
    const step = this.tutorialStep();
    return step ? { text: fillText(step.text, seatLabel(this.betrayerSeat())) } : null;
  }

  /** 試合の結果のまとめ。試合が始まる前は null。途中なら、その時点まで */
  summary(): MatchSummary | null {
    const match = this.match;
    if (!match) return null;
    return {
      seats: this.players.map((p) => ({ playerId: p.id, seat: p.seat, money: match.seats[p.seat]?.money ?? 0, bot: p.bot !== null })),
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
  return { id, seat: -1, connected: true, input: null, confirmed: false, moneyChecksLeft: 0, bot: null, botConfirmAt: null, voteRight: true };
}
