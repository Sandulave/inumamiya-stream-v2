import { parseArgs } from 'node:util';
import type {
  HighlightWorkerMode,
  WorkerOptions,
} from './highlight-worker.service';

function resolveMode(mode: string | undefined): HighlightWorkerMode {
  switch (mode) {
    case undefined:
    case 'server':
      return 'server-incremental';
    case 'analyze-missing-all':
    case 'missing-all':
    case 'local-analyze-missing-all':
      return 'local-analyze-missing-all';
    case 'reanalyze-all':
    case 'local-reanalyze-all':
      return 'local-reanalyze-all';
    default:
      throw new Error(
        '--mode must be server, analyze-missing-all, or reanalyze-all',
      );
  }
}

// Validate before creating a Nest context. A misspelled preview/dry-run must
// never silently turn into a regular publishing run.
export function parseWorkerOptions(argv: string[]): WorkerOptions {
  const { values, tokens } = parseArgs({
    // pnpm can forward a standalone separator after the script's --mode.
    args: argv.filter((arg) => arg !== '--'),
    options: {
      mode: { type: 'string' },
      'dry-run': { type: 'boolean' },
      scheduled: { type: 'boolean' },
      advanced: { type: 'boolean' },
      'max-vods': { type: 'string' },
      preview: { type: 'string' },
      'vod-id': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
    tokens: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name))
      throw new Error('Duplicate option --' + token.name);
    seen.add(token.name);
  }

  const mode = resolveMode(values.mode);
  if (
    values.scheduled &&
    (mode !== 'server-incremental' || values.preview || values['max-vods'])
  )
    throw new Error('--scheduled requires server mode without overrides');
  if (values.advanced && (!values.scheduled || values['dry-run']))
    throw new Error('--advanced requires --scheduled and cannot use --dry-run');
  const limit = values['max-vods'];
  if (
    limit !== undefined &&
    (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit)))
  ) {
    throw new Error('--max-vods must be a positive integer');
  }
  const selected = values['vod-id'];
  if (
    selected !== undefined &&
    (values.preview !== undefined || mode !== 'local-reanalyze-all')
  ) {
    throw new Error(
      '--vod-id requires reanalyze-all and cannot be combined with --preview',
    );
  }
  for (const id of [values.preview, selected]) {
    if (id !== undefined && !/^\d+$/.test(id))
      throw new Error('Expected a numeric VOD id');
  }
  return {
    mode,
    scheduled: values.scheduled,
    advanced: values.advanced,
    dryRun: values['dry-run'] ?? false,
    maxVods: limit === undefined ? undefined : Number(limit),
    previewVodId: values.preview,
    vodId: selected,
  };
}
