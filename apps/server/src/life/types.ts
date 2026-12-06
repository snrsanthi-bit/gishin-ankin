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
  /** チュートリアルの段階：match＝試合をする／mirror＝ロビーで鏡を買う／null＝終わった */
  tutorial: "match" | "mirror" | null;
  /** 通販の品ぞろえ。持っている物は owned */
  shop: (ItemDef & { owned: boolean })[];
  /** 持っている鉱石の担保評価額の合計（万円） */
  collateral: number;
  /** 持っている鉱石。sell は今売ったときの値段（取引の相場の売値） */
  ores: { id: string; kind: OreKind; paid: number; collateral: number; sell: number }[];
  /** 鉱石市場（取引の相場：自分の試合が終わった時点の相場）。stock は運営の在庫 */
  market: {
    kind: OreKind;
    name: string;
    price: number;
    buy: number;
    sell: number;
    collateralBp: number;
    /** 買値・売値の倍率（相場比、bp） */
    buyBp: number;
    sellBp: number;
    stock: number;
    /** 相場の推移（古い順。本番の試合が終わるたびに1つ増える。最後が今の相場） */
    history: number[];
  }[];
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

export type AchievementView = { id: string; name: string; done: boolean };

/** プロフィール（鏡）。本人だけが見る。今の人生の記録だけ */
export type ProfileView = {
  /** 純資産 ＝ 現金 ＋ 鉱石の時価 − 借金（万円） */
  netWorth: number;
  /** 生存中の人生の中での純資産の順位と、その人数 */
  rank: number;
  players: number;
  /** 受けた賞賛の数（人生をまたいで数える。本人にだけ見せる） */
  praises: number;
  /** 生き延びた試合数（1試合＝1日） */
  days: number;
  draws: number;
  /** これまでの最高の純資産（試合ごとの記録は 現金 − 借金） */
  bestNetWorth: number;
  /** 試合で持ち帰った最高額 */
  bestMoneyOut: number;
  /** 裏切られても信じた回数 */
  keptFaith: number;
  achievements: AchievementView[];
  /** 試合ごとの純資産（現金 − 借金）。人生の軌跡に使う */
  history: { at: string; netWorth: number }[];
};

/** 牌譜の一覧の1行 */
export type RecordSummaryView = {
  matchId: string;
  at: string;
  kind: string;
  draw: boolean;
  moneyOut: number;
  rank: number;
  /** 自分が吊られたか */
  hanged: boolean;
};

/** 牌譜（1試合）。席番号と出資額だけ */
export type RecordDetailView = {
  matchId: string;
  at: string;
  draw: boolean;
  mySeat: number;
  seats: number;
  /** ゲームごとの席ごとの出資額（棄権した席は null） */
  contributions: (number | null)[][];
  /** ゲームごとに全員が全額出資したか */
  allIn: boolean[];
  votes: { game: number; hangedSeat: number | null }[];
};

/** 人生の軌跡：人生が終わったとき、記録を消す前に1回だけ見せる */
export type TrajectoryView = Omit<ProfileView, "rank" | "players" | "praises"> & {
  startedAt: string;
  endedAt: string;
  /** 人生が終わった試合のあと：現金・借金・払えなかった次の参加費 */
  final: { cash: number; debt: number; nextFee: number };
  /** 差し押さえられた持ち物の名前 */
  items: string[];
};
