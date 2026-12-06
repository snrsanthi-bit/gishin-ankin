-- BGMの音声データ。公開のリポジトリに置けない（二次配布になる）ので、DBに入れておき、
-- ログインした人にだけ、そのままでは再生できない形にして渡す（pnpm bgm:upload で入れる）
CREATE TABLE bgm_tracks (
  scene      text PRIMARY KEY,
  title      text NOT NULL,
  data       bytea NOT NULL,
  updated_at timestamptz NOT NULL
);
