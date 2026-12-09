/**
 * メモリ版のストア（テスト用）。
 * トランザクションは1つずつ順番に実行し、始めた時点の状態の写しの上で動かす。
 * 例外が出たら写しを捨てるので、何も書かれない。DBの制約も同じものを確かめる
 */
import {
  StoreConflictError,
  RESIDENT_PREFIX,
  type Account,
  type ChatHold,
  type ChatRecord,
  type Life,
  type Match,
  type MatchClose,
  type MatchKind,
  type MatchSeat,
  type MatchStatus,
  type SeatSettlement,
  type Session,
  type Store,
  type LifeItem,
  type Ore,
  type Praise,
  type Report,
  type Sanction,
  type Standing,
  type OreMarketRow,
  type OreState,
  type Tx,
} from "./types.ts";

type State = {
  accounts: Map<string, Account>;
  sessions: Map<string, Session>;
  lives: Map<string, Life>;
  matches: Map<string, Match>;
  seats: Map<string, MatchSeat>;
  chat: ChatRecord[];
  chatSeq: number;
  holds: Map<string, ChatHold>;
  items: LifeItem[];
  ores: Map<string, Ore>;
  market: Map<string, OreMarketRow>;
  quotes: Map<string, Map<string, number>>;
  praises: Praise[];
  reports: Report[];
  priceHistory: { kind: string; price: number; at: Date }[];
  bgm: Map<string, { title: string; data: Uint8Array }>;
  residentBrains: Map<string, unknown>;
  standings: Map<string, Standing>;
  sanctions: Sanction[];
  sanctionSeq: number;
};

const seatKey = (matchId: string, seat: number) => `${matchId}\u0000${seat}`;
const holdKey = (matchId: string, reason: string) => `${matchId}\u0000${reason}`;

function emptyState(): State {
  return {
    accounts: new Map(),
    sessions: new Map(),
    lives: new Map(),
    matches: new Map(),
    seats: new Map(),
    chat: [],
    chatSeq: 0,
    holds: new Map(),
    items: [],
    ores: new Map(),
    market: new Map(),
    quotes: new Map(),
    praises: [],
    reports: [],
    priceHistory: [],
    bgm: new Map(),
    residentBrains: new Map(),
    standings: new Map(),
    sanctions: [],
    sanctionSeq: 0,
  };
}

const copy = <T>(value: T): T => structuredClone(value);

export class MemoryStore implements Store {
  private state = emptyState();
  private queue: Promise<unknown> = Promise.resolve();

  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const run = async () => {
      const draft = copy(this.state);
      const result = await fn(new MemoryTx(draft));
      this.state = draft;
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    await this.queue;
  }
}

class MemoryTx implements Tx {
  private readonly s: State;
  constructor(state: State) {
    this.s = state;
  }

  // アカウント

  async createAccount(account: Account): Promise<void> {
    if (this.s.accounts.has(account.id)) throw new StoreConflictError("accounts_pkey");
    for (const a of this.s.accounts.values()) {
      if (a.discordId === account.discordId) throw new StoreConflictError("accounts_discord_id_key");
    }
    this.s.accounts.set(account.id, copy(account));
  }

  async getAccount(id: string): Promise<Account | null> {
    const a = this.s.accounts.get(id);
    return a ? copy(a) : null;
  }

  async findAccountByDiscordId(discordId: string): Promise<Account | null> {
    for (const a of this.s.accounts.values()) if (a.discordId === discordId) return copy(a);
    return null;
  }

