/**
 * PostgreSQL 版のストア。表は migrations/*.sql（pnpm db:migrate で作る）
 */
import pg from "pg";
import type { ClientBase, Pool, QueryResult, QueryResultRow } from "pg";
import {
  StoreConflictError,
  type Account,
  type ChatHold,
  type ChatRecord,
  type Life,
  type LifeItem,
  type Ore,
  type Praise,
  type Report,
  type Sanction,
  type SanctionKind,
  type Standing,
  type OreMarketRow,
  type OreState,
  type Match,
  type MatchClose,
  type MatchKind,
  type MatchRecord,
  type MatchSeat,
  type MatchStatus,
  type SeatSettlement,
  type Session,
  type Store,
  type Tx,
} from "./types.ts";

export const DEFAULT_DATABASE_URL = "postgres://gishin_ankin:gishin_ankin@localhost:54329/gishin_ankin";

// bigint（int8）を number で受け取る。お金は Number.MAX_SAFE_INTEGER に届かない前提で、届いたら止める
pg.types.setTypeParser(20, (value: string) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`bigint が大きすぎます: ${value}`);
  return n;
});

type Queryable = ClientBase;

/** 制約違反の SQLSTATE：一意 23505、外部キー 23503、CHECK 23514、NOT NULL 23502 */
const CONFLICT_CODES = new Set(["23505", "23503", "23514", "23502"]);

function toStoreError(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error && CONFLICT_CODES.has(String(error.code))) {
    const constraint = "constraint" in error && typeof error.constraint === "string" ? error.constraint : "unknown";
    const message = error instanceof Error ? error.message : undefined;
    return new StoreConflictError(constraint, message);
  }
  return error;
}

export class PostgresStore implements Store {
  private readonly pool: Pool;

