/**
 * 接続と部屋の受付係。WebSocket ライブラリには依存しない（Conn は send だけを持つ）。
 * - 接続ごとに、誰の接続か（ログインしたアカウントの id）を attach で決める。プレイヤーの id は送られてきたものを使わない
 * - 入室してきた人を本番の待ち行列に並べ、4人そろったら部屋を作って試合を始める
 *   （部屋とは別に並ぶのは、練習試合をしながら本番を待てるようにするため。設計_epic-practice 2章）
 * - メッセージを部屋の操作に変える
 * - 状態が変わったら、その部屋の全員に、それぞれの見え方で画面情報を送る
 * - 人生のお金（life）があれば、入室前に入れるか確かめ、試合の開始・終了でお金を動かす。
 *   お金の処理（DB）は非同期で、試合の進行（部屋）は止めない。life がなければ今までどおりお金は動かない
 */
import { randomUUID } from "node:crypto";
import type { ChatToSave } from "./life/archive.ts";
import type { SeatPlayer, SettlementView } from "./life/types.ts";
import { DEFAULT_ROOM_CONFIG, Room, type MatchSummary, type RoomConfig } from "./room.ts";
import { parseClientMessage, type ServerMessage } from "./protocol.ts";

export interface Conn {
  send(text: string): void;
}

/** 人生のお金とのつなぎ目（LifeService と Archive を、この形で渡す） */
export interface LifeGate {
  /** 入れない理由。入れるなら null */
  checkEntry(accountId: string): Promise<string | null>;
  startMatch(matchId: string, kind: "real", players: readonly SeatPlayer[], now: Date): Promise<void>;
  finishMatch(matchId: string, summary: MatchSummary, now: Date): Promise<Map<string, SettlementView> | null>;
  saveChat(chat: ChatToSave): Promise<void>;
}

export type HubOptions = {
  roomConfig?: RoomConfig;
  /** 部屋ごとの乱数の種。テストで固定するときに使う */
  seed?: number;
  life?: LifeGate;
  newMatchId?: () => string;
};

export class Hub {
  private readonly roomConfig: RoomConfig;
  private seed: number;
  private rooms: Room[] = [];
  private readonly roomOf = new Map<string, Room>();
  /** 本番の待ち行列（来た順）。並んでいる人は、まだ部屋に入っていない */
  private queue: { id: string; since: number }[] = [];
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

  constructor(options: HubOptions = {}) {
    this.roomConfig = options.roomConfig ?? DEFAULT_ROOM_CONFIG;
    this.seed = options.seed ?? Math.floor(Math.random() * 1e9);
    this.life = options.life ?? null;
    this.newMatchId = options.newMatchId ?? randomUUID;
  }

  /** お金の処理（非同期）がすべて終わるまで待つ（テスト用） */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all([...this.tasks]);
  }

  /** 試合の途中か（リロードしたあと、自動で試合に戻すかどうかに使う） */
  isPlaying(playerId: string): boolean {
    return this.roomOf.get(playerId)?.phase === "playing";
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

    if (msg.type === "join") return this.requestJoin(conn, id, now);

    const room = this.roomOf.get(id);
    if (!room && this.isQueued(id)) {
      const message = msg.type === "chat" ? "試合が始まってから話せます" : "試合が始まるのを待っています";
      return send(conn, { type: "error", message });
    }
    if (!room) return send(conn, { type: "error", message: "先に入室してください" });

    switch (msg.type) {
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
      case "checkMoney": {
        const r = room.checkMoney(id, msg.seat);
        if (!r.ok) return send(conn, { type: "error", message: r.error });
        send(conn, { type: "moneyCheck", seat: msg.seat, money: r.value });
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
        this.roomOf.delete(id);
        return this.requestJoin(conn, id, now);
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
    if (this.isQueued(id)) {
      // 待っている間に切断したら、待ち行列から外れる
      this.queue = this.queue.filter((q) => q.id !== id);
      this.sendQueueViews();
    }
    const room = this.roomOf.get(id);
    if (!room) return;
    room.leave(id);
    if (room.phase === "waiting") this.roomOf.delete(id);
    this.broadcast(room, Date.now());
    this.cleanup();
  }

  /** 定期的に呼ぶ。締め切りを過ぎたゲームを締め切り、全員に知らせる */
  tick(now: number): void {
    for (const room of this.rooms) {
      if (room.tick(now)) {
        this.broadcast(room, now);
        this.afterChange(room, now);
      }
    }
    this.cleanup();
  }

  /** 入室の前に、人生のお金で入れるかを確かめる（続いている試合に戻るときは確かめない） */
  private async requestJoin(conn: Conn, id: string, now: number): Promise<void> {
    const current = this.roomOf.get(id);
    const returning = current !== undefined && current.phase !== "finished";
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
    if (room?.phase === "finished") {
      this.roomOf.delete(id);
      room = undefined;
    }
    send(conn, { type: "welcome" });
    if (room) {
      room.join(id, now); // 入り直し：前回の部屋がまだ続いていれば、同じ席へ戻す
      this.broadcast(room, now);
      this.afterChange(room, now);
      if (room.phase !== "waiting") send(conn, { type: "chatHistory", messages: room.chatHistory() });
      return;
    }
    if (!this.isQueued(id)) this.queue.push({ id, since: now });
    this.matchQueue(now);
    this.sendQueueViews();
  }

  /** 待ち行列の先頭から4人ずつ、本番の部屋に入れて試合を始める */
  private matchQueue(now: number): void {
    const n = this.roomConfig.players;
    while (this.queue.length >= n) {
      const group = this.queue.slice(0, n);
      this.queue = this.queue.slice(n);
      const room = this.createRoom();
      for (const { id } of group) {
        room.join(id, now);
        this.roomOf.set(id, room);
      }
      this.broadcast(room, now);
      this.afterChange(room, now);
      this.sendToRoom(room, { type: "chatHistory", messages: room.chatHistory() });
    }
  }

  /** 待ち行列に並んでいる人に、待っている画面を送る */
  private sendQueueViews(): void {
    const players = this.roomConfig.players;
    for (const { id } of this.queue) {
      for (const conn of this.connsOf.get(id) ?? []) {
        send(conn, { type: "view", view: { phase: "waiting", joined: this.queue.length, players }, now: Date.now() });
      }
    }
  }

  private createRoom(): Room {
    const room = new Room(this.roomConfig, this.seed++);
    this.rooms.push(room);
    return room;
  }

  /** 部屋の状態が変わったあと：試合が始まった・終わったら、人生のお金を動かす */
  private afterChange(room: Room, now: number): void {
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
    const players = room.seatAssignments().map((a) => ({ seat: a.seat, accountId: a.playerId }));
    try {
      await life.startMatch(this.matchId(room), "real", players, new Date(now));
      return true;
    } catch (error) {
      console.error(error);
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
    } catch (error) {
      // 試合は進行中のまま残る。次にサーバーを起動したときに無効になり、入場前の状態に戻る
      console.error(error);
    }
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
