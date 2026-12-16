import type { ChatContext } from './archive-chat-cues';
import { baseId, record, textSafe } from './archive-projection';
import { discourse } from './archive-story-discourse';
import { lexicon } from './archive-story-language';
import { evidenceFor } from './archive-story-notes';
import { withReactionFallback } from './archive-story-reactions';
import { sceneReader } from './archive-story-scene';
import type { Supplement } from './archive-supplement';
import {
  STORY,
  type HighlightAnalysis,
  type MomentCandidate,
  type SceneStory,
} from './highlight-analysis.types';

export const STORY_VERSION = 'story-ja-5';
export function supportsStories(base: HighlightAnalysis) {
  return (
    baseId(base) &&
    record(base.analysis) &&
    base.analysis.schemaVersion === 2 &&
    base.analysis.wordingVersion === 'ja-5'
  );
}

export function storyWriter(
  base: HighlightAnalysis,
  extra: Supplement | null | undefined,
  context?: ChatContext,
) {
  if (!supportsStories(base)) return;
  const read = sceneReader(base, extra, context);
  return (
    raw: MomentCandidate,
    shown: MomentCandidate = raw,
    edit?: Pick<MomentCandidate, 'title' | 'description'>,
  ): MomentCandidate => {
    if (!raw.category || !raw.endSeconds) return shown;
    const scene = read(raw, shown);
    const copy = withReactionFallback(scene, discourse(scene));
    const titleEdited = textSafe(edit?.title, 80);
    const descriptionEdited = textSafe(edit?.description, 200);
    const story: SceneStory = {
      version: STORY_VERSION,
      kind: copy.kind,
      reason: copy.reason,
      evidence: evidenceFor(copy, titleEdited || descriptionEdited),
      ...(titleEdited ? { titleEdited: true } : {}),
      ...(descriptionEdited ? { descriptionEdited: true } : {}),
    };
    return {
      ...shown,
      title: titleEdited ? edit.title : copy.title,
      description: descriptionEdited
        ? edit.description
        : (copy.description ?? null),
      topic: copy.theme ? lexicon[copy.theme][0] : undefined,
      wording: edit
        ? 'editor'
        : copy.kind === 'speech' || copy.kind === 'exchange'
          ? 'transcript'
          : 'signals',
      [STORY]: story,
    };
  };
}
