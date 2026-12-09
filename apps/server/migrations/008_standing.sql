-- 処分と棄権（決定事項8章「棄権のペナルティ」、10章「MVPの初期設定」）。アカウントにつく（人生をまたいで引き継ぐ）
-- 処分はすべて「マッチングまでの待ち時間」で表す（アカウントの削除・永久停止はしない）
CREATE TABLE account_standing (
  account_id     text PRIMARY KEY REFERENCES accounts (id),
  -- 警告の段階。最後の違反から WARNING_DECAY_DAYS ごとに1段階下がる（計算で下げる。ここには違反した時点の段階を持つ）
  warning_level  integer NOT NULL DEFAULT 0 CHECK (warning_level >= 0),
  -- 重大な違反で決まった、下がらない段階
  warning_floor  integer NOT NULL DEFAULT 0 CHECK (warning_floor >= 0 AND warning_floor <= warning_level),
  warning_at     timestamptz,
  -- 棄権カウンター（違反歴とは別）。最後の棄権から FORFEIT_DECAY_DAYS ごとに1段階下がる
  forfeit_level  integer NOT NULL DEFAULT 0 CHECK (forfeit_level >= 0),
  forfeit_at     timestamptz,
  -- この時刻まで試合を探せない（処分・棄権の待ち時間の長いほう）
  blocked_until  timestamptz,
  blocked_reason text CHECK (blocked_reason IN ('warning', 'forfeit'))
);

-- 処分・棄権の記録（運営の確認と、本人への知らせに使う）
CREATE TABLE sanctions (
  id           bigserial PRIMARY KEY,
  account_id   text NOT NULL REFERENCES accounts (id),
  kind         text NOT NULL CHECK (kind IN ('warning', 'serious', 'forfeit')),
  -- この記録で上がったあとの段階
  level        integer NOT NULL CHECK (level >= 1),
  wait_minutes integer NOT NULL CHECK (wait_minutes >= 0),
  match_id     text REFERENCES matches (id),
  -- 本人に見せる理由（運営が書く。棄権は空）
  note         text,
  created_at   timestamptz NOT NULL,
  -- 本人が知らせを見た時刻
  seen_at      timestamptz
);
CREATE INDEX sanctions_account ON sanctions (account_id, created_at);
