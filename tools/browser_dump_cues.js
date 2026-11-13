/**
 * @deprecated 通常運用では one_shot_episode_analysis.js を使ってください（cue + 既存訳を1回で取得）。
 * ページコンソールのみで cue だけ欲しい場合の最小フォールバック。
 */
(function spDumpOfficialCuesLegacy() {
  console.warn(
    "[sp-dump] 推奨: tools/one_shot_episode_analysis.js（content script 文脈で1回実行）"
  );
  const video = document.querySelector("video");
  if (!video || !video.textTracks) {
    console.error("[sp-dump] video または textTracks がありません。");
    return;
  }
  function vTagsIn(text) {
    const out = [];
    if (typeof text !== "string") return out;
    const re = /<v(?:\.[^>\s]+)?\s+([^>]+?)>/gi;
    let m;
    while ((m = re.exec(text)) !== null && out.length < 8) out.push(String(m[1]).trim());
    return out;
  }
  const tracks = [];
  for (let i = 0; i < video.textTracks.length; i++) {
    const track = video.textTracks[i];
    const cues = [];
    if (track.cues) {
      for (let c = 0; c < track.cues.length; c++) {
        const cue = track.cues[c];
        cues.push({
          id: cue.id || null,
          start: cue.startTime,
          end: cue.endTime,
          text: cue.text || "",
          voice: cue.voice || null,
          vTags: vTagsIn(cue.text)
        });
      }
    }
    tracks.push({
      label: track.label,
      kind: track.kind,
      cueCount: cues.length,
      cues
    });
  }
  const payload = {
    schema: "sp_official_cue_dump_v1",
    episodePath: location.pathname,
    tracks
  };
  const json = JSON.stringify(payload, null, 2);
  if (typeof copy === "function") copy(json);
  console.log(json);
  return payload;
})();
