/**
 * ストア：データをどう保存し、どう読むか（設計：claude/設計_epic-life.md 3・4章）
 *
 * - お金の計算はしない（Rules の仕事）。いつ・どの順番で処理するかも決めない（LifeService の仕事）
 * - 読み書きはすべてトランザクション（tx）の中で行う。tx の関数が例外を投げたら、何も書かれない
 * - メモリ版（テスト用）と PostgreSQL 版がある。同じ契約テスト（contract.ts）を通す
 */
import type { GameResult, LifeMoney } from "@gishin-ankin/rules";

/** Bot住人のアカウントの discord_id の頭（Discord の id とは重ならない） */
export const RESIDENT_PREFIX = "resident:";

export type Account = {
  id: string;
  discordId: string;
  displayName: string;
  createdAt: Date;
};

export type Session = {
  tokenHash: string;
  accountId: string;
  createdAt: Date;
  expiresAt: Date;
};

export type LifeStatus = "alive" | "ended";

export type Life = LifeMoney & {
  id: string;
  accountId: string;
  status: LifeStatus;
  /** 入っている試合。入場で埋め、試合後の処理（または無効）で空にする */
  currentMatchId: string | null;
  matchesPlayed: number;
  startedAt: Date;
  endedAt: Date | null;
};

/** 持ち物（決定事項6-1）。人生ごとに持つ */
export type LifeItem = {
  lifeId: string;
  item: string;
  /** 払った額（万円）。最初から持っていた物は0 */
  price: number;
  boughtAt: Date;
};

/** 鉱石（1個ずつ）。stock：運営の在庫／owned：人生が持っている／seized：差し押さえ（在庫に戻るのを待っている） */
export type OreState = "stock" | "owned" | "seized";
export type Ore = {
  id: string;
  kind: string;
  state: OreState;
  /** owned のときだけ */
  lifeId: string | null;
  /** 買った値段（万円）。owned のときだけ */
  paid: number | null;
  /** 担保評価額（万円）。買ったときに固定。owned のときだけ */
  collateral: number | null;
  boughtAt: Date | null;
  minedAt: Date;
};

/** 種類ごとの相場 */
export type OreMarketRow = {
  kind: string;
  price: number;
  /** 差し押さえた鉱石を在庫に戻す速さの端数（1000分の1個単位） */
  seizedCreditMilli: number;
  updatedAt: Date;
};

export type MatchKind = "real" | "practice" | "tutorial";
export type MatchStatus = "in_progress" | "finished" | "void";

/** 牌譜。形を変えるときは v を上げ、古い版も読めるようにする */
/** votes：投票が開かれたゲームと吊られた席（投票を入れる前の記録にはない） */
export type MatchRecord = { v: 1; games: GameResult[]; votes?: { game: number; hangedSeat: number | null }[] };

export type Match = {
  id: string;
  kind: MatchKind;
  status: MatchStatus;
  startedAt: Date;
  endedAt: Date | null;
  draw: boolean;
  bonusTotalYen: number;
  remainderYen: number;
  record: MatchRecord;
};

/** 試合の終わり方（終了・無効）に合わせて書く項目 */
export type MatchClose = {
  endedAt: Date;
  draw: boolean;
  bonusTotalYen: number;
  remainderYen: number;
  record: MatchRecord;
};

/** 入場前の人生の状態と、入場で払った・借りた額 */
export type SeatEntry = {
  cashBefore: number;
  debtBefore: number;
  interestAccYenBefore: number;
  fee: number;
  borrowed: number;
};

/** 試合後の処理の結果 */
export type SeatSettlement = {
  moneyOut: number;
  bonusReceivedYen: number;
  interestAdded: number;
  repaid: number;
  nextFee: number;
  lifeEnded: boolean;
  cashAfter: number;
  debtAfter: number;
  interestAccYenAfter: number;
};

export type MatchSeat = {
  matchId: string;
  seat: number;
  /** Botの席は null */
  accountId: string | null;
  /** 人生のお金が動かない席（練習試合・Bot）は null */
  lifeId: string | null;
  /** lifeId があるときは必ず入る */
  entry: SeatEntry | null;
  /** 試合後の処理が終わるまでは null */
  settlement: SeatSettlement | null;
};

export type ChatRecord = {
  id: number;
  matchId: string;
  seat: number;
  accountId: string | null;
  /** 伏せ字の後（表示用） */
  text: string;
  /** 伏せ字の前（運営用）。伏せ字がなかったときは null */
  original: string | null;
  createdAt: Date;
};

