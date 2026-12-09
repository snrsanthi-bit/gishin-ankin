/**
 * 接続と部屋の受付係。WebSocket ライブラリには依存しない（Conn は send だけを持つ）。
 * - 接続ごとに、誰の接続か（ログインしたアカウントの id）を attach で決める。プレイヤーの id は送られてきたものを使わない
 * - 入室してきた人を本番の待ち行列に並べ、4人そろったら部屋を作って試合を始める
 *   （部屋とは別に並ぶのは、練習試合をしながら本番を待てるようにするため。設計_epic-practice 2章）
 * - メッセージを部屋の操作に変える
 * - 状態が変わったら、その部屋の全員に、それぞれの見え方で画面情報を送る
 * - 人生のお金（life）があれば、入室前に入れるか確かめ、試合の開始・終了でお金を動かす。
 *   お金の処理（DB）は非同期で、試合の進行（部屋）は止めない。life がなければ今までどおりお金は動かない
 * - 待っている人が4人にそろわなければ、少し待ってから、空いた席にBot住人（residents.ts）を座らせて本番を始める。
 *   住人も参加費を払い、人生のお金が動く（決定事項9章、2026-12-08）
 * - 練習試合（空いた席にBot、お金は動かない）は、2026-12-08 に住人へ置き換えた。practice オプションを付けたときだけ使える
 */
import { randomUUID } from "node:crypto";
import type { ChatToSave } from "./life/archive.ts";
import type { SeatPlayer, SettlementView } from "./life/types.ts";
import { DEFAULT_ROOM_CONFIG, Room, type MatchSummary, type RoomConfig } from "./room.ts";
import type { ResidentSeat } from "./residents.ts";
import { TUTORIAL_THINK_MS, tutorialRules } from "./tutorial.ts";
import { parseClientMessage, type QueueView, type ServerMessage } from "./protocol.ts";

export interface Conn {
  send(text: string): void;
}

/** 人生のお金とのつなぎ目（LifeService と Archive を、この形で渡す） */
export interface LifeGate {
  /** 入れない理由。入れるなら null */
  checkEntry(accountId: string): Promise<string | null>;
  /** チュートリアルを始められない理由。始められるなら null */
  checkTutorial?(accountId: string): Promise<string | null>;
  startMatch(matchId: string, kind: "real" | "tutorial", players: readonly SeatPlayer[], now: Date): Promise<void>;
  finishMatch(matchId: string, summary: MatchSummary, now: Date): Promise<Map<string, SettlementView> | null>;
  saveChat(chat: ChatToSave): Promise<void>;
  /** 賞賛・通報を記録する。できなければ理由 */
  react?(kind: "praise" | "report", matchId: string, from: string, to: string, seat: number, now: Date): Promise<string | null>;
  /** 本番で棄権した人を記録する（棄権カウンター。決定事項8章） */
  recordForfeit?(accountId: string, matchId: string, now: Date): Promise<void>;
  /** 練習試合の記録（お金は動かない。チャットを残すため） */
  startPractice(matchId: string, seats: readonly { seat: number; accountId: string | null }[], now: Date): Promise<void>;
  finishPractice(matchId: string, summary: MatchSummary, now: Date): Promise<void>;
}

/** Bot住人とのつなぎ目（ResidentService を、この形で渡す） */
export interface ResidentGate {
  /** 座る住人を n 人まで選ぶ（足りなければ選べた分だけ） */
  pick(n: number, now: Date): Promise<ResidentSeat[]>;
  /** 選んだが座らなかった住人を戻す */
  release(ids: readonly string[]): void;
  /** 試合のあと（人生のお金の処理が済んでから）：住人が学び、ロビーで売り買いする */
  afterMatch(summary: MatchSummary, now: Date): Promise<void>;
}

export type HubOptions = {
  roomConfig?: RoomConfig;
  /** 部屋ごとの乱数の種。テストで固定するときに使う */
  seed?: number;
  life?: LifeGate;
  newMatchId?: () => string;
  /** 練習試合が終わってから、次の練習試合を始めるまで（結果を見る時間） */
  practiceNextMs?: number;
  /** 本番の誘いの返事を待つ時間（設計_epic-practice の INVITE_SEC） */
  inviteMs?: number;
  /** Bot住人。あれば、4人そろわないときに空いた席に住人を座らせる */
  residents?: ResidentGate;
  /** 待ち始めてから、住人で埋めるまでの時間（その間に人間がそろえば、人間どうしで始める） */
  residentFillMs?: number;
  /** 練習試合を使えるようにする（2026-12-08 から既定では使わない） */
  practice?: boolean;
};

