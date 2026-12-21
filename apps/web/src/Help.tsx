/**
 * 遊び方・規約・クレジット。ログインの画面、ロビー、試合の画面から開ける。
 * チュートリアルは体で覚える場、ここは絵と文で読み返す場（決定事項：チュートリアル設計、UI規則）。
 * 数字は今の設定（packages/rules の初期値）に合わせて書いている。設定を変えたら、ここも直す
 */
import { useState } from "react";

export type HelpTab = "rules" | "terms" | "credits";

const TABS: { id: HelpTab; label: string }[] = [
  { id: "rules", label: "遊び方" },
  { id: "terms", label: "規約" },
  { id: "credits", label: "クレジット" },
];

export function Help({ initial = "rules", onClose }: { initial?: HelpTab; onClose: () => void }) {
  const [tab, setTab] = useState<HelpTab>(initial);
  return (
    <div className="overlay" onClick={onClose}>
      <div className="shop help" role="dialog" aria-label="遊び方・規約" onClick={(e) => e.stopPropagation()}>
        <header className="shop-head">
          <nav className="help-tabs" role="tablist">
            {TABS.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={tab === t.id}
                className={tab === t.id ? "small on" : "small"}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </nav>
          <button className="small" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </header>
        <div className="help-body">
          {tab === "rules" && <Rules />}
          {tab === "terms" && <Terms />}
          {tab === "credits" && <Credits />}
        </div>
      </div>
    </div>
  );
}

/** 小さな図：4人の封筒がまんなかに集まり、4つに分かれて戻る */
function PotFigure({ amounts, bonus }: { amounts: number[]; bonus: string }) {
  const total = amounts.reduce((a, b) => a + b, 0);
  const xs = [40, 120, 200, 280];
  return (
    <svg className="help-fig" viewBox="0 0 320 150" role="img" aria-label={`出資 ${amounts.join("・")}万 → 合計${total}万を4人で山分け`}>
      {amounts.map((a, i) => (
        <g key={i}>
          <rect x={(xs[i] ?? 0) - 26} y={8} width={52} height={28} rx={6} className={a === 0 ? "fig-box zero" : "fig-box"} />
          <text x={xs[i]} y={27} textAnchor="middle" className="fig-text">
            {a}万
          </text>
          <line x1={xs[i]} y1={38} x2={160} y2={66} className="fig-arrow" />
        </g>
      ))}
      <ellipse cx={160} cy={80} rx={58} ry={16} className="fig-pot" />
      <text x={160} y={85} textAnchor="middle" className="fig-text strong">
        {total}万 {bonus}
      </text>
      {xs.map((x, i) => (
        <g key={i}>
          <line x1={160} y1={96} x2={x} y2={118} className="fig-arrow" />
          <text x={x} y={138} textAnchor="middle" className="fig-text">
            ¼
          </text>
        </g>
      ))}
    </svg>
  );
}

/** 小さな図：連続のランプ */
function LampsFigure({ lit }: { lit: number }) {
  return (
    <svg className="help-fig small" viewBox="0 0 220 40" role="img" aria-label={`連続 ${lit}/5`}>
      {[0, 1, 2, 3, 4].map((i) => (
        <circle key={i} cx={24 + i * 43} cy={20} r={12} className={i < lit ? "fig-lamp on" : "fig-lamp"} />
      ))}
    </svg>
  );
}

function Rules() {
  return (
    <article className="help-article">
      <section>
        <h3>人生・試合・ゲーム</h3>
        <p>
          あなたは1つの<strong>人生</strong>を生きます。試合は1日に1回で、4人で遊びます。1試合は<strong>10ゲーム</strong>です。
        </p>
        <p>
          試合に入るときに<strong>参加費</strong>（100万＋前の試合のボーナスに応じた上乗せ）を払います。100万は試合の元手になり、試合が終わると、持ち帰ったお金が人生の所持金に戻ります。
        </p>
      </section>

      <section>
        <h3>1ゲームの流れ</h3>
        <p>
          3分のうちに、自分の出資額を決めて「確定」します（全員が確定したら、すぐ次へ進みます）。集まったお金は、<strong>出資したかどうかに関係なく4人で山分け</strong>されます。
        </p>
        <PotFigure amounts={[100, 100, 100, 100]} bonus="＋ボーナス" />
        <p>
          全員が全額を出すと、<strong>協力ボーナス</strong>（出資総額の20%）が上乗せされ、みんなが増えます。
        </p>
      </section>

      <section>
        <h3>自分だけ出さないと…</h3>
        <PotFigure amounts={[0, 100, 100, 100]} bonus="" />
        <p>
          自分だけ0円にすると、手元の100万はそのままで、分け前（75万）ももらえます。<strong>そのゲームだけ見れば、出さない人が一番得</strong>をします。でも、みんながそうすると誰も増えません。
        </p>
        <p className="help-note">分け前が少ないことから「誰かが出していない」ことは分かります。誰なのかは分かりません。</p>
      </section>

      <section>
        <h3>連続とDraw</h3>
        <LampsFigure lit={3} />
        <p>
          全員が全額を出したゲームが<strong>5回続くとDraw</strong>で、試合はその場で終わります。所持金は全員の平均にそろえられ、次の試合の参加費は100万ちょうど（上乗せなし）になります。1位の人ほど、Drawで損をします。
        </p>
        <p>誰かが出し渋ると、連続は0に戻ります。</p>
      </section>

      <section>
        <h3>誰も出さなかったら</h3>
        <p>
          全員が0円だったゲームは、全員が所持金の5%を<strong>プール</strong>に払います。プールは、次に出資した人へ出資額まで配られます。
        </p>
      </section>

      <section>
        <h3>投票（吊る）</h3>
        <p>
          怪しい人は、投票で吊れます。投票権は<strong>1試合に1回</strong>。誰かが「投票を提案」すると、少しのあいだ賛成を受け付けます。賛成（提案した人を含む）が2人以上なら投票が始まり、賛成した人は投票権を使います。何人が賛成したかは誰にも分かりません。提案は1ゲームに1回まで、残り時間が少ないときはできません。
        </p>
        <p>
          投票の間は出資できません（時計は止まりません）。2票以上集まった席が吊られ、同じ票数なら誰も吊られません。結果は出資に戻る前に分かります。
        </p>
        <p>
          吊られた人は、そのゲームから、0円を出すと<strong>分配をもらえません</strong>。出せば今までどおりなので、<strong>疑いを晴らすには出すしかありません</strong>。
        </p>
      </section>

      <section>
        <h3>手がかり</h3>
        <ul>
          <li>
            🔍 確認：試合ごとに、どちらか一方を使えます。確認されたことは相手に分かりません。
            <ul>
              <li>所持金確認（無料）：1試合に1回、1人の「ゲーム開始時の所持金」を見られます。</li>
              <li>
                前のゲームの出資額（有料）：1人が直前のゲームに出した額を見られます。試合内のお金で払い、1試合に2回まで（1回目10万、2回目20万）。
                払ったお金は戻りません。全額だったかどうかは、額から自分で読み取ります。
              </li>
            </ul>
            <p className="hint">
              選び方のめやす：所持金には、それまでの抜け駆けが積み重なって表れます。出資額は直前の1ゲームだけですが、0円ならひと目で分かり、2人まで見られます。
              出資額を買っても自分のお金は増えません。怪しい人を当てて吊れれば、卓のみんなが助かります。
            </p>
          </li>
          <li>♛ 自分が1位のときは、毎ゲーム知らせます。</li>
          <li>試合が終わったら、牌譜で誰がいくら出していたかを答え合わせできます（席の番号だけで、誰だったかは分かりません）。</li>
        </ul>
      </section>

      <section>
        <h3>借金と人生の終わり</h3>
        <p>
          参加費が足りなければ、自動で借りて入ります（借りられるのは300万まで）。借金には試合ごとに<strong>10%の利息</strong>がつき、試合が終わるたびに所持金から返します。
        </p>
        <p>
          試合が終わったときに、<strong>次の参加費を払えなくなったら人生は終わり</strong>です。持ち物も記録もすべて消え、新しい人生はチュートリアルからやり直します。
        </p>
      </section>

      <section>
        <h3>部屋（ロビー）</h3>
        <ul>
          <li>
            扉：試合を探す。人がそろわなければ、少し待ったあと、空いた席に<strong>住人</strong>が座ります。住人は自分の人生を持つBotで、同じように参加費を払い、試合で学び、鉱石を売り買いして暮らしています（席には「Bot」と出ます）。住人も怪しい人を投票で吊り、吊ったあとはもう一度協力しようとします
          </li>
          <li>棚：鉱石市場。鉱石を持つと、そのぶん借りられる額が増えます（相場は試合ごとに動きます）</li>
          <li>パソコン：通販。鏡・手帳などの持ち物を買えます</li>
          <li>鏡：今の人生の記録（あなたにしか見えません）</li>
          <li>手帳：今の人生の牌譜</li>
          <li>窓の外：借金が重くなるほど、日が暮れていきます</li>
        </ul>
      </section>
    </article>
  );
}

function Terms() {
  return (
    <article className="help-article">
      <p className="help-note">テストプレイ中の約束ごとです。正式な利用規約とプライバシーポリシーは、公開までに用意します。</p>
      <section>
        <h3>してはいけないこと</h3>
        <ul>
          <li>暴言・差別・嫌がらせ</li>
          <li>個人情報（電話番号・メールアドレス・住所など）や外部のURLを書き込むこと</li>
          <li>ほかの人へのなりすまし</li>
          <li>自動で操作するプログラムや、不具合を使ってお金を増やすこと</li>
          <li>処分を逃れるために、アカウントを作り直すこと</li>
        </ul>
      </section>
      <section>
        <h3>違反ではないこと</h3>
        <ul>
          <li>
            <strong>ゲームの中の嘘。</strong>「全額出す」と言って出さない、なども駆け引きのうちです
          </li>
          <li>
            <strong>チーミング。</strong>仲間と示し合わせて参加する、ほかの場所で打ち合わせる、なども作戦のうちです
          </li>
        </ul>
        <p>これらを理由にした通報は、対応しません。</p>
      </section>
      <section>
        <h3>通報と処分</h3>
        <p>
          通報されたチャットは、運営が目で見て判断します。処分は、警告と<strong>マッチングまでの待ち時間</strong>で行います。アカウントを消したり、ずっと遊べなくしたりはしません。長い待ち時間（24時間以上）は、必ず運営が判断します。違反のない日が30日続くと、警告は1段階軽くなります。
        </p>
        <p>
          本番の試合で3ゲーム続けて、締め切りまでに何も入力しないと（離席・切断を含む）、<strong>棄権</strong>になります。自分で0円を入れたり、確定を押したりしていれば棄権にはなりません。棄権は違反ではありませんが、続くと試合を探せない待ち時間がつきます（1回目は記録だけ、2回目から10分・30分・1時間）。棄権のない日が7日続くと、1段階戻ります。
        </p>
      </section>
      <section>
        <h3>チャットの保存</h3>
        <p>
          通報への対応と不正の確認のため、試合のチャットを<strong>6か月</strong>保存します。通報された試合のチャットは、対応が終わったあとも、その処分の記録が残っている間は保存します。
        </p>
      </section>
      <section>
        <h3>ゲームの中のお金</h3>
        <p>
          ゲームの中のお金・鉱石・持ち物は、現実のお金に換えられず、プレイヤーどうしで売り買いすることもできません。アプリ内課金はありません。人生が終わると、その人生の資産と記録は消えます。
        </p>
      </section>
      <section>
        <h3>変更</h3>
        <p>ルールや数値は、テストプレイの結果を見て変えることがあります。</p>
      </section>
    </article>
  );
}

function Credits() {
  return (
    <article className="help-article">
      <section>
        <h3>疑心暗金</h3>
        <ul>
          <li>
            BGM：「Velvet Five」「めんどくさいなあ」南雲莉翠（
            <a href="https://nagumorizu.com/" target="_blank" rel="noreferrer">
              なぐもりずの音楽室
            </a>
            ）。音声データの取り出し・再配布はできません
          </li>
          <li>ロゴ：Google Stitch で AI 生成</li>
          <li>部屋の絵：Google Stitch で AI 生成</li>
        </ul>
      </section>
      <section>
        <h3>協力者</h3>
        <ul>
          <li>
            もー（
            <a href="https://x.com/moo_v_zz" target="_blank" rel="noreferrer">
              @moo_v_zz
            </a>
            ）
          </li>
          <li>
            さか（
            <a href="https://x.com/Saka_Poppo" target="_blank" rel="noreferrer">
              @Saka_Poppo
            </a>
            ）
          </li>
        </ul>
      </section>
    </article>
  );
}
