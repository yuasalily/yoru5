export const TALK_TOPICS = [
  "今日いちばんおいしかったものは？",
  "今日ちょっとだけよかったことは？",
  "いま部屋で聞こえている音は？",
  "夜になると食べたくなるものは？",
  "最近ふと思い出した昔のことは？",
  "明日の自分にひとこと言うなら？",
  "雨の夜と晴れた夜、どっちが好き？",
  "寝る前についやってしまうことは？",
  "最近ちょっと気になっていることは？",
  "コンビニでつい買ってしまうものは？",
  "いま一番行きたい場所はどこ？",
  "疲れた日に聴きたくなる音や曲は？",
  "今夜はこのあと何をして過ごす？",
  "最近「これでいいか」と手放したことは？",
  "季節の中でいちばん好きな時間帯は？",
  "もし明日だけ休みなら何をする？",
] as const;

export function pickRandomTopic(random: () => number = Math.random): string {
  const clamped = Math.min(1 - Number.EPSILON, Math.max(0, random()));
  const index = Math.floor(clamped * TALK_TOPICS.length);
  return TALK_TOPICS[index] ?? TALK_TOPICS[0];
}
