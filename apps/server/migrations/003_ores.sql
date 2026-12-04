-- 鉱石市場（決定事項6章、開発仕様 3-3・3-4）。鉱石は1個ずつ持つ
CREATE TABLE ores (
  id         text PRIMARY KEY,
  kind       text NOT NULL,
  -- stock：運営の在庫／owned：人生が持っている／seized：人生終了で差し押さえ、在庫に戻るのを待っている
  state      text NOT NULL CHECK (state IN ('stock', 'owned', 'seized')),
  life_id    text REFERENCES lives (id),
  -- 買った値段と担保評価額（万円）。担保評価額は買ったときに固定し、相場に連動させない
  paid       bigint CHECK (paid >= 0),
  collateral bigint CHECK (collateral >= 0),
  bought_at  timestamptz,
  mined_at   timestamptz NOT NULL,
  CHECK ((state = 'owned') = (life_id IS NOT NULL)),
  CHECK ((state = 'owned') = (paid IS NOT NULL AND collateral IS NOT NULL AND bought_at IS NOT NULL))
);
CREATE INDEX ores_by_life ON ores (life_id) WHERE state = 'owned';
CREATE INDEX ores_by_state ON ores (state, kind, mined_at);

-- 種類ごとの相場。本番の試合が終わるたびに、在庫から計算し直す
CREATE TABLE ore_market (
  kind                text PRIMARY KEY,
  price               bigint NOT NULL CHECK (price >= 0),
  -- 差し押さえた鉱石を在庫に戻す速さの端数（1000分の1個単位）
  seized_credit_milli integer NOT NULL DEFAULT 0,
  updated_at          timestamptz NOT NULL
);

-- 人生ごとの取引の相場：自分の試合が終わった時点の相場で、次の試合に入るまで取引できる（決定事項5-3）
CREATE TABLE life_quotes (
  life_id text NOT NULL REFERENCES lives (id),
  kind    text NOT NULL,
  price   bigint NOT NULL CHECK (price >= 0),
  PRIMARY KEY (life_id, kind)
);
