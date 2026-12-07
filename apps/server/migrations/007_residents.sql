-- Bot住人の頭（性格と、人生の中で学んだこと）。住人はふつうのアカウントと人生を持ち（discord_id は 'resident:番号'）、
-- 頭だけをここに持つ。頭は人生ごと（life_id が今の人生と違えば、生まれ直す）
CREATE TABLE resident_brains (
  account_id text PRIMARY KEY REFERENCES accounts (id),
  brain      jsonb NOT NULL,
  updated_at timestamptz NOT NULL
);
