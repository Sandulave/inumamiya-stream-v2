import type { DatabaseSync } from 'node:sqlite';
import { setControl } from './archive-database';

export const DISCORD_WEBHOOK_SETTING = 'DISCORD_ARCHIVE_ANALYSIS_WEBHOOK_URL';

function discordEndpoint(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (
      url.origin !== 'https://discord.com' ||
      url.username ||
      url.password ||
      url.hash ||
      !/^\/api\/(?:v10\/)?webhooks\/\d+\/[\w-]+$/.test(url.pathname)
    )
      return;
    url.searchParams.set('wait', 'true');
    return url;
  } catch {
    return;
  }
}

export async function announceArchivePublication(
  db: DatabaseSync,
  webhook: string | undefined,
  video: { id: string; title: string },
  send: typeof fetch = fetch,
): Promise<void> {
  if (!webhook?.trim() || !/^\d{1,20}$/.test(video.id)) return;
  const warn = (status: string) =>
    console.warn('[Archive Discord] post not confirmed', video.id, status);
  const endpoint = discordEndpoint(webhook.trim());
  if (!endpoint) {
    warn('invalid_webhook');
    return;
  }

  const key = 'discordPublished:' + video.id;
  try {
    // Claim before posting. An interrupted request may already have reached
    // Discord, so a later run must not blindly resend it.
    const claim = db
      .prepare("INSERT OR IGNORE INTO controls VALUES (?, 'sending')")
      .run(key);
    if (!claim.changes) return;

    let status: string;
    try {
      const response = await send(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          username: 'アーカイブ解析',
          allowed_mentions: { parse: [] },
          content: 'アーカイブの見どころを公開しました。',
          embeds: [
            {
              title: Array.from(video.title.trim() || '配信アーカイブ')
                .slice(0, 120)
                .join(''),
              url:
                'https://stream.g1keibabattle.com/archives/' +
                video.id +
                '?view=highlights',
            },
          ],
        }),
      });
      status = response.ok ? 'sent' : 'http_' + response.status;
      await response.body?.cancel().catch(() => undefined);
    } catch {
      status = 'unconfirmed';
    }
    setControl(db, key, status);
    if (status === 'sent') console.log('[Archive Discord] posted', video.id);
    else warn(status);
  } catch {
    // Notification problems must not mark a published analysis as failed.
    warn('state_unavailable');
  }
}
