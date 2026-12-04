/**
 * 人生のお金について、画面とやり取りする形。
 * 画面（ブラウザ）もこの型を読むので、Node.js の機能を使うファイルを import しない
 */
import type { ItemDef, ItemId } from "./items.ts";
import type { OreKind } from "@gishin-ankin/rules";

/** 画面に出す、人生のお金の状態 */
export type LifeView = {
  status: "alive" | "ended";
  cash: number;
  debt: number;
  interestAccYen: number;
  nextFee: number;
  /** 借入の上限（基本の限度額＋担保） */
  borrowingCap: number;
  /** 安全／危険（借金が基本の限度額を超えている） */
  danger: boolean;
  /** 次の試合で借りることになる額 */
  borrowNext: number;
  matchesPlayed: number;
  inMatch: boolean;
  /** 持っている物（決定事項6-1） */
  items: ItemId[];
  /** 通販の品ぞろえ。持っている物は owned */
  shop: (ItemDef & { owned: boolean })[];
  /** 持っている鉱石の担保評価額の合計（万円） */
  collateral: number;
  /** 持っている鉱石。sell は今売ったときの値段（取引の相場の売値） */
  ores: { id: string; kind: OreKind; paid: number; collateral: number; sell: number }[];
  /** 鉱石市場（取引の相場：自分の試合が終わった時点の相場）。stock は運営の在庫 */
  market: { kind: OreKind; name: string; price: number; buy: number; sell: number; collateralBp: number; stock: number }[];
};

/** 試合後の処理の結果（本人にだけ送る） */
export type SettlementView = {
  /** 持ち帰った試合内所持金 */
  moneyOut: number;
  interestAdded: number;
  repaid: number;
  /** 次の参加費と、その内訳（上乗せ分・端数の割引） */
  nextFee: number;
  surcharge: number;
  discount: number;
  lifeEnded: boolean;
  cash: number;
  debt: number;
  interestAccYen: number;
};

export type SeatPlayer = { seat: number; accountId: string };