/** 4人そろったときの本番の誘い。返事が要るのは、誘った時点で練習中だった人だけ */
type Invite = {
  members: string[];
  needs: Set<string>;
  accepted: Set<string>;
  deadline: number;
};

type QueueEntry = { id: string; since: number };

export class Hub {
  private readonly roomConfig: RoomConfig;
  private seed: number;
  private rooms: Room[] = [];
  private readonly roomOf = new Map<string, Room>();
  /** 本番の待ち行列（来た順）。並んでいる人は、まだ部屋に入っていない */
  private queue: QueueEntry[] = [];
  private readonly practiceNextMs: number;
  private readonly inviteMs: number;
  private invites: Invite[] = [];
  /** 終わった練習試合の、次の練習試合を始める時刻 */
  private readonly practiceNextAt = new WeakMap<Room, number>();
  private readonly connsOf = new Map<string, Set<Conn>>();
  /** 接続 → プレイヤー（アカウント）の id。つないだ時点で決まる */
  private readonly playerOf = new Map<Conn, string>();

  private readonly life: LifeGate | null;
  private readonly newMatchId: () => string;
  private readonly matchIdOf = new WeakMap<Room, string>();
  /** 試合の開始（参加費の支払い）の結果。true なら成功 */
  private readonly started = new WeakMap<Room, Promise<boolean>>();
  private readonly finishedRooms = new WeakSet<Room>();
  /** 試合後の処理の途中の人。終わるまで次の試合に入れない */
  private readonly finishing = new Map<string, Promise<void>>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly residents: ResidentGate | null;
  private readonly residentFillMs: number;
  private readonly practiceEnabled: boolean;
  /** 住人を選んでいる最中か（同時に2回選ばない） */
  private filling = false;

  constructor(options: HubOptions = {}) {
    this.roomConfig = options.roomConfig ?? DEFAULT_ROOM_CONFIG;
    this.seed = options.seed ?? Math.floor(Math.random() * 1e9);
    this.life = options.life ?? null;
    this.newMatchId = options.newMatchId ?? randomUUID;
    this.practiceNextMs = options.practiceNextMs ?? 10_000;
    this.inviteMs = options.inviteMs ?? 20_000;
    this.residents = options.residents ?? null;
    this.residentFillMs = options.residentFillMs ?? 10_000;
    this.practiceEnabled = options.practice ?? false;
  }

  /** ログインしてつないでいる人の数（Bot住人の裏の試合は、誰かがいる間だけ回す） */
  get onlineCount(): number {
    return this.connsOf.size;
  }

