-- 持ち物（決定事項6-1）。人生ごとに持つ。人生が終わったら、その人生の持ち物は差し押さえ（新しい人生には引き継がない）
CREATE TABLE life_items (
  life_id   text NOT NULL REFERENCES lives (id),
  item      text NOT NULL,
  -- 払った額（万円）。最初から持っていた物は0
  price     bigint NOT NULL CHECK (price >= 0),
  bought_at timestamptz NOT NULL,
  PRIMARY KEY (life_id, item)
);

-- チュートリアルができるまでは、鏡を最初から持っている扱い。今生きている人生にも配る
INSERT INTO life_items (life_id, item, price, bought_at)
SELECT id, 'mirror', 0, started_at FROM lives WHERE status = 'alive';
