/**
 * 鉱石市場（決定事項6章、開発仕様 2・3-3・3-4・8章）。
 *
 * - 鉱石は1個ずつ持つ。担保評価額は買ったときに ⌊買値 × 担保率⌋ で固定し、相場に連動させない
 * - 相場 = ⌊基準価格 × 目標在庫 ÷ max(在庫, 1)⌋。基準価格の下限・上限で止める
 * - 買値 = ⌊相場 × 買値倍率⌋、売値 = ⌊相場 × 売値倍率⌋。お金はすべて万円の整数（1万円未満は切り捨て）
 * - 本番1試合が終わるごとに1個採掘し、運営の在庫に入れる（種類は出現割合で決める）
 * - 人生が終わった人の鉱石は差し押さえ待ちになり、本番1試合ごとに少しずつ在庫に戻す
 */
import { BP, type RulesConfig } from "./config.ts";
import type { LifeMoney } from "./life.ts";
import { canPayNextFee } from "./life.ts";

export const ORE_KINDS = ["copper", "silver", "gold"] as const;
export type OreKind = (typeof ORE_KINDS)[number];

export type OreKindConfig = {
  /** 表示名 */
  name: string;
  /** 出現割合（bp。全種類の合計で 10000） */
  weightBp: number;
  /** 基準価格（万円） */
  basePrice: number;
  /** 担保率（bp。110% → 11000） */
  collateralBp: number;
  /** 買値倍率（相場比、bp） */
  buyBp: number;
  /** 売値倍率（相場比、bp） */
  sellBp: number;
  /** 目標在庫（初期在庫も同じ）。見込み人数 × 出現割合 × 0.5 × 3 */
  targetStock: number;
};

export type MarketConfig = {
  kinds: Record<OreKind, OreKindConfig>;
  /** 相場の下限・上限（基準価格比、bp） */
  priceMinBp: number;
  priceMaxBp: number;
  /** 本番1試合あたりの採掘数 */
  minedPerMatch: number;
  /** 差し押さえた鉱石を、本番1試合ごとに在庫へ戻す数（0.5 なら2試合に1個） */
  seizedReturnPerMatch: number;
};

/** 開発仕様 2章の初期値。目標在庫は見込み40人で計算（40 × 割合 × 0.5 × 3） */
export const DEFAULT_MARKET: MarketConfig = {
  kinds: {
    copper: { name: "銅", weightBp: 6000, basePrice: 25, collateralBp: 11000, buyBp: 10500, sellBp: 9500, targetStock: 36 },
    silver: { name: "銀", weightBp: 3000, basePrice: 50, collateralBp: 11500, buyBp: 11000, sellBp: 9000, targetStock: 18 },
    gold: { name: "金", weightBp: 1000, basePrice: 100, collateralBp: 12000, buyBp: 12000, sellBp: 8000, targetStock: 6 },
  },
  priceMinBp: 2500,
  priceMaxBp: 40000,
  minedPerMatch: 1,
  seizedReturnPerMatch: 0.5,
};

/** 相場（万円） */
export function marketPrice(config: MarketConfig, kind: OreKind, stock: number): number {
  const k = config.kinds[kind];
  const raw = Math.floor((k.basePrice * k.targetStock) / Math.max(stock, 1));
  const min = Math.floor((k.basePrice * config.priceMinBp) / BP);
  const max = Math.floor((k.basePrice * config.priceMaxBp) / BP);
  return Math.min(max, Math.max(min, raw));
}

export const buyPrice = (config: MarketConfig, kind: OreKind, price: number): number =>
  Math.floor((price * config.kinds[kind].buyBp) / BP);

export const sellPrice = (config: MarketConfig, kind: OreKind, price: number): number =>
  Math.floor((price * config.kinds[kind].sellBp) / BP);

/** 担保評価額：買ったときに固定する */
export const collateralOf = (config: MarketConfig, kind: OreKind, paid: number): number =>
  Math.floor((paid * config.kinds[kind].collateralBp) / BP);

/** 採掘する種類を出現割合で決める（r は 0 以上 1 未満の乱数） */
export function mineKind(config: MarketConfig, r: number): OreKind {
  let acc = 0;
  const point = r * BP;
  for (const kind of ORE_KINDS) {
    acc += config.kinds[kind].weightBp;
    if (point < acc) return kind;
  }
  return ORE_KINDS[ORE_KINDS.length - 1] as OreKind;
}

export type HeldOre = { id: string; kind: OreKind; paid: number; collateral: number };

/**
 * 鉱石を買う（ロビー）。現金でだけ買える（借りて買うことはできない）。
 * 担保評価が支払額を上回るので、買ったことで次の参加費が払えなくなることはない（決定事項5-3）
 */
export function buyOre(
  config: MarketConfig,
  life: LifeMoney,
  kind: OreKind,
  price: number,
): { ok: true; life: LifeMoney; paid: number; collateral: number } | { ok: false; error: string } {
  const paid = buyPrice(config, kind, price);
  if (paid <= 0) return { ok: false, error: "今は買えません" };
  if (life.cash < paid) return { ok: false, error: "現金が足りません（借りて買うことはできません）" };
  return { ok: true, life: { ...life, cash: life.cash - paid }, paid, collateral: collateralOf(config, kind, paid) };
}

/**
 * 鉱石を売る（ロビー）。代金は、借金があれば先に返済に充て、残りを現金にする。
 * 売ったあとに次の参加費を払えなくなる売却はできない（決定事項5-3）
 */
export function sellOre(
  config: RulesConfig,
  market: MarketConfig,
  life: LifeMoney,
  ore: HeldOre,
  price: number,
  collateralTotal: number,
): { ok: true; life: LifeMoney; received: number; repaid: number } | { ok: false; error: string } {
  const received = sellPrice(market, ore.kind, price);
  const repaid = Math.min(life.debt, received);
  const after: LifeMoney = { ...life, debt: life.debt - repaid, cash: life.cash + received - repaid };
  if (!canPayNextFee(config, after, collateralTotal - ore.collateral)) {
    return { ok: false, error: "売ると次の参加費を払えなくなります" };
  }
  return { ok: true, life: after, received, repaid };
}

/** 何も選ばずに売るとき：失う担保 ÷ 得る現金 が最も小さいものから（決定事項6章） */
export function autoSellOrder(market: MarketConfig, ores: readonly HeldOre[], prices: Record<OreKind, number>): HeldOre[] {
  const ratio = (o: HeldOre) => {
    const cash = sellPrice(market, o.kind, prices[o.kind]);
    return cash > 0 ? o.collateral / cash : Number.POSITIVE_INFINITY;
  };
  return [...ores].sort((a, b) => ratio(a) - ratio(b) || a.id.localeCompare(b.id));
}
