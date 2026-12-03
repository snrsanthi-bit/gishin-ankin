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
 * 通販の品ぞろえ【暫定】（2026-12-04）。手帳は安め、ほかは中くらい（人が増えたら高めにしてもよい）。
 * 鏡はチュートリアルで最初に買う物。チュートリアルができるまでは、新しい人生が最初から持っている
 */
export const ITEM_CATALOG: readonly ItemDef[] = [
  { id: "mirror", name: "鏡", price: 30, note: "自分の今の人生を映す（プロフィール）" },
  { id: "ledger", name: "手帳", price: 10, note: "これまでの試合を書き留める（牌譜）" },
  { id: "chair", name: "椅子", price: 60, note: "座り心地のいい椅子" },
  { id: "cat", name: "猫", price: 150, note: "部屋にいてくれる" },
];

/** チュートリアルができるまで、新しい人生が最初から持っている物 */
export const STARTER_ITEMS: readonly ItemId[] = ["mirror"];

export const isItemId = (v: unknown): v is ItemId => typeof v === "string" && (ITEM_IDS as readonly string[]).includes(v);
export const itemDef = (id: ItemId): ItemDef => ITEM_CATALOG.find((d) => d.id === id) as ItemDef;
