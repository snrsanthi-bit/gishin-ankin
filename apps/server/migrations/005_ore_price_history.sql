-- 鉱石の相場の履歴（鉱石市場のカードの推移の線に使う）。本番の試合が終わって相場を計算し直すたびに1行ずつ
CREATE TABLE ore_price_history (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  price       bigint NOT NULL CHECK (price >= 0),
  recorded_at timestamptz NOT NULL
);
CREATE INDEX ore_price_history_by_kind ON ore_price_history (kind, id DESC);

-- 今の相場を最初の1行にする
INSERT INTO ore_price_history (kind, price, recorded_at) SELECT kind, price, updated_at FROM ore_market;
