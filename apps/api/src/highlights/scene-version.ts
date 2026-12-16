import { createHash } from 'node:crypto';

// Compare a displayed scene to the current catalog without retaining text,
// speech, titles or a second copy of the archive metadata in the audience DB.
export function sceneVersion(
  at: number,
  play: number,
  stop: number | null,
  title: string,
  detail: string,
  importance: number,
  categories: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([at, play, stop, title, detail, importance, categories]),
    )
    .digest('hex')
    .slice(0, 16);
}
