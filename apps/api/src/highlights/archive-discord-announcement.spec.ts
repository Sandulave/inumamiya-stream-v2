import { DatabaseSync } from 'node:sqlite';
import { announceArchivePublication } from './archive-discord-announcement';
import { control } from './archive-database';

const webhook = 'https://discord.com/api/webhooks/456/test_token?thread_id=789';
const video = { id: '123', title: '@everyone 今日の配信' };
const key = 'discordPublished:123';
let db: DatabaseSync;
let send: jest.MockedFunction<typeof fetch>;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE controls (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  send = jest.fn().mockResolvedValue(new Response(null, { status: 204 }));
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  db.close();
  jest.restoreAllMocks();
});

it('claims a VOD once, preserves the thread, and disables all mentions', async () => {
  await Promise.all([
    announceArchivePublication(db, webhook, video, send),
    announceArchivePublication(db, webhook, video, send),
  ]);
  expect(send).toHaveBeenCalledTimes(1);
  const [target, request] = send.mock.calls[0];
  expect(target).toBeInstanceOf(URL);
  expect((target as URL).href).toBe(webhook + '&wait=true');
  expect(request).toMatchObject({ method: 'POST', redirect: 'error' });
  expect(JSON.parse(request?.body as string)).toMatchObject({
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: video.title,
        url: 'https://stream.g1keibabattle.com/archives/123?view=highlights',
      },
    ],
  });
  expect(control(db, key)).toBe('sent');
});

it('does not send or claim when the webhook is missing or unsafe', async () => {
  for (const value of [
    undefined,
    ' ',
    'https://example.com/api/webhooks/456/a',
  ]) {
    await announceArchivePublication(db, value, video, send);
  }
  expect(send).not.toHaveBeenCalled();
  expect(control(db, key)).toBeUndefined();
});

it.each([429, 503])(
  'records HTTP %s without failing publication or resending',
  async (status) => {
    send.mockResolvedValue(new Response(null, { status }));
    await announceArchivePublication(db, webhook, video, send);
    await announceArchivePublication(db, webhook, video, send);
    expect(control(db, key)).toBe('http_' + status);
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it('does not leak the webhook or resend if a delivery is ambiguous', async () => {
  send.mockRejectedValue(new Error(webhook));
  await announceArchivePublication(db, webhook, video, send);
  await announceArchivePublication(db, webhook, video, send);
  expect(control(db, key)).toBe('unconfirmed');
  expect(console.warn).toHaveBeenCalledWith(
    '[Archive Discord] post not confirmed',
    '123',
    'unconfirmed',
  );
  expect(send).toHaveBeenCalledTimes(1);
});