/** 賞賛（記録して本人に表示するだけ。処分の判断には使わない） */
export type Praise = { matchId: string; fromAccount: string; toAccount: string; createdAt: Date };

/** 通報（運営が目で見て判断する） */
export type Report = {
  matchId: string;
  fromAccount: string;
  toAccount: string;
  seat: number;
  status: "open" | "resolved";
  decision: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
};

/**
 * 処分と棄権の段階（決定事項8章・10章）。アカウントにつき1行。人生をまたいで引き継ぐ。
 * 段階は違反・棄権をした時点のもの。日がたって下がる分は、読むたびに計算する（standing.ts）
 */
export type Standing = {
  accountId: string;
  warningLevel: number;
  /** 重大な違反で決まった、下がらない段階 */
  warningFloor: number;
  warningAt: Date | null;
  forfeitLevel: number;
  forfeitAt: Date | null;
  /** この時刻まで試合を探せない */
  blockedUntil: Date | null;
  blockedReason: "warning" | "forfeit" | null;
};

export type SanctionKind = "warning" | "serious" | "forfeit";

/** 処分・棄権の記録 */
export type Sanction = {
  id: number;
  accountId: string;
  kind: SanctionKind;
  /** この記録で上がったあとの段階 */
  level: number;
  waitMinutes: number;
  matchId: string | null;
  /** 本人に見せる理由（運営が書く） */
  note: string | null;
  createdAt: Date;
  /** 本人が知らせを見た時刻 */
  seenAt: Date | null;
};

export type ChatHold = {
  matchId: string;
  reason: string;
  /** null なら期限なし */
  holdUntil: Date | null;
  createdAt: Date;
};

/** 一意の制約・CHECK制約に引っかかったとき */
export class StoreConflictError extends Error {
  readonly constraint: string;
  constructor(constraint: string, message?: string) {
    super(message ?? `制約に違反しました: ${constraint}`);
    this.name = "StoreConflictError";
    this.constraint = constraint;
  }
}

export interface Tx {
  // アカウント
  createAccount(account: Account): Promise<void>;
  getAccount(id: string): Promise<Account | null>;
  findAccountByDiscordId(discordId: string): Promise<Account | null>;
  updateAccountName(id: string, displayName: string): Promise<void>;
  /** Bot住人のアカウント（discord_id が 'resident:' で始まる）。作った順 */
  listResidentAccounts(): Promise<Account[]>;

  // Bot住人の頭（形は rules の ResidentBrain。ストアは中身を見ない）
  getResidentBrain(accountId: string): Promise<unknown>;
  putResidentBrain(accountId: string, brain: unknown, at: Date): Promise<void>;

  // ログイン状態
  createSession(session: Session): Promise<void>;
  /** 期限内のセッションだけを返す */
  findSession(tokenHash: string, now: Date): Promise<Session | null>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteExpiredSessions(now: Date): Promise<number>;

  // 人生
  createLife(life: Life): Promise<void>;
  getLife(id: string): Promise<Life | null>;
  findAliveLife(accountId: string): Promise<Life | null>;
  /** いちばん新しい人生（終わったものを含む）。人生がまだなければ null */
  findLatestLife(accountId: string): Promise<Life | null>;
  /**
   * 人生を固定して読む（同じ人生を読もうとする別のトランザクションは、このトランザクションが終わるまで待つ）。
   * 見つからない id は結果に含めない。順番は id の順
   */
  lockLives(ids: readonly string[]): Promise<Life[]>;
  updateLife(life: Life): Promise<void>;
  /** 生存中の人生すべて（純資産の順位に使う） */
  listAliveLives(): Promise<Life[]>;

  // 持ち物
  /** 同じ人生が同じ物をすでに持っていれば StoreConflictError */
  addLifeItem(item: LifeItem): Promise<void>;
  /** 買った順 */
  listLifeItems(lifeId: string): Promise<LifeItem[]>;

