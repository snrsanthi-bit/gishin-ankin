/**
 * 部屋の絵の設定（UI規則：ロビー「部屋の絵の作り方」）。
 * 画像（public/room/）があればそれを重ねて出し、なければコードで描いた仮の絵にする。
 * 当たり判定の多角形とテロップの位置は、それぞれの絵の座標で持つ
 */

export type SpotId = "door" | "mirror" | "pc" | "shelf" | "ledger";
export type ItemId = "mirror" | "ledger" | "chair" | "cat" | "ore-copper" | "ore-silver" | "ore-gold";

export type SpotDef = {
  id: SpotId;
  label: string;
  /** 準備中（中身がまだない） */
  soon: boolean;
  /** 家具の形に沿った当たり判定（絵の座標） */
  points: string;
  /** テロップを出す位置（家具の上の真ん中） */
  telop: [number, number];
  /** 持ち物なら、その物を持っているときだけ当たり判定を出す */
  item?: ItemId;
};

/** 画像の部屋（public/room/ に置く。コミットしない） */
export const PHOTO_ROOM = {
  width: 1376,
  height: 768,
  base: "/room/base.png",
  /** 空の4段階（昼・夕方・日暮れ・夜）。夕方と日暮れは同じ絵で、部屋の暗さだけ変える */
  skies: ["/room/sky-day.jpg", "/room/sky-sunset.jpg", "/room/sky-sunset.jpg", "/room/sky-night.jpg"],
  /** 重ねる順番（後ろのものほど手前） */
  items: [
    ["mirror", "/room/mirror.png"],
    ["chair", "/room/chair.png"],
    ["cat", "/room/cat.png"],
    ["ore-copper", "/room/ore-copper.png"],
    ["ore-silver", "/room/ore-silver.png"],
    ["ore-gold", "/room/ore-gold.png"],
    ["ledger", "/room/ledger.png"],
  ] as [ItemId, string][],
  spots: [
    {
      id: "mirror",
      label: "鏡：プロフィール",
      soon: false,
      item: "mirror",
      points: "90,132 218,152 230,168 272,532 194,608 108,608",
      telop: [180, 120],
    },
    {
      id: "shelf",
      label: "棚：鉱石市場",
      soon: false,
      points: "898,178 1212,178 1212,240 960,240 950,290 935,290 930,240 898,240",
      telop: [1055, 166],
    },
    {
      id: "pc",
      label: "パソコン：通販",
      soon: false,
      points: "1005,380 1155,410 1150,470 1125,540 1075,552 895,505 905,492 990,470",
      telop: [1075, 368],
    },
    {
      id: "ledger",
      label: "手帳：牌譜",
      soon: false,
      item: "ledger",
      points: "818,560 925,527 1000,556 1050,565 1100,590 1112,608 1080,628 1010,648 940,640 860,600 830,585",
      telop: [965, 515],
    },
  ] as SpotDef[],
};

/** コードで描いた仮の絵（1600×900） */
export const PLACEHOLDER_ROOM = {
  width: 1600,
  height: 900,
  spots: [
    { id: "door", label: "扉：試合に出る", soon: false, points: "230,240 440,240 440,690 230,690", telop: [335, 225] },
    {
      id: "mirror",
      label: "鏡：プロフィール",
      soon: false,
      item: "mirror",
      points: "500,300 520,262 580,262 600,300 600,560 500,560",
      telop: [550, 245],
    },
    {
      id: "pc",
      label: "パソコン：通販",
      soon: false,
      points: "690,418 870,418 870,560 940,560 940,690 640,690 640,560 690,560",
      telop: [780, 400],
    },
    { id: "shelf", label: "棚：鉱石市場", soon: false, points: "1210,180 1390,180 1390,520 1210,520", telop: [1300, 165] },
  ] as SpotDef[],
};

/**
 * 部屋に置く物：人生が持っている物（通販で買った物）。
 * 開発中は URL に ?room=all を付けると、全部の物を並べて見られる
 */
export function ownedItems(search: string, items: readonly string[], oreKinds: readonly string[] = []): Set<ItemId> {
  if (new URLSearchParams(search).get("room") === "all") {
    return new Set(PHOTO_ROOM.items.map(([id]) => id));
  }
  // 棚には、持っている鉱石の種類ごとに1つずつ並べる（部屋が状態を映す。UI規則）
  return new Set([...(items as ItemId[]), ...oreKinds.map((k) => `ore-${k}` as ItemId)]);
}