  async listResidentAccounts(): Promise<Account[]> {
    return [...this.s.accounts.values()]
      .filter((a) => a.discordId.startsWith(RESIDENT_PREFIX))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.discordId.localeCompare(b.discordId))
      .map(copy);
  }

  async getResidentBrain(accountId: string): Promise<unknown> {
    const b = this.s.residentBrains.get(accountId);
    return b === undefined ? null : copy(b);
  }

  async putResidentBrain(accountId: string, brain: unknown): Promise<void> {
    this.needAccount(accountId);
    this.s.residentBrains.set(accountId, copy(brain));
  }

  async updateAccountName(id: string, displayName: string): Promise<void> {
    const a = this.s.accounts.get(id);
    if (!a) throw new Error(`アカウントがありません: ${id}`);
    a.displayName = displayName;
  }

  // ログイン状態

  async createSession(session: Session): Promise<void> {
    if (this.s.sessions.has(session.tokenHash)) throw new StoreConflictError("sessions_pkey");
    this.needAccount(session.accountId);
    this.s.sessions.set(session.tokenHash, copy(session));
  }

  async findSession(tokenHash: string, now: Date): Promise<Session | null> {
    const session = this.s.sessions.get(tokenHash);
    return session && session.expiresAt > now ? copy(session) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.s.sessions.delete(tokenHash);
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    let n = 0;
    for (const [key, session] of this.s.sessions) {
      if (session.expiresAt <= now) {
        this.s.sessions.delete(key);
        n++;
      }
    }
    return n;
  }

  // 人生

  async createLife(life: Life): Promise<void> {
    if (this.s.lives.has(life.id)) throw new StoreConflictError("lives_pkey");
    this.checkLife(life);
    this.s.lives.set(life.id, copy(life));
  }

  async addLifeItem(item: LifeItem): Promise<void> {
    if (!this.s.lives.has(item.lifeId)) throw new StoreConflictError("life_items_life_id_fkey");
    if (this.s.items.some((i) => i.lifeId === item.lifeId && i.item === item.item)) {
      throw new StoreConflictError("life_items_pkey");
    }
    if (item.price < 0) throw new StoreConflictError("life_items_price_check");
    this.s.items.push(copy(item));
  }

  async listLifeItems(lifeId: string): Promise<LifeItem[]> {
    return this.s.items
      .filter((i) => i.lifeId === lifeId)
      .sort((a, b) => a.boughtAt.getTime() - b.boughtAt.getTime())
      .map(copy);
  }

  private checkOre(o: Ore): void {
    if (o.lifeId !== null && !this.s.lives.has(o.lifeId)) throw new StoreConflictError("ores_life_id_fkey");
    const owned = o.state === "owned";
    if (owned !== (o.lifeId !== null)) throw new StoreConflictError("ores_check");
    if (owned !== (o.paid !== null && o.collateral !== null && o.boughtAt !== null)) throw new StoreConflictError("ores_check1");
  }

  async createOre(ore: Ore): Promise<void> {
    if (this.s.ores.has(ore.id)) throw new StoreConflictError("ores_pkey");
    this.checkOre(ore);
    this.s.ores.set(ore.id, copy(ore));
  }

  async updateOre(ore: Ore): Promise<void> {
    if (!this.s.ores.has(ore.id)) throw new Error(`鉱石が見つかりません：${ore.id}`);
    this.checkOre(ore);
    this.s.ores.set(ore.id, copy(ore));
  }

  async listAllOwnedOres(): Promise<Ore[]> {
    return [...this.s.ores.values()].filter((o) => o.state === "owned").map(copy);
  }

  async listAliveLives(): Promise<Life[]> {
    return [...this.s.lives.values()].filter((l) => l.status === "alive").map(copy);
  }

  async listOwnedOres(lifeId: string): Promise<Ore[]> {
    return [...this.s.ores.values()]
      .filter((o) => o.state === "owned" && o.lifeId === lifeId)
      .sort((a, b) => (a.boughtAt?.getTime() ?? 0) - (b.boughtAt?.getTime() ?? 0) || a.id.localeCompare(b.id))
      .map(copy);
  }

  async countOres(state: OreState, kind: string): Promise<number> {
    let n = 0;
    for (const o of this.s.ores.values()) if (o.state === state && o.kind === kind) n++;
    return n;
  }

  async takeOre(state: OreState, kind: string | null): Promise<Ore | null> {
    const found = [...this.s.ores.values()]
      .filter((o) => o.state === state && (kind === null || o.kind === kind))
      .sort((a, b) => a.minedAt.getTime() - b.minedAt.getTime() || a.id.localeCompare(b.id))[0];
    return found ? copy(found) : null;
  }

  async seizeOres(lifeId: string): Promise<number> {
    let n = 0;
    for (const o of this.s.ores.values()) {
      if (o.state !== "owned" || o.lifeId !== lifeId) continue;
      this.s.ores.set(o.id, { ...o, state: "seized", lifeId: null, paid: null, collateral: null, boughtAt: null });
      n++;
    }
    return n;
  }

  async getBgm(scene: string): Promise<{ title: string; data: Uint8Array } | null> {
    return this.s.bgm.get(scene) ?? null;
  }

  async putBgm(scene: string, title: string, data: Uint8Array): Promise<void> {
    this.s.bgm.set(scene, { title, data });
  }

  async addPriceHistory(kind: string, price: number, at: Date): Promise<void> {
    this.s.priceHistory.push({ kind, price, at: new Date(at) });
  }

  async listPriceHistory(kind: string, limit: number): Promise<number[]> {
    return this.s.priceHistory
      .filter((h) => h.kind === kind)
      .slice(-limit)
      .map((h) => h.price);
  }

  async listMarket(): Promise<OreMarketRow[]> {
    return [...this.s.market.values()].sort((a, b) => a.kind.localeCompare(b.kind)).map(copy);
  }

  async saveMarket(row: OreMarketRow): Promise<void> {
    this.s.market.set(row.kind, copy(row));
  }

  async getQuote(lifeId: string): Promise<Map<string, number>> {
    return new Map(this.s.quotes.get(lifeId) ?? []);
  }

  async setQuote(lifeId: string, prices: ReadonlyMap<string, number>): Promise<void> {
    if (!this.s.lives.has(lifeId)) throw new StoreConflictError("life_quotes_life_id_fkey");
    this.s.quotes.set(lifeId, new Map(prices));
  }

  private checkReaction(r: { matchId: string; fromAccount: string; toAccount: string }, list: readonly Praise[] | readonly Report[], name: string): void {
    if (!this.s.matches.has(r.matchId)) throw new StoreConflictError(`${name}_match_id_fkey`);
    if (!this.s.accounts.has(r.fromAccount) || !this.s.accounts.has(r.toAccount)) throw new StoreConflictError(`${name}_account_fkey`);
    if (r.fromAccount === r.toAccount) throw new StoreConflictError(`${name}_check`);
    if (list.some((x) => x.matchId === r.matchId && x.fromAccount === r.fromAccount && x.toAccount === r.toAccount)) {
      throw new StoreConflictError(`${name}_pkey`);
    }
  }

  async addPraise(p: Praise): Promise<void> {
    this.checkReaction(p, this.s.praises, "praises");
    this.s.praises.push(copy(p));
  }

  async addReport(r: Report): Promise<void> {
    this.checkReaction(r, this.s.reports, "reports");
    this.s.reports.push(copy(r));
  }

  async listReports(status: Report["status"] | null, limit: number): Promise<Report[]> {
    return this.s.reports
      .filter((r) => status === null || r.status === status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map(copy);
  }

  async listReportsAbout(matchId: string, toAccount: string): Promise<Report[]> {
    return this.s.reports
      .filter((r) => r.matchId === matchId && r.toAccount === toAccount)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(copy);
  }

  async resolveReports(matchId: string, toAccount: string, decision: string, at: Date): Promise<number> {
    let n = 0;
    for (const r of this.s.reports) {
      if (r.matchId !== matchId || r.toAccount !== toAccount || r.status !== "open") continue;
      r.status = "resolved";
      r.decision = decision;
      r.resolvedAt = new Date(at);
      n++;
    }
    return n;
  }

  async getStanding(accountId: string): Promise<Standing | null> {
    const s = this.s.standings.get(accountId);
    return s ? copy(s) : null;
  }

  async putStanding(st: Standing): Promise<void> {
    this.needAccount(st.accountId);
    if (st.warningLevel < 0 || st.forfeitLevel < 0 || st.warningFloor < 0 || st.warningFloor > st.warningLevel) {
      throw new StoreConflictError("account_standing_check");
    }
    this.s.standings.set(st.accountId, copy(st));
  }

  async lockStanding(accountId: string): Promise<Standing> {
    this.needAccount(accountId);
    const s = this.s.standings.get(accountId);
    if (s) return copy(s);
    const empty: Standing = {
      accountId,
      warningLevel: 0,
      warningFloor: 0,
      warningAt: null,
      forfeitLevel: 0,
      forfeitAt: null,
      blockedUntil: null,
      blockedReason: null,
    };
    this.s.standings.set(accountId, copy(empty));
    return empty;
  }

  async addSanction(sanction: Omit<Sanction, "id">): Promise<Sanction> {
    this.needAccount(sanction.accountId);
    if (sanction.matchId !== null && !this.s.matches.has(sanction.matchId)) throw new StoreConflictError("sanctions_match_id_fkey");
    if (sanction.level < 1 || sanction.waitMinutes < 0) throw new StoreConflictError("sanctions_check");
    const row: Sanction = { id: ++this.s.sanctionSeq, ...copy(sanction) };
    this.s.sanctions.push(row);
    return copy(row);
  }

  async listSanctions(accountId: string): Promise<Sanction[]> {
    return this.s.sanctions.filter((x) => x.accountId === accountId).map(copy);
  }

  async markSanctionsSeen(accountId: string, at: Date): Promise<void> {
    for (const x of this.s.sanctions) if (x.accountId === accountId && x.seenAt === null) x.seenAt = new Date(at);
  }

  async listLivesOfAccount(accountId: string): Promise<Life[]> {
    return [...this.s.lives.values()]
      .filter((l) => l.accountId === accountId)
      .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.id.localeCompare(b.id))
      .map(copy);
  }

  async countPraisesTo(accountId: string): Promise<number> {
    return this.s.praises.filter((p) => p.toAccount === accountId).length;
  }

  async getLife(id: string): Promise<Life | null> {
    const life = this.s.lives.get(id);
    return life ? copy(life) : null;
  }

  async findAliveLife(accountId: string): Promise<Life | null> {
    for (const life of this.s.lives.values()) {
      if (life.accountId === accountId && life.status === "alive") return copy(life);
    }
    return null;
  }

  async findLatestLife(accountId: string): Promise<Life | null> {
    let latest: Life | null = null;
    for (const life of this.s.lives.values()) {
      if (life.accountId !== accountId) continue;
      if (
        !latest ||
        life.startedAt > latest.startedAt ||
        (life.startedAt.getTime() === latest.startedAt.getTime() && life.id > latest.id)
      ) {
        latest = life;
      }
    }
    return latest ? copy(latest) : null;
  }

  async lockLives(ids: readonly string[]): Promise<Life[]> {
    return [...new Set(ids)]
      .sort()
      .flatMap((id) => {
        const life = this.s.lives.get(id);
        return life ? [copy(life)] : [];
      });
  }

  async updateLife(life: Life): Promise<void> {
    const old = this.s.lives.get(life.id);
    if (!old) throw new Error(`人生がありません: ${life.id}`);
    if (old.accountId !== life.accountId) throw new Error("人生のアカウントは変えられません");
    this.checkLife(life);
    this.s.lives.set(life.id, copy(life));
  }

  private checkLife(life: Life): void {
    this.needAccount(life.accountId);
    for (const key of ["cash", "debt", "interestAccYen", "nextFee"] as const) {
      if (!Number.isInteger(life[key]) || life[key] < 0) throw new StoreConflictError(`lives_${key}_check`);
    }
    if ((life.status === "alive") !== (life.endedAt === null)) throw new StoreConflictError("lives_check");
    if (life.status !== "alive" && life.currentMatchId !== null) throw new StoreConflictError("lives_check");
    if (life.currentMatchId !== null && !this.s.matches.has(life.currentMatchId)) {
      throw new StoreConflictError("lives_current_match_id_fkey");
    }
    if (life.status === "alive") {
      for (const other of this.s.lives.values()) {
        if (other.id !== life.id && other.accountId === life.accountId && other.status === "alive") {
          throw new StoreConflictError("lives_one_alive_per_account");
        }
      }
    }
  }

  // 試合

  async createMatch(match: Match): Promise<void> {
    if (this.s.matches.has(match.id)) throw new StoreConflictError("matches_pkey");
    if ((match.status === "in_progress") !== (match.endedAt === null)) throw new StoreConflictError("matches_check");
    this.s.matches.set(match.id, copy(match));
  }

  async getMatch(id: string): Promise<Match | null> {
    const match = this.s.matches.get(id);
    return match ? copy(match) : null;
  }

  async closeMatch(id: string, from: MatchStatus, to: MatchStatus, close: MatchClose): Promise<boolean> {
    const match = this.s.matches.get(id);
    if (!match || match.status !== from) return false;
    if (to === "in_progress") throw new StoreConflictError("matches_check");
    Object.assign(match, copy(close), { status: to });
    return true;
  }

  async listMatchIds(status: MatchStatus, kinds: readonly MatchKind[]): Promise<string[]> {
    return [...this.s.matches.values()]
      .filter((m) => m.status === status && kinds.includes(m.kind))
      .map((m) => m.id)
      .sort();
  }

  // 試合の席

  async createSeats(seats: readonly MatchSeat[]): Promise<void> {
    for (const seat of seats) {
      if (!this.s.matches.has(seat.matchId)) throw new StoreConflictError("match_seats_match_id_fkey");
      if (!Number.isInteger(seat.seat) || seat.seat < 0) throw new StoreConflictError("match_seats_seat_check");
      if (this.s.seats.has(seatKey(seat.matchId, seat.seat))) throw new StoreConflictError("match_seats_pkey");
      if (seat.accountId !== null) this.needAccount(seat.accountId);
      if (seat.accountId === null && seat.lifeId !== null) throw new StoreConflictError("match_seats_check");
      if (seat.lifeId !== null) {
        if (!this.s.lives.has(seat.lifeId)) throw new StoreConflictError("match_seats_life_id_fkey");
        for (const other of this.s.seats.values()) {
          if (other.matchId === seat.matchId && other.lifeId === seat.lifeId) {
            throw new StoreConflictError("match_seats_match_id_life_id_key");
          }
        }
      }
      if ((seat.lifeId === null) !== (seat.entry === null)) throw new StoreConflictError("match_seats_check1");
      if (seat.settlement !== null && seat.lifeId === null) throw new StoreConflictError("match_seats_check2");
      this.s.seats.set(seatKey(seat.matchId, seat.seat), copy(seat));
    }
  }

  async listSeatsOfLife(lifeId: string): Promise<MatchSeat[]> {
    const started = (s: MatchSeat) => this.s.matches.get(s.matchId)?.startedAt.getTime() ?? 0;
    return [...this.s.seats.values()]
      .filter((s) => s.lifeId === lifeId)
      .sort((a, b) => started(a) - started(b) || a.matchId.localeCompare(b.matchId))
      .map(copy);
  }

  async getSeats(matchId: string): Promise<MatchSeat[]> {
    return [...this.s.seats.values()]
      .filter((s) => s.matchId === matchId)
      .sort((a, b) => a.seat - b.seat)
      .map(copy);
  }

  async setSeatSettlement(matchId: string, seat: number, settlement: SeatSettlement): Promise<void> {
    const row = this.s.seats.get(seatKey(matchId, seat));
    if (!row) throw new Error(`席がありません: ${matchId} ${seat}`);
    if (row.lifeId === null) throw new StoreConflictError("match_seats_check2");
    row.settlement = copy(settlement);
  }

  // チャット

  async addChatMessage(message: Omit<ChatRecord, "id">): Promise<ChatRecord> {
    if (!this.s.matches.has(message.matchId)) throw new StoreConflictError("chat_messages_match_id_fkey");
    if (message.accountId !== null) this.needAccount(message.accountId);
    const record: ChatRecord = { id: ++this.s.chatSeq, ...copy(message) };
    this.s.chat.push(record);
    return copy(record);
  }

  async listChatMessages(matchId: string): Promise<ChatRecord[]> {
    return this.s.chat.filter((m) => m.matchId === matchId).map(copy);
  }

  async listChatOfAccount(accountId: string, since: Date, limit: number): Promise<ChatRecord[]> {
    return this.s.chat
      .filter((m) => m.accountId === accountId && m.createdAt > since)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)
      .slice(0, limit)
      .map(copy);
  }

  async addChatHold(hold: ChatHold): Promise<void> {
    if (!this.s.matches.has(hold.matchId)) throw new StoreConflictError("chat_holds_match_id_fkey");
    const key = holdKey(hold.matchId, hold.reason);
    if (this.s.holds.has(key)) throw new StoreConflictError("chat_holds_pkey");
    this.s.holds.set(key, copy(hold));
  }

  async deleteExpiredChat(before: Date, now: Date): Promise<number> {
    const held = new Set(
      [...this.s.holds.values()].filter((h) => h.holdUntil === null || h.holdUntil > now).map((h) => h.matchId),
    );
    const keep = this.s.chat.filter((m) => m.createdAt >= before || held.has(m.matchId));
    const removed = this.s.chat.length - keep.length;
    this.s.chat = keep;
    return removed;
  }

  private needAccount(id: string): void {
    if (!this.s.accounts.has(id)) throw new StoreConflictError("account_id_fkey");
  }
}