  /** お金の処理（非同期）がすべて終わるまで待つ（テスト用） */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all([...this.tasks]);
  }

  /** 試合の途中か（リロードしたあと、自動で試合に戻すかどうかに使う） */
  isPlaying(playerId: string): boolean {
    const room = this.roomOf.get(playerId);
    return room !== undefined && room.kind !== "practice" && room.phase === "playing";
  }

  get roomCount(): number {
    return this.rooms.length;
  }

  /** 本番の待ち行列に並んでいる人数 */
  get queueLength(): number {
    return this.queue.length;
  }

  /** 本番の待ち行列に並んでいるか */
  isQueued(playerId: string): boolean {
    return this.queue.some((q) => q.id === playerId);
  }

  /** 接続が誰のものかを決める（ログインの確認が済んだ接続だけを渡す） */
  attach(conn: Conn, playerId: string): void {
    const prev = this.playerOf.get(conn);
    if (prev === playerId) return;
    if (prev) this.disconnect(conn);
    this.playerOf.set(conn, playerId);
    const conns = this.connsOf.get(playerId) ?? new Set<Conn>();
    conns.add(conn);
    this.connsOf.set(playerId, conns);
  }

  /** life がなければ、すべて呼んだその場で終わる（待つ必要はない） */
  async handle(conn: Conn, raw: string, now: number): Promise<void> {
    const msg = parseClientMessage(raw);
    if (!msg) return send(conn, { type: "error", message: "メッセージの形が正しくありません" });

    const id = this.playerOf.get(conn);
    if (!id) return send(conn, { type: "error", message: "ログインしてください" });

    switch (msg.type) {
      case "join":
        return this.requestJoin(conn, id, now);
      case "practice":
        if (!this.practiceEnabled) return send(conn, { type: "error", message: "練習試合はなくなりました。試合を探すと、空いた席には住人が座ります" });
        return this.startPracticing(conn, id, now);
      case "tutorial":
        return this.startTutorial(conn, id, now);
      case "leaveQueue": {
        if (!this.isQueued(id)) return this.sendQueueState(id, now);
        this.dequeue(id, now);
        this.sendQueueState(id, now);
        if (!this.roomOf.has(id)) for (const c of this.connsOf.get(id) ?? []) send(c, { type: "left" });
        return;
      }
      case "invite": {
        const invite = this.inviteOf(id);
        if (!invite || !invite.needs.has(id)) return send(conn, { type: "error", message: "誘いはもう終わっています" });
        if (msg.accept) {
          invite.accepted.add(id);
          if ([...invite.needs].every((m) => invite.accepted.has(m))) this.startFromInvite(invite, now);
        } else {
          this.closeInvite(invite, [id], now);
        }
        return;
      }
    }

    const room = this.roomOf.get(id);
    if (!room && this.isQueued(id)) {
      const message = msg.type === "chat" ? "試合が始まってから話せます" : "試合が始まるのを待っています";
      return send(conn, { type: "error", message });
    }
    if (!room) return send(conn, { type: "error", message: "先に入室してください" });

    switch (msg.type) {
      case "praise":
      case "report":
        return this.react(conn, id, room, msg.type, msg.seat, now);
      case "input": {
        const r = room.setInput(id, msg.amount);
        if (!r.ok) return send(conn, { type: "error", message: r.error });
        break;
      }
      case "confirm": {
        const r = room.confirm(id, msg.confirmed);
        if (!r.ok) return send(conn, { type: "error", message: r.error });
        room.tick(now); // 全員そろったらすぐ締め切る
        this.afterChange(room, now);
        break;
      }
      case "proposeVote": {
        const r = room.proposeVote(id, msg.on, now);
        if (!r.ok) return send(conn, { type: "error", message: r.error });
        break;
      }
      case "vote": {
        const r = room.castVote(id, msg.seat, now);
        if (!r.ok) return send(conn, { type: "error", message: r.error });
        break;
      }
      case "checkMoney": {
        const r = room.checkMoney(id, msg.seat);
        if (!r.ok) return send(conn, { type: "error", message: r.error });
        send(conn, { type: "moneyCheck", seat: msg.seat, money: r.value });
        break;
      }
      case "checkLast": {
        const r = room.checkLast(id, msg.seat);
        if (!r.ok) return send(conn, { type: "error", message: r.error });
        send(conn, { type: "lastCheck", seat: msg.seat, ...r.value });
        break;
      }
      case "chat": {
        const r = room.sendChat(id, msg.text, now);
        if (!r.ok) return send(conn, { type: "error", message: r.error });
        this.saveChat(room, id, now);
        return this.sendToRoom(room, { type: "chat", message: r.value });
      }
      case "next": {
        if (room.phase !== "finished") return send(conn, { type: "error", message: "試合はまだ終わっていません" });
        if (room.kind === "practice") return; // 次の練習試合は自動で始まる
        this.roomOf.delete(id);
        // チュートリアルのあとはロビーへ（鏡を買う）。本番のあとは、続けて次の試合を探す
        if (room.kind === "tutorial") {
          for (const c of this.connsOf.get(id) ?? []) send(c, { type: "left" });
          this.cleanup();
          return;
        }
        return this.requestJoin(conn, id, now);
      }
      case "forfeit": {
        if (room.kind !== "practice") return send(conn, { type: "error", message: "本番の試合は棄権できません" });
        this.leavePractice(id, room, now);
        this.afterLeavingPractice(id, now, null);
        return;
      }
    }
    this.broadcast(room, now);
  }

  disconnect(conn: Conn): void {
    const id = this.playerOf.get(conn);
    this.playerOf.delete(conn);
    if (!id) return;
    const conns = this.connsOf.get(id);
    conns?.delete(conn);
    if (conns && conns.size > 0) return; // 別のタブでまだつながっている
    this.connsOf.delete(id);
    const now = Date.now();
    // 待っている間に切断したら、待ち行列から外れる（誘いの途中なら、断ったのと同じ）
    if (this.isQueued(id)) this.dequeue(id, now);
    const room = this.roomOf.get(id);
    if (!room) return;
    if (room.kind === "practice") {
      // 練習試合は、切断したらその場でBotに引き継ぐ
      this.leavePractice(id, room, now);
      return;
    }
    room.leave(id);
    if (room.phase === "waiting") this.roomOf.delete(id);
    this.broadcast(room, Date.now());
    this.cleanup();
  }

  /** 定期的に呼ぶ。締め切りを過ぎたゲームを締め切り、全員に知らせる */
  tick(now: number): void {
    for (const room of [...this.rooms]) {
      if (room.tick(now)) {
        this.broadcast(room, now);
        this.afterChange(room, now);
      }
      if (room.kind !== "practice") continue;
      // 3ゲーム続けて不在で、Botに引き継がれた人
      for (const id of room.takeReplaced()) {
        if (this.roomOf.get(id) !== room) continue;
        this.roomOf.delete(id);
        this.afterLeavingPractice(id, now, "3ゲーム続けて不在だったので、練習試合を抜けました");
      }
      this.closeIfEmpty(room, now);
      const nextAt = this.practiceNextAt.get(room);
      if (room.phase === "finished" && nextAt !== undefined && now >= nextAt) this.restartPractice(room, now);
    }
    this.maybeFillWithResidents(now);
    // 返事の締め切りを過ぎた誘い：返事をしていない人は断ったものとする
    for (const invite of [...this.invites]) {
      if (now < invite.deadline) continue;
      this.closeInvite(
        invite,
        [...invite.needs].filter((m) => !invite.accepted.has(m)),
        now,
      );
    }
    this.cleanup();
  }

  /** 入室の前に、人生のお金で入れるかを確かめる（続いている試合に戻るときは確かめない） */
  private async requestJoin(conn: Conn, id: string, now: number): Promise<void> {
    const current = this.roomOf.get(id);
    const returning = current !== undefined && current.kind !== "practice" && current.phase !== "finished";
    if (this.life && !returning) {
      await this.finishing.get(id);
      let error: string | null;
      try {
        error = await this.life.checkEntry(id);
      } catch (e) {
        console.error(e);
        error = "サーバーで問題が起きました";
      }
      if (error) return send(conn, { type: "error", message: error });
      if (this.playerOf.get(conn) !== id) return; // 確かめている間に切断した
    }
    this.join(conn, id, now);
  }

  private join(conn: Conn, id: string, now: number): void {
    let room = this.roomOf.get(id);
    if (room && room.kind !== "practice" && room.phase === "finished") {
      this.roomOf.delete(id);
      room = undefined;
    }
    send(conn, { type: "welcome" });
    if (room && room.kind !== "practice") {
      room.join(id, now); // 入り直し：前回の部屋がまだ続いていれば、同じ席へ戻す
      this.broadcast(room, now);
      this.afterChange(room, now);
      if (room.phase !== "waiting") send(conn, { type: "chatHistory", messages: room.chatHistory() });
      return;
    }
    // 練習試合中なら、練習を続けたまま並ぶ
    if (!this.isQueued(id)) this.queue.push({ id, since: now });
    this.matchQueue(now);
    this.sendQueueViews(now);
    this.sendQueueState(id, now);
  }

  /** 待ち行列の先頭から4人ずつ、本番の部屋に入れて試合を始める */
  /**
   * 待ち行列の先頭から4人ずつ組にする（誘いの返事を待っている人は除く）。
   * 練習中の人がいなければすぐ本番を始め、いれば練習中の人にだけ誘いを出す
   * （待ち続けている人は「参加する」を押した時点で本番に同意している。設計_epic-practice 1章）
   */
  private matchQueue(now: number): void {
    const n = this.roomConfig.players;
    for (;;) {
      const group = this.queue.filter((q) => !this.inviteOf(q.id)).slice(0, n);
      if (group.length < n) return;
      const members = group.map((q) => q.id);
      const needs = members.filter((id) => this.roomOf.get(id)?.kind === "practice");
      if (needs.length === 0) {
        this.startReal(members, now);
        continue;
      }
      const invite: Invite = { members, needs: new Set(needs), accepted: new Set(), deadline: now + this.inviteMs };
      this.invites.push(invite);
      for (const id of needs) for (const c of this.connsOf.get(id) ?? []) send(c, { type: "invite", deadline: invite.deadline });
      for (const id of members) this.sendQueueState(id, now);
    }
  }

  private inviteOf(id: string): Invite | undefined {
    return this.invites.find((i) => i.members.includes(id));
  }

  /** 待ち行列から外す。誘いの途中なら、その人が断ったのと同じ扱いにする */
  private dequeue(id: string, now: number): void {
    const invite = this.inviteOf(id);
    if (invite) return this.closeInvite(invite, [id], now);
    this.queue = this.queue.filter((q) => q.id !== id);
    this.sendQueueViews(now);
  }

  /** 全員が受けた：本番を始める */
  private startFromInvite(invite: Invite, now: number): void {
    this.invites = this.invites.filter((i) => i !== invite);
    this.startReal(invite.members, now);
    for (const id of invite.members) for (const c of this.connsOf.get(id) ?? []) send(c, { type: "inviteClosed", result: "started" });
  }

  /** 誰かが断った（時間切れ・切断を含む）：断った人は待ち行列から外し、ほかの人は順番そのままで待ち行列に戻す */
  private closeInvite(invite: Invite, declined: string[], now: number): void {
    this.invites = this.invites.filter((i) => i !== invite);
    this.queue = this.queue.filter((q) => !declined.includes(q.id));
    for (const id of invite.members) {
      const result = declined.includes(id) ? "removed" : "returned";
      for (const c of this.connsOf.get(id) ?? []) send(c, { type: "inviteClosed", result });
    }
    this.matchQueue(now);
    this.sendQueueViews(now);
    for (const id of invite.members) this.sendQueueState(id, now);
  }

  /** 本番の部屋を作って始める（練習中の人は練習を抜ける）。residents があれば、空いた席に座らせる */
  private startReal(members: string[], now: number, residents: readonly ResidentSeat[] = []): void {
    this.queue = this.queue.filter((q) => !members.includes(q.id));
    const room = this.createRoom();
    for (const id of members) {
      // 練習中の人は、練習試合を抜けて（席はBotが引き継ぐ）本番へ
      const practice = this.roomOf.get(id);
      if (practice?.kind === "practice") this.leavePractice(id, practice, now);
      room.join(id, now);
      this.roomOf.set(id, room);
    }
    if (residents.length > 0) {
      const r = room.addResidents(residents, now);
      if (!r.ok) console.error(r.error);
    }
    this.broadcast(room, now);
    this.afterChange(room, now);
    this.sendToRoom(room, { type: "chatHistory", messages: room.chatHistory() });
    for (const id of members) this.sendQueueState(id, now);
  }

  /**
   * 待ち行列の先頭の人が residentFillMs 待っても4人そろわなければ、並んでいる人（4人未満）と住人で本番を始める。
   * 住人を選ぶのはDBを読むので非同期。選んでいる間に人がそろったり抜けたりしたら、選び直す
   */
  private maybeFillWithResidents(now: number): void {
    const gate = this.residents;
    if (!gate || this.filling) return;
    const head = this.queue.find((q) => !this.inviteOf(q.id) && !this.roomOf.has(q.id));
    if (!head || now - head.since < this.residentFillMs) return;
    const n = this.roomConfig.players;
    const members = this.queue.filter((q) => !this.inviteOf(q.id) && !this.roomOf.has(q.id)).slice(0, n).map((q) => q.id);
    if (members.length >= n) return; // 人間でそろう（matchQueue が始める）
    this.filling = true;
    const p = gate.pick(n - members.length, new Date(now)).then(
      (seats) => {
        this.filling = false;
        const at = Date.now();
        const still = members.every((id) => this.isQueued(id) && !this.roomOf.has(id) && !this.inviteOf(id) && this.connsOf.has(id));
        if (!still || seats.length !== n - members.length) {
          gate.release(seats.map((s) => s.id));
          return;
        }
        this.startReal(members, at, seats);
      },
      (error: unknown) => {
        this.filling = false;
        console.error(error);
      },
    );
    this.track(p);
  }

  /** 練習試合で遊ぶ：Botの席がある練習試合に途中参加する（人間が多いほうへ）。なければ新しく作る */
  private startPracticing(conn: Conn, id: string, now: number): void {
    const current = this.roomOf.get(id);
    if (current?.kind === "practice") return send(conn, { type: "error", message: "すでに練習試合中です" });
    if (current) return send(conn, { type: "error", message: "試合中です" });
    const q = this.queue.find((e) => e.id === id);
    if (!q) return send(conn, { type: "error", message: "先に試合に参加してください" });
    if (this.inviteOf(id)) return send(conn, { type: "error", message: "4人そろって、返事を待っています" });

    const open = this.rooms
      .filter((r) => r.kind === "practice" && r.phase === "playing" && r.freeBotSeats() > 0)
      .sort((a, b) => b.playerIds().length - a.playerIds().length)[0];
    let room: Room;
    if (open) {
      room = open;
      const r = room.reserveSeat(id);
      if (!r.ok) return send(conn, { type: "error", message: r.error });
      this.roomOf.set(id, room);
    } else {
      room = new Room(this.roomConfig, this.seed++, "practice");
      this.rooms.push(room);
      room.join(id, now);
      room.startWithBots(now);
      this.roomOf.set(id, room);
    }
    this.broadcast(room, now);
    this.afterChange(room, now);
    send(conn, { type: "chatHistory", messages: room.chatHistory() });
    this.sendQueueState(id, now);
  }

  /** 練習試合を抜ける（棄権・切断・本番へ移る）。席はBotが引き継ぐ */
  private leavePractice(id: string, room: Room, now: number): void {
    room.forfeit(id, now);
    room.takeReplaced(); // 自分で抜けた分。受け付け係がここで片付ける
    if (this.roomOf.get(id) === room) this.roomOf.delete(id);
    this.broadcast(room, now);
    this.closeIfEmpty(room, now);
  }

  /** 練習試合を抜けたあと：本番を待っていれば待つ画面へ、待っていなければロビーへ */
  private afterLeavingPractice(id: string, now: number, message: string | null): void {
    for (const c of this.connsOf.get(id) ?? []) {
      if (message) send(c, { type: "error", message });
      if (!this.isQueued(id)) send(c, { type: "left" });
    }
    this.sendQueueViews(now);
    this.sendQueueState(id, now);
  }

  /** 人間がいなくなった練習試合を閉じる */
  private closeIfEmpty(room: Room, now: number): void {
    if (room.kind !== "practice" || room.playerIds().length > 0) return;
    this.rooms = this.rooms.filter((r) => r !== room);
    this.closePracticeRecord(room, now);
  }

  /** 練習試合が終わったら、その部屋の人間で次の練習試合を始める（席は振り直し、空いた席はBot） */
  private restartPractice(old: Room, now: number): void {
    const ids = old.playerIds().filter((id) => this.roomOf.get(id) === old && this.connsOf.has(id));
    this.rooms = this.rooms.filter((r) => r !== old);
    for (const id of old.playerIds()) if (this.roomOf.get(id) === old) this.roomOf.delete(id);
    if (ids.length === 0) return;
    const room = new Room(this.roomConfig, this.seed++, "practice");
    this.rooms.push(room);
    for (const id of ids) {
      room.join(id, now);
      this.roomOf.set(id, room);
    }
    room.startWithBots(now);
    this.broadcast(room, now);
    this.afterChange(room, now);
    this.sendToRoom(room, { type: "chatHistory", messages: room.chatHistory() });
  }

  /** 本番の待ち行列での状態を、本人に送る */
  private sendQueueState(id: string, now: number): void {
    const q = this.queue.find((e) => e.id === id);
    const practicing = this.roomOf.get(id)?.kind === "practice";
    const inviting = this.inviteOf(id) !== undefined;
    const queue: QueueView = {
      queued: q !== undefined,
      since: q?.since ?? null,
      practicing,
      canPractice: this.practiceEnabled && q !== undefined && !practicing && !inviting,
      inviting,
    };
    for (const c of this.connsOf.get(id) ?? []) send(c, { type: "queue", queue });
  }

  /** 待ち行列に並んでいて、練習もしていない人に、待っている画面を送る */
  private sendQueueViews(now: number): void {
    const players = this.roomConfig.players;
    for (const { id } of this.queue) {
      if (this.roomOf.has(id)) continue;
      for (const conn of this.connsOf.get(id) ?? []) {
        send(conn, { type: "view", view: { phase: "waiting", joined: this.queue.length, players }, now });
      }
    }
  }

  /**
   * チュートリアル：新しい人生の最初に1回。Bot3人と台本どおりに遊ぶ（tutorial.ts）。
   * 練習試合の例外として、参加費を払い、結果が人生のお金に入る
   */
  private async startTutorial(conn: Conn, id: string, now: number): Promise<void> {
    const current = this.roomOf.get(id);
    if (current && current.phase !== "finished") {
      if (current.kind === "tutorial") return this.join(conn, id, now); // 入り直し
      return send(conn, { type: "error", message: "試合中です" });
    }
    if (this.isQueued(id)) return send(conn, { type: "error", message: "試合を探している間は始められません" });
    if (this.life?.checkTutorial) {
      let error: string | null;
      try {
        error = await this.life.checkTutorial(id);
      } catch (e) {
        console.error(e);
        error = "サーバーで問題が起きました";
      }
      if (error) return send(conn, { type: "error", message: error });
      if (this.playerOf.get(conn) !== id || this.roomOf.has(id)) return; // 確かめている間に切断した・ほかで始めた
    }
    const room = new Room(
      { ...this.roomConfig, rules: tutorialRules(this.roomConfig.rules), thinkMs: TUTORIAL_THINK_MS },
      this.seed++,
      "tutorial",
    );
    room.startTutorial(id, now);
    this.rooms.push(room);
    this.roomOf.set(id, room);
    send(conn, { type: "welcome" });
    this.broadcast(room, now);
    this.afterChange(room, now);
  }

  private createRoom(): Room {
    const room = new Room(this.roomConfig, this.seed++);
    this.rooms.push(room);
    return room;
  }

  /** 部屋の状態が変わったあと：試合が始まった・終わったら、人生のお金を動かす */
  private afterChange(room: Room, now: number): void {
    if (room.kind === "practice") return this.afterPracticeChange(room, now);
    if (!this.life) return;
    if (room.phase !== "waiting" && !this.started.has(room)) {
      const p = this.startLife(this.life, room, now);
      this.started.set(room, p);
      this.track(p.then(() => undefined));
    }
    if (room.phase === "finished" && !this.finishedRooms.has(room)) {
      this.finishedRooms.add(room);
      const p = this.finishLife(this.life, room, now);
      for (const id of room.playerIds()) this.finishing.set(id, p);
      this.track(
        p.finally(() => {
          for (const id of room.playerIds()) if (this.finishing.get(id) === p) this.finishing.delete(id);
        }),
      );
    }
  }

  /** 練習試合：記録を作る・閉じる。終わったら次の練習試合の時刻を決める */
  private afterPracticeChange(room: Room, now: number): void {
    if (room.phase === "finished" && !this.practiceNextAt.has(room)) this.practiceNextAt.set(room, now + this.practiceNextMs);
    const life = this.life;
    if (!life) return;
    if (room.phase !== "waiting" && !this.started.has(room)) {
      const seats = room.seatAssignments().map((a) => ({ seat: a.seat, accountId: a.bot ? null : a.playerId }));
      const p = life.startPractice(this.matchId(room), seats, new Date(now)).then(
        () => true,
        (error: unknown) => {
          console.error(error); // 記録が作れなくても、練習試合は続ける
          return false;
        },
      );
      this.started.set(room, p);
      this.track(p.then(() => undefined));
    }
    if (room.phase === "finished") this.closePracticeRecord(room, now);
  }

  private closePracticeRecord(room: Room, now: number): void {
    const life = this.life;
    const started = this.started.get(room);
    const summary = room.summary();
    if (!life || !started || !summary || this.finishedRooms.has(room)) return;
    this.finishedRooms.add(room);
    const matchId = this.matchId(room);
    this.track(
      started.then(async (ok) => {
        if (ok) await life.finishPractice(matchId, summary, new Date(now));
      }),
    );
  }

  /**
   * 賞賛・通報：試合中か、試合後の結果発表中に、同じ部屋の人間へ送る（Botには送れない）。
   * 送られたことは相手に知らせない
   */
  private async react(conn: Conn, id: string, room: Room, kind: "praise" | "report", seat: number, now: number): Promise<void> {
    if (room.phase === "waiting") return send(conn, { type: "error", message: "試合が始まってから送れます" });
    const target = room.seatAssignments().find((a) => a.seat === seat);
    if (!target) return send(conn, { type: "error", message: "その席はありません" });
    if (target.playerId === id) return send(conn, { type: "error", message: "自分には送れません" });
    if (target.bot) return send(conn, { type: "error", message: "Botには送れません" });
    if (!this.life?.react) return send(conn, { type: "reacted", kind, seat });
    let error: string | null;
    try {
      error = await this.life.react(kind, this.matchId(room), id, target.playerId, seat, new Date(now));
    } catch (e) {
      console.error(e);
      error = "サーバーで問題が起きました";
    }
    send(conn, error ? { type: "error", message: error } : { type: "reacted", kind, seat });
  }

  private matchId(room: Room): string {
    let id = this.matchIdOf.get(room);
    if (!id) {
      id = this.newMatchId();
      this.matchIdOf.set(room, id);
    }
    return id;
  }

  /** 試合の開始：参加費を払う。払えなければ（入る前の確認のあとで状態が変わったなど）試合を取りやめる */
  private async startLife(life: LifeGate, room: Room, now: number): Promise<boolean> {
    // チュートリアルのBotの席は、人生のお金と関係ない。Bot住人は人間と同じく参加費を払う
    const players = room
      .seatAssignments()
      .filter((a) => !a.bot || a.resident)
      .map((a) => ({ seat: a.seat, accountId: a.playerId }));
    try {
      await life.startMatch(this.matchId(room), room.kind === "tutorial" ? "tutorial" : "real", players, new Date(now));
      return true;
    } catch (error) {
      console.error(error);
      this.releaseResidents(room);
      this.abort(room, "試合を始められませんでした。もう一度試合を探してください");
      return false;
    }
  }

  /** 試合の終了：試合後の処理をして、それぞれに結果を送る */
  private async finishLife(life: LifeGate, room: Room, now: number): Promise<void> {
    if (!(await this.started.get(room))) return;
    const summary = room.summary();
    if (!summary) return;
    try {
      const settlements = await life.finishMatch(this.matchId(room), summary, new Date(now));
      for (const [accountId, settlement] of settlements ?? []) {
        if (this.roomOf.get(accountId) !== room) continue;
        for (const conn of this.connsOf.get(accountId) ?? []) send(conn, { type: "settlement", settlement });
      }
      if (this.residents && summary.seats.some((s) => s.resident)) await this.residents.afterMatch(summary, new Date(now));
    } catch (error) {
      // 試合は進行中のまま残る。次にサーバーを起動したときに無効になり、入場前の状態に戻る
      console.error(error);
      this.releaseResidents(room);
      return;
    }
    // 本番で棄権した人間（住人・Botを除く）は、棄権カウンターを上げる。チュートリアルは数えない
    if (room.kind !== "real" || !life.recordForfeit) return;
    for (const s of summary.seats) {
      if (!s.forfeited || s.bot) continue;
      try {
        await life.recordForfeit(s.playerId, this.matchId(room), new Date(now));
      } catch (error) {
        console.error(error);
      }
    }
  }

  /** 部屋に座っていた住人を戻す（試合を始められなかったとき） */
  private releaseResidents(room: Room): void {
    const ids = room.seatAssignments().filter((a) => a.resident).map((a) => a.playerId);
    if (ids.length > 0) this.residents?.release(ids);
  }

  /** 試合を取りやめる：部屋を消し、参加者をタイトルへ戻す */
  private abort(room: Room, message: string): void {
    this.rooms = this.rooms.filter((r) => r !== room);
    for (const id of room.playerIds()) {
      if (this.roomOf.get(id) !== room) continue;
      this.roomOf.delete(id);
      for (const conn of this.connsOf.get(id) ?? []) {
        send(conn, { type: "error", message });
        send(conn, { type: "left" });
      }
    }
  }

  /** チャットを運営用の記録として保存する（試合の記録ができてから） */
  private saveChat(room: Room, playerId: string, now: number): void {
    const life = this.life;
    const record = room.chatRecordForOperator().at(-1);
    const started = this.started.get(room);
    if (!life || !record || !started) return;
    const matchId = this.matchId(room);
    this.track(
      started.then(async (ok) => {
        if (!ok) return;
        try {
          await life.saveChat({
            matchId,
            seat: record.seat,
            accountId: playerId,
            text: record.text,
            original: record.original,
            masked: record.masked,
            at: new Date(now),
          });
        } catch (error) {
          console.error(error);
        }
      }),
    );
  }

  private track(p: Promise<void>): void {
    const safe = p.catch((error: unknown) => console.error(error));
    this.tasks.add(safe);
    void safe.finally(() => this.tasks.delete(safe));
  }

  /** 部屋の全員（まだその部屋にいる人）に同じメッセージを送る */
  private sendToRoom(room: Room, msg: ServerMessage): void {
    const text = JSON.stringify(msg);
    for (const id of room.playerIds()) {
      if (this.roomOf.get(id) !== room) continue;
      for (const conn of this.connsOf.get(id) ?? []) conn.send(text);
    }
  }

  private broadcast(room: Room, now: number): void {
    for (const id of room.playerIds()) {
      if (this.roomOf.get(id) !== room) continue; // もう次の部屋へ移った人には送らない
      const v = room.viewFor(id);
      if (!v.ok) continue;
      for (const conn of this.connsOf.get(id) ?? []) send(conn, { type: "view", view: v.value, now });
    }
  }

  /** 終わった部屋で、もう誰も見ていないものを片付ける */
  private cleanup(): void {
    this.rooms = this.rooms.filter((room) => {
      if (room.phase !== "finished") return true;
      const watching = room.playerIds().some((id) => this.roomOf.get(id) === room && this.connsOf.has(id));
      if (!watching) for (const id of room.playerIds()) if (this.roomOf.get(id) === room) this.roomOf.delete(id);
      return watching;
    });
  }
}

function send(conn: Conn, msg: ServerMessage): void {
  conn.send(JSON.stringify(msg));
}
