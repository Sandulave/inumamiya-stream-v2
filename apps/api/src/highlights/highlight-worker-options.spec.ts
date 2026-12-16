import { parseWorkerOptions } from './highlight-worker-options';

describe('worker CLI', () => {
  it('keeps server and local modes, including the pnpm separator', () => {
    expect(parseWorkerOptions([])).toMatchObject({
      mode: 'server-incremental',
      dryRun: false,
    });
    expect(
      parseWorkerOptions([
        '--mode=server',
        '--',
        '--preview',
        '123',
        '--dry-run',
      ]),
    ).toMatchObject({
      mode: 'server-incremental',
      previewVodId: '123',
      dryRun: true,
    });
    expect(
      parseWorkerOptions(['--mode', 'missing-all', '--max-vods=2']),
    ).toMatchObject({
      mode: 'local-analyze-missing-all',
      maxVods: 2,
    });
    expect(
      parseWorkerOptions(['--mode=reanalyze-all', '--vod-id=123']),
    ).toMatchObject({
      mode: 'local-reanalyze-all',
      vodId: '123',
    });
  });
  it.each([
    '--prevew 123',
    '--dryrun',
    '--dry-run=false',
    '--preview',
    '--preview=',
    '--preview ../1',
    '--preview=123 --preview 456',
    '--mode=server --mode=reanalyze-all',
    '--mode',
    '--mode=',
    '--max-vods=0',
    '--max-vods 1.1',
    '--vod-id=1',
    '--mode=reanalyze-all --preview 1 --vod-id 2',
    '123',
  ])('rejects invalid or ambiguous flags before processing %s', (raw) => {
    expect(() => parseWorkerOptions(raw.split(' '))).toThrow();
  });
});
