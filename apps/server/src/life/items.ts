/**
 * 持ち物（決定事項6-1）：パソコンの通販で買い、部屋の決まった場所に置く。
 * 売れない・担保にならない「持っているだけの物」。人生が終わると差し押さえられる（新しい人生は持っていない）。
 * 画面（ブラウザ）もこのファイルを読むので、Node.js の機能を使うものを import しない
 */

export const ITEM_IDS = ["mirror", "ledger", "chair", "cat"] as const;
export type ItemId = (typeof ITEM_IDS)[number];

export type ItemDef = {
  id: ItemId;
  name: string;
  /** 値段（万円）。設定値なので、人が増えたら上げてよい */
  price: number;
  /** 通販に出す説明（一言） */
  note: string;
};

/**
 * 通販の品ぞろえ【暫定】（2026-12-04、12-06 値上げ）。手帳は安め、鏡はチュートリアルで買える値段。
 * 椅子と猫はコレクションとして「頑張って買える」値段。チュートリアル直後（約366万）では届かず、
 * 何試合か生き延びてから買えるようにする。
 * 鏡はチュートリアルの最後に買う物（新しい人生は何も持っていない）
 */
export const ITEM_CATALOG: readonly ItemDef[] = [
  { id: "mirror", name: "鏡", price: 30, note: "自分の今の人生を映す（プロフィール）" },
  { id: "ledger", name: "手帳", price: 10, note: "これまでの試合を書き留める（牌譜）" },
  { id: "chair", name: "椅子", price: 500, note: "座り心地のいい椅子" },
  { id: "cat", name: "猫", price: 1000, note: "部屋にいてくれる" },
];

export const isItemId = (v: unknown): v is ItemId => typeof v === "string" && (ITEM_IDS as readonly string[]).includes(v);
export const itemDef = (id: ItemId): ItemDef => ITEM_CATALOG.find((d) => d.id === id) as ItemDef;
