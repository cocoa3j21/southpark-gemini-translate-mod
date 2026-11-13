/**
 * 一人称・口調の実視聴回帰例（記録のみ。有料 API は呼ばない）。
 * userAttributedSpeaker は人間向けメモであり、話者推論テストには使わない。
 */

const S1E11_PATH = "/episodes/44i3y3/south-park-tom-s-rhinoplasty-season-1-ep-11";

/** @type {import("./regression_first_person_sightings").RegressionSighting[]} */
const FIRST_PERSON_REGRESSION_SIGHTINGS = [
  {
    id: "s1e11-stan-present-best",
    episodePath: S1E11_PATH,
    episodeTitle: "Tom's Rhinoplasty",
    seasonEpisode: "S1E11",
    origExact: ["See? She liked my present the best!"],
    observedBadTranslation: "ほらね？あたしのプレゼントが一番だってさ！",
    userAttributedSpeaker: "Stan",
    userAttributedSpeakerNote:
      "視聴者がスタンの発話と確認。字幕本文に話者名は無い。拡張は本文から Stan と判定しない。",
    defectSummary:
      "話者未確定または Stan メタがあるべき文脈で、ウェンディ系の一人称「あたし」が付いた訳が表示された。",
    acceptableRemediation: [
      "一人称を省略できる形（例: プレゼントが一番だってさ）",
      "cue.voice または <v> で話者が Stan と確認できたときのみ、承認済み Stan 一人称「オレ」に合わせる"
    ],
    displayConflictNote:
      "同一スクショで英語字幕と日本語字幕の同時表示が確認できる。表示競合調査の参考資料。画像だけでちらつき原因を特定した扱いにはしない。",
    investigationWithoutApi: {
      speakerFromSubtitleText: "must_be_null",
      postprocessInjectsAtashi: false,
      wendyProfileOnNeutralLine: false
    },
    modelReverifyStatus: "not_run",
    apiCallsForThisRecord: false,
    recordedAt: "2026-11-11"
  }
];

function getFirstPersonRegressionSighting(id) {
  return FIRST_PERSON_REGRESSION_SIGHTINGS.find((row) => row.id === id) || null;
}

function origMatchesRegressionSighting(orig, id) {
  const row = getFirstPersonRegressionSighting(id);
  if (!row || typeof orig !== "string") return false;
  const trimmed = orig.trim();
  return row.origExact.some((exact) => exact === trimmed);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    S1E11_PATH,
    FIRST_PERSON_REGRESSION_SIGHTINGS,
    getFirstPersonRegressionSighting,
    origMatchesRegressionSighting
  };
}
