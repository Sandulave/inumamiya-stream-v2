import type { Segment } from './archive-supplement';

// Unversioned speech in an older catalog must stay private until re-indexed.
export const SPEECH_INDEX_VERSION = 'speech-3';

// The text in an ASR window can split a name, number or sensitive detail
// over several lines. Suppress the window and overlapping lines as a unit.
// This is a conservative additional filter, not consent to publish transcripts.
const privateDetails =
  /住所|番地|本名|電話|連絡先|住んで|免許証|口座|暗証|ぱすわーど|めーるあどれす|まいなんばー|個人情報|借金|債務|破産|自己はさん|逮捕|犯罪歴|病歴|診断書|入院|精神科|生活保護|自殺|\d{7}|[ぁ-ん一-龠a-z0-9ー]{2,24}(?:さん|君|くん|ちゃん|様|さま)/u;

export function searchableSegments(segments: Segment[]) {
  const windows = new Map<
    number,
    { start: number; end: number; text: string; withheld: boolean }
  >();
  for (const s of segments) {
    const window = windows.get(s.center) ?? {
      start: s.start,
      end: s.end,
      text: '',
      withheld: false,
    };
    window.start = Math.min(window.start, s.start);
    window.end = Math.max(window.end, s.end);
    if (s.privateWindow) window.withheld = true;
    window.text += s.text;
    windows.set(s.center, window);
  }
  const blocked = [...windows.values()].filter(
    ({ text, withheld }) =>
      withheld ||
      privateDetails.test(
        text
          .normalize('NFKC')
          .toLowerCase()
          .replace(/[ァ-ヶ]/gu, (c) =>
            String.fromCharCode(c.charCodeAt(0) - 96),
          )
          .replace(/[^ぁ-ん一-龠a-z0-9ー]/gu, ''),
      ),
  );
  // Screen the *full* windows first, including readouts. Otherwise
  // removing a copied name or number can expose the surrounding context.
  const readouts = segments.filter((s) => s.likelyRead);
  return segments.filter(
    (s) =>
      !readouts.some((r) => s.start < r.end && r.start < s.end) &&
      !blocked.some((w) => s.start < w.end && w.start < s.end),
  );
}