  // 鉱石
  createOre(ore: Ore): Promise<void>;
  updateOre(ore: Ore): Promise<void>;
  /** 人生が持っている鉱石（買った順） */
  listOwnedOres(lifeId: string): Promise<Ore[]>;
  /** 生存中の人生が持っている鉱石すべて（純資産の順位に使う） */
  listAllOwnedOres(): Promise<Ore[]>;
  /** その状態・種類の数 */
  countOres(state: OreState, kind: string): Promise<number>;
  /**
   * その状態（と種類）の鉱石を1個、ほかのトランザクションに取られないように固定して取り出す（古い順）。
   * なければ null
   */
  takeOre(state: OreState, kind: string | null): Promise<Ore | null>;
  /** 人生が持っている鉱石をすべて差し押さえにする。差し押さえた数を返す */
  seizeOres(lifeId: string): Promise<number>;
  listMarket(): Promise<OreMarketRow[]>;
  /** 相場の履歴に1行足す */
  addPriceHistory(kind: string, price: number, at: Date): Promise<void>;
  /** 相場の履歴（新しいほうから limit 件を、古い順に並べて） */
  listPriceHistory(kind: string, limit: number): Promise<number[]>;
  /** 種類ごとに書く（なければ作る） */
  saveMarket(row: OreMarketRow): Promise<void>;
  /** 人生の取引の相場（種類 → 万円）。まだなければ空 */
  getQuote(lifeId: string): Promise<Map<string, number>>;
  setQuote(lifeId: string, prices: ReadonlyMap<string, number>): Promise<void>;

  // 試合
  /** 同じ id がすでにあれば StoreConflictError */
  createMatch(match: Match): Promise<void>;
  getMatch(id: string): Promise<Match | null>;
  /**
   * 状態が from のときだけ to に変え、終わり方の項目を書く。変えたら true。
   * 試合の終了・無効を二重に処理しないために使う（設計 4-2）
   */
  closeMatch(id: string, from: MatchStatus, to: MatchStatus, close: MatchClose): Promise<boolean>;
  listMatchIds(status: MatchStatus, kinds: readonly MatchKind[]): Promise<string[]>;

  // 試合の席
  /** 同じ (試合, 席) か (試合, 人生) がすでにあれば StoreConflictError */
  createSeats(seats: readonly MatchSeat[]): Promise<void>;
  getSeats(matchId: string): Promise<MatchSeat[]>;
  /** その人生が座った席（人生のお金が動いた試合だけ）。試合が始まった順 */
  listSeatsOfLife(lifeId: string): Promise<MatchSeat[]>;
  setSeatSettlement(matchId: string, seat: number, settlement: SeatSettlement): Promise<void>;

  // チャット
  addChatMessage(message: Omit<ChatRecord, "id">): Promise<ChatRecord>;
  listChatMessages(matchId: string): Promise<ChatRecord[]>;
  addChatHold(hold: ChatHold): Promise<void>;

  /** そのアカウントのチャット（since より後、新しい順に limit 件） */
  listChatOfAccount(accountId: string, since: Date, limit: number): Promise<ChatRecord[]>;

  // 賞賛・通報（同じ試合で同じ相手へ2回目は StoreConflictError）
  addPraise(praise: Praise): Promise<void>;

  // BGM（音声データ。公開のリポジトリに置けないのでDBに持つ）
  getBgm(scene: string): Promise<{ title: string; data: Uint8Array } | null>;
  putBgm(scene: string, title: string, data: Uint8Array, at: Date): Promise<void>;
  addReport(report: Report): Promise<void>;
  /** 通報（status を指定すればその状態だけ）。新しい順に limit 件 */
  listReports(status: Report["status"] | null, limit: number): Promise<Report[]>;
  /** ある試合で、ある相手への通報すべて（来た順） */
  listReportsAbout(matchId: string, toAccount: string): Promise<Report[]>;
  /** 確認待ちの通報を対応済みにする。変えた数を返す */
  resolveReports(matchId: string, toAccount: string, decision: string, at: Date): Promise<number>;

  // 処分と棄権
  /** まだ行がなければ null */
  getStanding(accountId: string): Promise<Standing | null>;
  /** なければ作る */
  putStanding(standing: Standing): Promise<void>;
  /**
   * 段階を固定して読む（行がなければ空の行を作ってから）。同じアカウントの段階を読み書きする別のトランザクションは、
   * このトランザクションが終わるまで待つ。処分・棄権を同時に2つ処理して、段階を取りこぼさないために使う
   */
  lockStanding(accountId: string): Promise<Standing>;
  addSanction(sanction: Omit<Sanction, "id">): Promise<Sanction>;
  /** 古い順 */
  listSanctions(accountId: string): Promise<Sanction[]>;
  /** まだ見ていない知らせを、見たことにする */
  markSanctionsSeen(accountId: string, at: Date): Promise<void>;
  /** そのアカウントの人生（始まった順。運営が履歴を見るため） */
  listLivesOfAccount(accountId: string): Promise<Life[]>;
  /** そのアカウントが受けた賞賛の数（人生をまたいで数える） */
  countPraisesTo(accountId: string): Promise<number>;
  /** before より前のチャットを消す。期限内（now より後、または期限なし）の印がある試合の分は残す */
  deleteExpiredChat(before: Date, now: Date): Promise<number>;
}

export interface Store {
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
