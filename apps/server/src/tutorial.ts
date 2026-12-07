/**
 * チュートリアル（「claude/チュートリアル設計.md」）。人生が始まるたびに1回、スキップなしで遊ぶ。
 *
 * - 自分1人とBot3人の試合。台本どおりの操作しかできない（出資額・所持金確認・投票の相手は台本で決まっている）
 * - 結果は毎回同じ。練習試合の例外として、人生のお金が動く（参加費100万を払い、Drawで終わる）
 * - 倍率はチュートリアル専用の固定値（本番の倍率を変えても、新しい人生のスタート資金が変わらないように）
 * - 終わったら、ロビーのパソコン（通販）で鏡を買うところまでがチュートリアル
 *
 * 台本（2026-12-05 決定：自分が吊られる場面を入れた10ゲーム、γ=0.15）
 * | ゲーム | 自分 | 裏切るBot | 体験させること |
 * | 1 | 全額 | 全額 | 全額出資とボーナス |
 * | 2 | 全額 | 0円 | 裏切られると減る。連続が0に戻る。分配が少ない＝誰かが出していない |
 * | 3 | 0円 | 全額 | 自分が裏切ると一番得に見える（1位の通知） |
 * | 4 | 全額（所持金確認・投票） | 全額 | Botが提案・賛成して投票イベントが開き、自分が吊られる（罰はこのゲームから効くが、全額なので影響しない） |
 * | 5 | 0円 | 全額 | 吊られると、0円のときは分配をもらえない（吊られていなければ280万、吊られて168万のまま） |
 * | 6〜10 | 全額 | 全額 | 連続が5に達してDraw |
 * 自分の試合内所持金は 120 → 96 → 196 → 168 → 168 → 193 → 230 → 275 → 330 → 396（Drawで平均にそろう）。
 * （2026-12-08 に、吊られた人が0円のときの取り分を半分 → 0 にした。5ゲーム目が 232 → 168 になり、Drawの結果は変わらない）
 * 鏡（30万）を買ったあとの 366万 が、新しい人生の実質的なスタート資金になる
 */
import { DEFAULT_CONFIG, type RulesConfig } from "@gishin-ankin/rules";

/** チュートリアル専用の固定倍率（本番の倍率と連動させない） */
export const TUTORIAL_ALPHA_BP = 500;
export const TUTORIAL_GAMMA_BP = 1500;

export const tutorialRules = (base: RulesConfig = DEFAULT_CONFIG): RulesConfig => ({
  ...base,
  alphaBp: TUTORIAL_ALPHA_BP,
  gammaBp: TUTORIAL_GAMMA_BP,
});

/** チュートリアルには締め切りがない（読む速さは人それぞれなので） */
export const TUTORIAL_THINK_MS = 24 * 60 * 60 * 1000;

/**
 * チュートリアルで強調する画面の場所。
 * 操作：allIn（全額）・zero（0）・confirm（確定）・check（席の🔍）・vote（席の「吊る」）・lobby（ロビーへ）。
 * 説明：money（自分の所持金）・last（前のゲームの内訳）・lamps（連続のランプ）・crown（1位の印）・hanged（吊られた印）・chat（チャットの入力）・voteBar（投票のお知らせ）
 */
export type TutorialFocus =
  | "allIn"
  | "zero"
  | "confirm"
  | "check"
  | "vote"
  | "lobby"
  | "money"
  | "last"
  | "lamps"
  | "crown"
  | "hanged"
  | "chat"
  | "voteBar";

export type TutorialStep = {
  /** 自分の出資：全額か0円 */
  you: "all" | 0;
  /** 裏切るBotの出資 */
  betrayer: "all" | 0;
  /** このゲームの受付が始まったら、Botの1人が提案・もう1人が賛成して投票イベントになり、Botは全員あなたに票を入れる */
  botsVote?: true;
  /** このゲームで、裏切ったBotの所持金を確認し、そのBotに票を入れる */
  check?: true;
  /** 案内（{betrayer} は裏切るBotの席の名前）。前のゲームの結果の説明と、このゲームでする操作 */
  text: string;
  /** 案内が触れている場所（強調する）。次にする操作は、進み具合からその場で決める */
  points?: TutorialFocus[];
};

export const TUTORIAL_SCRIPT: readonly TutorialStep[] = [
  {
    you: "all",
    betrayer: "all",
    text: "ようこそ。出資したお金は、4人全員で山分けされます。全員が全額を出すと、協力ボーナスが上乗せされます。まずは「全額出資」を押して、「確定」してください。",
  },
  {
    you: "all",
    betrayer: 0,
    points: ["money", "last", "lamps"],
    text: "全員が全額を出したので、所持金が増えました。もう一度、全額を出して確定してください。",
  },
  {
    you: 0,
    betrayer: "all",
    points: ["money", "last", "lamps"],
    text: "所持金が減り、連続も0に戻りました。分配が少ない＝誰かが出していません。今度は、あなたが0円を出してみましょう。出資額を0にして確定してください。",
  },
  {
    you: "all",
    betrayer: "all",
    botsVote: true,
    check: true,
    points: ["crown"],
    text: "自分だけ出さないと、そのゲームでは一番得をします。でも、ほかの人も見ています。誰かが「投票を提案」し、2人以上が賛成すると投票が始まります（賛成した人は投票権を使います）。投票の間は出資できません。2票以上集まった席が吊られ、吊られたかどうかは出資の前に分かります。所持金確認で {betrayer} を見てから、{betrayer} の「吊る」に票を入れてください。投票が終わったら、全額を出して確定してください。",
  },
  {
    you: 0,
    betrayer: "all",
    points: ["hanged"],
    text: "あなたが吊られました。吊られた人は、0円を出すと分配をもらえません（出せば今までどおりです）。試しに、もう一度0円を出して確定してください。",
  },
  {
    you: "all",
    betrayer: "all",
    points: ["last", "chat"],
    text: "吊られていなければ280万になるはずが、168万のまま増えませんでした。疑いを晴らすには、出すしかありません。チャットで協力を呼びかけて、全額を出して確定してください。",
  },
  {
    you: "all",
    betrayer: "all",
    points: ["lamps"],
    text: "全員が全額を出すと、連続が1つずつ増えます。5回続くとDrawで試合が終わります。ところで、さっきの所持金確認の代わりに、試合内のお金を払って「前のゲームの出資額」を見ることもできます（1試合に2回まで。どちらか一方だけ。チュートリアルでは使えません）。全額を出して確定してください。",
  },
  { you: "all", betrayer: "all", points: ["crown"], text: "1位の人ほど、Drawで平均にそろえられて損をします。それでも続けるかは、毎回の判断です。全額を出して確定してください。" },
  { you: "all", betrayer: "all", points: ["lamps"], text: "Drawまであと少しです。全額を出して確定してください。" },
  { you: "all", betrayer: "all", points: ["lamps"], text: "これで5回目です。全額を出して確定すると、Drawになります。" },
];

/** そのゲーム（0から）の台本。台本の外なら null */
export const stepOf = (game: number): TutorialStep | null => TUTORIAL_SCRIPT[game] ?? null;

/** 終わったあと：ロビーで鏡を買う */
export const TUTORIAL_MIRROR_TEXT = "試合の結果が人生のお金に入りました。最後に、部屋のパソコン（通販）で鏡を買いましょう。鏡には、今の人生の記録が映ります。";

export const fillText = (text: string, betrayer: string): string => text.replaceAll("{betrayer}", betrayer);
