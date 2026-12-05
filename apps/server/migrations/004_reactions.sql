-- 賞賛・通報（決定事項10章、開発仕様 11章）。どちらも1試合につき、相手1人へ1回まで。自分には送れない
CREATE TABLE praises (
  match_id     text NOT NULL REFERENCES matches (id),
  from_account text NOT NULL REFERENCES accounts (id),
  to_account   text NOT NULL REFERENCES accounts (id),
  created_at   timestamptz NOT NULL,
  PRIMARY KEY (match_id, from_account, to_account),
  CHECK (from_account <> to_account)
);
CREATE INDEX praises_to ON praises (to_account);

-- 通報は運営が目で見て判断する（確認待ち → 対応済み）。通報された試合のチャットは chat_holds で残す
CREATE TABLE reports (
  match_id     text NOT NULL REFERENCES matches (id),
  from_account text NOT NULL REFERENCES accounts (id),
  to_account   text NOT NULL REFERENCES accounts (id),
  -- 通報したときの相手の席（チャットの席番号と突き合わせる）
  seat         integer NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  -- 運営の判断（対応したときに書く）
  decision     text,
  created_at   timestamptz NOT NULL,
  resolved_at  timestamptz,
  PRIMARY KEY (match_id, from_account, to_account),
  CHECK (from_account <> to_account)
);
CREATE INDEX reports_open ON reports (status, created_at);