  constructor(connectionString: string = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL) {
    this.pool = new pg.Pool({ connectionString });
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(new PostgresTx(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** テスト用：表を空にする */
  async truncateAll(): Promise<void> {
    await this.pool.query(
      "TRUNCATE sanctions, account_standing, resident_brains, bgm_tracks, ore_price_history, praises, reports, chat_holds, chat_messages, match_seats, life_items, life_quotes, ores, ore_market, lives, matches, sessions, accounts RESTART IDENTITY CASCADE",
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

// 行 → 値

type AccountRow = { id: string; discord_id: string; display_name: string; created_at: Date };
const toAccount = (r: AccountRow): Account => ({
  id: r.id,
  discordId: r.discord_id,
  displayName: r.display_name,
  createdAt: r.created_at,
});

type SessionRow = { token_hash: string; account_id: string; created_at: Date; expires_at: Date };
const toSession = (r: SessionRow): Session => ({
  tokenHash: r.token_hash,
  accountId: r.account_id,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

type LifeRow = {
  id: string;
  account_id: string;
  status: Life["status"];
  cash: number;
  debt: number;
  interest_acc_yen: number;
  next_fee: number;
  current_match_id: string | null;
  matches_played: number;
  started_at: Date;
  ended_at: Date | null;
};
const toLife = (r: LifeRow): Life => ({
  id: r.id,
  accountId: r.account_id,
  status: r.status,
  cash: r.cash,
  debt: r.debt,
  interestAccYen: r.interest_acc_yen,
  nextFee: r.next_fee,
  currentMatchId: r.current_match_id,
  matchesPlayed: r.matches_played,
  startedAt: r.started_at,
  endedAt: r.ended_at,
});

type OreRow = {
  id: string;
  kind: string;
  state: OreState;
  life_id: string | null;
  paid: number | null;
  collateral: number | null;
  bought_at: Date | null;
  mined_at: Date;
};
const toOre = (r: OreRow): Ore => ({
  id: r.id,
  kind: r.kind,
  state: r.state,
  lifeId: r.life_id,
  paid: r.paid,
  collateral: r.collateral,
  boughtAt: r.bought_at,
  minedAt: r.mined_at,
});

type MatchRow = {
  id: string;
  kind: MatchKind;
  status: MatchStatus;
  started_at: Date;
  ended_at: Date | null;
  draw: boolean;
  bonus_total_yen: number;
  remainder_yen: number;
  record: MatchRecord;
};
const toMatch = (r: MatchRow): Match => ({
  id: r.id,
  kind: r.kind,
  status: r.status,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  draw: r.draw,
  bonusTotalYen: r.bonus_total_yen,
  remainderYen: r.remainder_yen,
  record: r.record,
});

type SeatRow = {
  match_id: string;
  seat: number;
  account_id: string | null;
  life_id: string | null;
  cash_before: number | null;
  debt_before: number | null;
  interest_acc_yen_before: number | null;
  fee: number | null;
  borrowed: number | null;
  money_out: number | null;
  bonus_received_yen: number | null;
  interest_added: number | null;
  repaid: number | null;
  next_fee: number | null;
  life_ended: boolean | null;
  cash_after: number | null;
  debt_after: number | null;
  interest_acc_yen_after: number | null;
};
function toSeat(r: SeatRow): MatchSeat {
  const entry =
    r.cash_before === null ||
    r.debt_before === null ||
    r.interest_acc_yen_before === null ||
    r.fee === null ||
    r.borrowed === null
      ? null
      : {
          cashBefore: r.cash_before,
          debtBefore: r.debt_before,
          interestAccYenBefore: r.interest_acc_yen_before,
          fee: r.fee,
          borrowed: r.borrowed,
        };
  const settlement =
    r.money_out === null ||
    r.bonus_received_yen === null ||
    r.interest_added === null ||
    r.repaid === null ||
    r.next_fee === null ||
    r.life_ended === null ||
    r.cash_after === null ||
    r.debt_after === null ||
    r.interest_acc_yen_after === null
      ? null
      : {
          moneyOut: r.money_out,
          bonusReceivedYen: r.bonus_received_yen,
          interestAdded: r.interest_added,
          repaid: r.repaid,
          nextFee: r.next_fee,
          lifeEnded: r.life_ended,
          cashAfter: r.cash_after,
          debtAfter: r.debt_after,
          interestAccYenAfter: r.interest_acc_yen_after,
        };
  return { matchId: r.match_id, seat: r.seat, accountId: r.account_id, lifeId: r.life_id, entry, settlement };
}

type ReportRow = {
  match_id: string;
  from_account: string;
  to_account: string;
  seat: number;
  status: Report["status"];
  decision: string | null;
  created_at: Date;
  resolved_at: Date | null;
};
const toReport = (r: ReportRow): Report => ({
  matchId: r.match_id,
  fromAccount: r.from_account,
  toAccount: r.to_account,
  seat: r.seat,
  status: r.status,
  decision: r.decision,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
});

type StandingRow = {
  account_id: string;
  warning_level: number;
  warning_floor: number;
  warning_at: Date | null;
  forfeit_level: number;
  forfeit_at: Date | null;
  blocked_until: Date | null;
  blocked_reason: Standing["blockedReason"];
};
const toStanding = (r: StandingRow): Standing => ({
  accountId: r.account_id,
  warningLevel: r.warning_level,
  warningFloor: r.warning_floor,
  warningAt: r.warning_at,
  forfeitLevel: r.forfeit_level,
  forfeitAt: r.forfeit_at,
  blockedUntil: r.blocked_until,
  blockedReason: r.blocked_reason,
});

type SanctionRow = {
  id: number;
  account_id: string;
  kind: SanctionKind;
  level: number;
  wait_minutes: number;
  match_id: string | null;
  note: string | null;
  created_at: Date;
  seen_at: Date | null;
};
const toSanction = (r: SanctionRow): Sanction => ({
  id: r.id,
  accountId: r.account_id,
  kind: r.kind,
  level: r.level,
  waitMinutes: r.wait_minutes,
  matchId: r.match_id,
  note: r.note,
  createdAt: r.created_at,
  seenAt: r.seen_at,
});

type ChatRow = {
  id: number;
  match_id: string;
  seat: number;
  account_id: string | null;
  text: string;
  original: string | null;
  created_at: Date;
};
const toChat = (r: ChatRow): ChatRecord => ({
  id: r.id,
  matchId: r.match_id,
  seat: r.seat,
  accountId: r.account_id,
  text: r.text,
  original: r.original,
  createdAt: r.created_at,
});

class PostgresTx implements Tx {
  private readonly db: Queryable;
  constructor(db: Queryable) {
    this.db = db;
  }

  private async query<R extends QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<R>> {
    try {
      return await this.db.query<R>(text, values);
    } catch (error) {
      throw toStoreError(error);
    }
  }

  private async one<R extends QueryResultRow>(text: string, values: unknown[]): Promise<R | null> {
    return (await this.query<R>(text, values)).rows[0] ?? null;
  }

  private async mustUpdate(what: string, text: string, values: unknown[]): Promise<void> {
    const r = await this.query(text, values);
    if (r.rowCount !== 1) throw new Error(`${what}がありません`);
  }

  // アカウント

  async createAccount(a: Account): Promise<void> {
    await this.query("INSERT INTO accounts (id, discord_id, display_name, created_at) VALUES ($1, $2, $3, $4)", [
      a.id,
      a.discordId,
      a.displayName,
      a.createdAt,
    ]);
  }

  async getAccount(id: string): Promise<Account | null> {
    const r = await this.one<AccountRow>("SELECT * FROM accounts WHERE id = $1", [id]);
    return r && toAccount(r);
  }

  async findAccountByDiscordId(discordId: string): Promise<Account | null> {
    const r = await this.one<AccountRow>("SELECT * FROM accounts WHERE discord_id = $1", [discordId]);
    return r && toAccount(r);
  }

  async listResidentAccounts(): Promise<Account[]> {
    const r = await this.query<AccountRow>("SELECT * FROM accounts WHERE discord_id LIKE 'resident:%' ORDER BY created_at, discord_id");
    return r.rows.map(toAccount);
  }

  async getResidentBrain(accountId: string): Promise<unknown> {
    const r = await this.one<{ brain: unknown }>("SELECT brain FROM resident_brains WHERE account_id = $1", [accountId]);
    return r ? r.brain : null;
  }

  async putResidentBrain(accountId: string, brain: unknown, at: Date): Promise<void> {
    await this.query(
      `INSERT INTO resident_brains (account_id, brain, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (account_id) DO UPDATE SET brain = $2, updated_at = $3`,
      [accountId, JSON.stringify(brain), at],
    );
  }

  async updateAccountName(id: string, displayName: string): Promise<void> {
    await this.mustUpdate("アカウント", "UPDATE accounts SET display_name = $2 WHERE id = $1", [id, displayName]);
  }

  // ログイン状態

  async createSession(s: Session): Promise<void> {
    await this.query("INSERT INTO sessions (token_hash, account_id, created_at, expires_at) VALUES ($1, $2, $3, $4)", [
      s.tokenHash,
      s.accountId,
      s.createdAt,
      s.expiresAt,
    ]);
  }

  async findSession(tokenHash: string, now: Date): Promise<Session | null> {
    const r = await this.one<SessionRow>("SELECT * FROM sessions WHERE token_hash = $1 AND expires_at > $2", [
      tokenHash,
      now,
    ]);
    return r && toSession(r);
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    return (await this.query("DELETE FROM sessions WHERE expires_at <= $1", [now])).rowCount ?? 0;
  }

  // 人生

  async createLife(l: Life): Promise<void> {
    await this.query(
      `INSERT INTO lives (id, account_id, status, cash, debt, interest_acc_yen, next_fee,
                          current_match_id, matches_played, started_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        l.id,
        l.accountId,
        l.status,
        l.cash,
        l.debt,
        l.interestAccYen,
        l.nextFee,
        l.currentMatchId,
        l.matchesPlayed,
        l.startedAt,
        l.endedAt,
      ],
    );
  }

  async addLifeItem(i: LifeItem): Promise<void> {
    await this.query("INSERT INTO life_items (life_id, item, price, bought_at) VALUES ($1, $2, $3, $4)", [
      i.lifeId,
      i.item,
      i.price,
      i.boughtAt,
    ]);
  }

  async listLifeItems(lifeId: string): Promise<LifeItem[]> {
    const r = await this.query<{ life_id: string; item: string; price: number; bought_at: Date }>(
      "SELECT * FROM life_items WHERE life_id = $1 ORDER BY bought_at, item",
      [lifeId],
    );
    return r.rows.map((row) => ({ lifeId: row.life_id, item: row.item, price: Number(row.price), boughtAt: row.bought_at }));
  }

  async createOre(o: Ore): Promise<void> {
    await this.query(
      `INSERT INTO ores (id, kind, state, life_id, paid, collateral, bought_at, mined_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [o.id, o.kind, o.state, o.lifeId, o.paid, o.collateral, o.boughtAt, o.minedAt],
    );
  }

  async updateOre(o: Ore): Promise<void> {
    await this.mustUpdate(
      "鉱石",
      `UPDATE ores SET kind = $2, state = $3, life_id = $4, paid = $5, collateral = $6, bought_at = $7, mined_at = $8
       WHERE id = $1`,
      [o.id, o.kind, o.state, o.lifeId, o.paid, o.collateral, o.boughtAt, o.minedAt],
    );
  }

  async listAllOwnedOres(): Promise<Ore[]> {
    const r = await this.query<OreRow>("SELECT * FROM ores WHERE state = 'owned'", []);
    return r.rows.map(toOre);
  }

  async listAliveLives(): Promise<Life[]> {
    const r = await this.query<LifeRow>("SELECT * FROM lives WHERE status = 'alive'", []);
    return r.rows.map(toLife);
  }

  async listOwnedOres(lifeId: string): Promise<Ore[]> {
    const r = await this.query<OreRow>("SELECT * FROM ores WHERE state = 'owned' AND life_id = $1 ORDER BY bought_at, id", [
      lifeId,
    ]);
    return r.rows.map(toOre);
  }

  async countOres(state: OreState, kind: string): Promise<number> {
    const r = await this.one<{ n: number }>("SELECT count(*)::int AS n FROM ores WHERE state = $1 AND kind = $2", [state, kind]);
    return r?.n ?? 0;
  }

  async takeOre(state: OreState, kind: string | null): Promise<Ore | null> {
    // ほかのトランザクションが固定している行は飛ばす（同じ1個を2人に売らない）
    const r = await this.one<OreRow>(
      `SELECT * FROM ores WHERE state = $1 AND ($2::text IS NULL OR kind = $2)
       ORDER BY mined_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [state, kind],
    );
    return r && toOre(r);
  }

  async seizeOres(lifeId: string): Promise<number> {
    const r = await this.query(
      `UPDATE ores SET state = 'seized', life_id = NULL, paid = NULL, collateral = NULL, bought_at = NULL
       WHERE state = 'owned' AND life_id = $1`,
      [lifeId],
    );
    return r.rowCount ?? 0;
  }

  async getBgm(scene: string): Promise<{ title: string; data: Uint8Array } | null> {
    const r = await this.one<{ title: string; data: Buffer }>("SELECT title, data FROM bgm_tracks WHERE scene = $1", [scene]);
    return r && { title: r.title, data: new Uint8Array(r.data) };
  }

  async putBgm(scene: string, title: string, data: Uint8Array, at: Date): Promise<void> {
    await this.query(
      `INSERT INTO bgm_tracks (scene, title, data, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (scene) DO UPDATE SET title = $2, data = $3, updated_at = $4`,
      [scene, title, Buffer.from(data), at],
    );
  }

  async addPriceHistory(kind: string, price: number, at: Date): Promise<void> {
    await this.query("INSERT INTO ore_price_history (kind, price, recorded_at) VALUES ($1, $2, $3)", [kind, price, at]);
  }

  async listPriceHistory(kind: string, limit: number): Promise<number[]> {
    const r = await this.query<{ price: number }>(
      "SELECT price FROM (SELECT id, price FROM ore_price_history WHERE kind = $1 ORDER BY id DESC LIMIT $2) h ORDER BY id",
      [kind, limit],
    );
    return r.rows.map((x) => Number(x.price));
  }

  async listMarket(): Promise<OreMarketRow[]> {
    const r = await this.query<{ kind: string; price: number; seized_credit_milli: number; updated_at: Date }>(
      "SELECT * FROM ore_market ORDER BY kind",
    );
    return r.rows.map((x) => ({ kind: x.kind, price: x.price, seizedCreditMilli: x.seized_credit_milli, updatedAt: x.updated_at }));
  }

  async saveMarket(m: OreMarketRow): Promise<void> {
    await this.query(
      `INSERT INTO ore_market (kind, price, seized_credit_milli, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (kind) DO UPDATE SET price = $2, seized_credit_milli = $3, updated_at = $4`,
      [m.kind, m.price, m.seizedCreditMilli, m.updatedAt],
    );
  }

  async getQuote(lifeId: string): Promise<Map<string, number>> {
    const r = await this.query<{ kind: string; price: number }>("SELECT kind, price FROM life_quotes WHERE life_id = $1", [lifeId]);
    return new Map(r.rows.map((x) => [x.kind, x.price]));
  }

  async setQuote(lifeId: string, prices: ReadonlyMap<string, number>): Promise<void> {
    for (const [kind, price] of prices) {
      await this.query(
        `INSERT INTO life_quotes (life_id, kind, price) VALUES ($1, $2, $3)
         ON CONFLICT (life_id, kind) DO UPDATE SET price = $3`,
        [lifeId, kind, price],
      );
    }
  }

  async addPraise(p: Praise): Promise<void> {
    await this.query("INSERT INTO praises (match_id, from_account, to_account, created_at) VALUES ($1, $2, $3, $4)", [
      p.matchId,
      p.fromAccount,
      p.toAccount,
      p.createdAt,
    ]);
  }

  async addReport(r: Report): Promise<void> {
    await this.query(
      `INSERT INTO reports (match_id, from_account, to_account, seat, status, decision, created_at, resolved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [r.matchId, r.fromAccount, r.toAccount, r.seat, r.status, r.decision, r.createdAt, r.resolvedAt],
    );
  }

  async listReports(status: Report["status"] | null, limit: number): Promise<Report[]> {
    const r = await this.query<ReportRow>(
      `SELECT * FROM reports WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC, match_id, from_account LIMIT $2`,
      [status, limit],
    );
    return r.rows.map(toReport);
  }

  async listReportsAbout(matchId: string, toAccount: string): Promise<Report[]> {
    const r = await this.query<ReportRow>(
      "SELECT * FROM reports WHERE match_id = $1 AND to_account = $2 ORDER BY created_at, from_account",
      [matchId, toAccount],
    );
    return r.rows.map(toReport);
  }

  async resolveReports(matchId: string, toAccount: string, decision: string, at: Date): Promise<number> {
    const r = await this.query(
      `UPDATE reports SET status = 'resolved', decision = $3, resolved_at = $4
       WHERE match_id = $1 AND to_account = $2 AND status = 'open'`,
      [matchId, toAccount, decision, at],
    );
    return r.rowCount ?? 0;
  }

  async getStanding(accountId: string): Promise<Standing | null> {
    const r = await this.one<StandingRow>("SELECT * FROM account_standing WHERE account_id = $1", [accountId]);
    return r && toStanding(r);
  }

  async putStanding(st: Standing): Promise<void> {
    await this.query(
      `INSERT INTO account_standing
         (account_id, warning_level, warning_floor, warning_at, forfeit_level, forfeit_at, blocked_until, blocked_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (account_id) DO UPDATE SET
         warning_level = $2, warning_floor = $3, warning_at = $4, forfeit_level = $5, forfeit_at = $6,
         blocked_until = $7, blocked_reason = $8`,
      [st.accountId, st.warningLevel, st.warningFloor, st.warningAt, st.forfeitLevel, st.forfeitAt, st.blockedUntil, st.blockedReason],
    );
  }

  async lockStanding(accountId: string): Promise<Standing> {
    await this.query("INSERT INTO account_standing (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING", [accountId]);
    const r = await this.one<StandingRow>("SELECT * FROM account_standing WHERE account_id = $1 FOR UPDATE", [accountId]);
    if (!r) throw new Error("段階を読めませんでした");
    return toStanding(r);
  }

  async addSanction(x: Omit<Sanction, "id">): Promise<Sanction> {
    const r = await this.one<SanctionRow>(
      `INSERT INTO sanctions (account_id, kind, level, wait_minutes, match_id, note, created_at, seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [x.accountId, x.kind, x.level, x.waitMinutes, x.matchId, x.note, x.createdAt, x.seenAt],
    );
    if (!r) throw new Error("処分を記録できませんでした");
    return toSanction(r);
  }

  async listSanctions(accountId: string): Promise<Sanction[]> {
    const r = await this.query<SanctionRow>("SELECT * FROM sanctions WHERE account_id = $1 ORDER BY id", [accountId]);
    return r.rows.map(toSanction);
  }

  async markSanctionsSeen(accountId: string, at: Date): Promise<void> {
    await this.query("UPDATE sanctions SET seen_at = $2 WHERE account_id = $1 AND seen_at IS NULL", [accountId, at]);
  }

  async listLivesOfAccount(accountId: string): Promise<Life[]> {
    const r = await this.query<LifeRow>("SELECT * FROM lives WHERE account_id = $1 ORDER BY started_at, id", [accountId]);
    return r.rows.map(toLife);
  }

  async countPraisesTo(accountId: string): Promise<number> {
    const r = await this.one<{ n: number }>("SELECT count(*)::int AS n FROM praises WHERE to_account = $1", [accountId]);
    return r?.n ?? 0;
  }

  async getLife(id: string): Promise<Life | null> {
    const r = await this.one<LifeRow>("SELECT * FROM lives WHERE id = $1", [id]);
    return r && toLife(r);
  }

  async findAliveLife(accountId: string): Promise<Life | null> {
    const r = await this.one<LifeRow>("SELECT * FROM lives WHERE account_id = $1 AND status = 'alive'", [accountId]);
    return r && toLife(r);
  }

  async findLatestLife(accountId: string): Promise<Life | null> {
    const r = await this.one<LifeRow>(
      "SELECT * FROM lives WHERE account_id = $1 ORDER BY started_at DESC, id DESC LIMIT 1",
      [accountId],
    );
    return r && toLife(r);
  }

  async lockLives(ids: readonly string[]): Promise<Life[]> {
    if (ids.length === 0) return [];
    // いつも id の順に固定する（行の取り合いで止まり合わないように）
    const r = await this.query<LifeRow>("SELECT * FROM lives WHERE id = ANY($1) ORDER BY id FOR UPDATE", [[...ids]]);
    return r.rows.map(toLife);
  }

  async updateLife(l: Life): Promise<void> {
    await this.mustUpdate(
      "人生",
      `UPDATE lives SET status = $3, cash = $4, debt = $5, interest_acc_yen = $6, next_fee = $7,
                        current_match_id = $8, matches_played = $9, started_at = $10, ended_at = $11
       WHERE id = $1 AND account_id = $2`,
      [
        l.id,
        l.accountId,
        l.status,
        l.cash,
        l.debt,
        l.interestAccYen,
        l.nextFee,
        l.currentMatchId,
        l.matchesPlayed,
        l.startedAt,
        l.endedAt,
      ],
    );
  }

  // 試合

  async createMatch(m: Match): Promise<void> {
    await this.query(
      `INSERT INTO matches (id, kind, status, started_at, ended_at, draw, bonus_total_yen, remainder_yen, record)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [m.id, m.kind, m.status, m.startedAt, m.endedAt, m.draw, m.bonusTotalYen, m.remainderYen, JSON.stringify(m.record)],
    );
  }

  async getMatch(id: string): Promise<Match | null> {
    const r = await this.one<MatchRow>("SELECT * FROM matches WHERE id = $1", [id]);
    return r && toMatch(r);
  }

  async closeMatch(id: string, from: MatchStatus, to: MatchStatus, c: MatchClose): Promise<boolean> {
    const r = await this.query(
      `UPDATE matches SET status = $3, ended_at = $4, draw = $5, bonus_total_yen = $6, remainder_yen = $7, record = $8
       WHERE id = $1 AND status = $2`,
      [id, from, to, c.endedAt, c.draw, c.bonusTotalYen, c.remainderYen, JSON.stringify(c.record)],
    );
    return r.rowCount === 1;
  }

  async listMatchIds(status: MatchStatus, kinds: readonly MatchKind[]): Promise<string[]> {
    const r = await this.query<{ id: string }>(
      "SELECT id FROM matches WHERE status = $1 AND kind = ANY($2) ORDER BY id",
      [status, [...kinds]],
    );
    return r.rows.map((row) => row.id);
  }

  // 試合の席

  async createSeats(seats: readonly MatchSeat[]): Promise<void> {
    for (const s of seats) {
      await this.query(
        `INSERT INTO match_seats (match_id, seat, account_id, life_id,
                                  cash_before, debt_before, interest_acc_yen_before, fee, borrowed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          s.matchId,
          s.seat,
          s.accountId,
          s.lifeId,
          s.entry?.cashBefore ?? null,
          s.entry?.debtBefore ?? null,
          s.entry?.interestAccYenBefore ?? null,
          s.entry?.fee ?? null,
          s.entry?.borrowed ?? null,
        ],
      );
      if (s.settlement) await this.setSeatSettlement(s.matchId, s.seat, s.settlement);
    }
  }

  async listSeatsOfLife(lifeId: string): Promise<MatchSeat[]> {
    const r = await this.query<SeatRow>(
      `SELECT s.* FROM match_seats s JOIN matches m ON m.id = s.match_id
       WHERE s.life_id = $1 ORDER BY m.started_at, m.id`,
      [lifeId],
    );
    return r.rows.map(toSeat);
  }

  async getSeats(matchId: string): Promise<MatchSeat[]> {
    const r = await this.query<SeatRow>("SELECT * FROM match_seats WHERE match_id = $1 ORDER BY seat", [matchId]);
    return r.rows.map(toSeat);
  }

  async setSeatSettlement(matchId: string, seat: number, s: SeatSettlement): Promise<void> {
    await this.mustUpdate(
      "席",
      `UPDATE match_seats SET money_out = $3, bonus_received_yen = $4, interest_added = $5, repaid = $6,
                              next_fee = $7, life_ended = $8, cash_after = $9, debt_after = $10,
                              interest_acc_yen_after = $11
       WHERE match_id = $1 AND seat = $2`,
      [
        matchId,
        seat,
        s.moneyOut,
        s.bonusReceivedYen,
        s.interestAdded,
        s.repaid,
        s.nextFee,
        s.lifeEnded,
        s.cashAfter,
        s.debtAfter,
        s.interestAccYenAfter,
      ],
    );
  }

  // チャット

  async addChatMessage(m: Omit<ChatRecord, "id">): Promise<ChatRecord> {
    const r = await this.one<ChatRow>(
      `INSERT INTO chat_messages (match_id, seat, account_id, text, original, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [m.matchId, m.seat, m.accountId, m.text, m.original, m.createdAt],
    );
    if (!r) throw new Error("チャットを保存できませんでした");
    return toChat(r);
  }

  async listChatMessages(matchId: string): Promise<ChatRecord[]> {
    const r = await this.query<ChatRow>("SELECT * FROM chat_messages WHERE match_id = $1 ORDER BY id", [matchId]);
    return r.rows.map(toChat);
  }

  async listChatOfAccount(accountId: string, since: Date, limit: number): Promise<ChatRecord[]> {
    const r = await this.query<ChatRow>(
      "SELECT * FROM chat_messages WHERE account_id = $1 AND created_at > $2 ORDER BY created_at DESC, id DESC LIMIT $3",
      [accountId, since, limit],
    );
    return r.rows.map(toChat);
  }

  async addChatHold(h: ChatHold): Promise<void> {
    await this.query("INSERT INTO chat_holds (match_id, reason, hold_until, created_at) VALUES ($1, $2, $3, $4)", [
      h.matchId,
      h.reason,
      h.holdUntil,
      h.createdAt,
    ]);
  }

  async deleteExpiredChat(before: Date, now: Date): Promise<number> {
    const r = await this.query(
      `DELETE FROM chat_messages m
       WHERE m.created_at < $1
         AND NOT EXISTS (
           SELECT 1 FROM chat_holds h
           WHERE h.match_id = m.match_id AND (h.hold_until IS NULL OR h.hold_until > $2)
         )`,
      [before, now],
    );
    return r.rowCount ?? 0;
  }
}
