import type { HighlightKind } from '../../highlights/types';

export type Run = {
  id: number;
  kind: 'manual' | 'scheduled' | 'advanced';
  startedAt: number;
  finishedAt: number | null;
  stage: string;
  vodId: string | null;
  error: string | null;
  succeeded: number;
  failed: number;
  nextTick: number | null;
  memoryPeak: number | null;
  cpuMicros: number | null;
  cacheBytes: number | null;
  freeBytes: number | null;
};
export type Archive = {
  vodId: string;
  title: string;
  createdAt: string;
  durationSeconds: number;
  completedAt: number | null;
  priority: number;
  live: number;
  available: number;
  ready: number;
  partial: number;
  stage: string | null;
  attempts: number | null;
  retryAt: number | null;
  failure: string | null;
  advanced: string | null;
  advancedAttempts: number;
  advancedRetryAt: number;
  advancedError: string | null;
  request: string | null;
  version: string | null;
  previewAt: number | null;
  previewError: string | null;
  indexError: number;
  verificationAt: number | null;
  metrics: Partial<
    Record<
      | 'prepareMs'
      | 'thumbnailsMs'
      | 'finalizeMs'
      | 'totalMs'
      | 'audioBytes'
      | 'chatFileBytes'
      | 'thumbnailBytes',
      number
    >
  >;
  advancedMetrics: Partial<
    Record<'seconds' | 'selected' | 'selectedSeconds' | 'recognizedSeconds' | 'cacheHits', number>
  >;
};
export type Overview = {
  now: number;
  last: Run | null;
  lastSuccess: number | null;
  lastAdvancedSuccess: number | null;
  maintenance: {
    checkedAt: number | null;
    stale: boolean;
    issues: string[];
    backupAt: number | null;
    backupBytes: number | null;
    analyticsBytes: number | null;
    freeBytes: number | null;
  } | null;
  runs: Run[];
  current: Run | null;
  heartbeat: number | null;
  recent: boolean;
  progress: {
    stage?: string;
    completed?: number;
    selected?: number;
    durationSeconds?: number;
    seconds?: number;
    tsBytes?: number;
  } | null;
  counts: {
    waiting: number;
    running: number;
    done: number;
    failed: number;
    live: number;
    expired: number;
  };
  paused: boolean;
  pruneRequested: boolean;
  fts: string;
  speechSearch: boolean;
  advancedAllowed: boolean;
  advanced: boolean;
  twitchRetryAt: number | null;
  lastSync: number | null;
  archives: Archive[];
};
export type Changes = {
  title?: string;
  description?: string;
  category?: HighlightKind;
  playbackStartSeconds?: number;
  endSeconds?: number;
};
export type Scene = Changes & {
  sceneVersion?: string;
  origin?: 'conversation' | 'acoustic';
  startSeconds?: number;
  causeSeconds?: number;
  timestampSeconds: number;
  audioScore: number;
  chatScore: number;
  rankScore?: number;
  importance?: number;
  evidence?: 'multiple' | 'single' | 'tentative';
  participantCount?: number;
  reactorCount?: number;
  reactionScore?: number;
  contentScore?: number | null;
  audioPeakTimestampSeconds?: number | null;
  chatPeakTimestampSeconds?: number | null;
  reasons?: string[];
  wording?: 'signals' | 'transcript' | 'editor';
  evidenceTimes?: Array<{ source: string; seconds: number }>;
};
export type Comparison = {
  vodId: string;
  durationSeconds: number;
  analysis: {
    algorithmVersion: string;
    inputs?: { audio?: boolean; chat?: boolean };
    settingsSha256?: string;
    scoringVersion?: string;
    wordingVersion?: string;
    recognition?: {
      engine: string;
      modelSha256: string;
      selectionVersion?: string;
      runtime?: { platform: string; cliSha256: string; threads: number };
      events?: {
        version: string;
        modelSha256: string;
        status: 'ready' | 'unavailable' | 'over_budget';
        added: number;
        cacheHit: boolean;
        selectedSeconds: number;
        frames: number;
        seconds: number;
      };
      selectorVersion: string;
      selectedSeconds: number;
    };
  };
  momentCandidates: Scene[];
};
export function inputSummary(analysis: Comparison['analysis']) {
  const label = (value?: boolean) => (value === true ? 'あり' : value === false ? '欠損' : '記録なし');
  return '音声入力 ' + label(analysis.inputs?.audio) + '　チャット入力 ' + label(analysis.inputs?.chat);
}

export const ratings = {
  good: '良い',
  false_positive: '誤検出',
  low: '重要度が低い',
  early: '開始が早い',
  late: '開始が遅い',
  end: '終了位置が不適切',
  title: 'タイトルが不適切',
  category: '分類が不適切',
  missed: '検出漏れ',
  reviewed: '全候補を確認済みの範囲',
};
export type Rating = keyof typeof ratings;
export type Review = {
  id: number;
  at: number;
  verdict: Rating;
  start: number;
  end: number;
  importance?: number;
  reason?: string;
  category?: HighlightKind;
  createdAt: number;
  snapshot: string;
  startConfirmed: boolean;
  endConfirmed: boolean;
};
export type Detail = {
  archive: Pick<
    Archive,
    | 'vodId'
    | 'title'
    | 'createdAt'
    | 'durationSeconds'
    | 'available'
    | 'completedAt'
    | 'live'
    | 'ready'
    | 'request'
    | 'previewAt'
    | 'previewError'
    | 'version'
    | 'advanced'
  >;
  key: string | null;
  snapshot: string | null;
  model: string | null;
  preview: Comparison | null;
  basis: Comparison | null;
  original: Comparison | null;
  published: Comparison | null;
  history: { at: number; key: string; result: Comparison }[];
  edits: { at: number; changes: Changes; matched: boolean; timingHeld?: boolean }[];
  feedback: Review[];
};
export type Send = (action: string, options?: Record<string, unknown>) => Promise<boolean>;
export function instant(value?: string | number | null) {
  return value
    ? new Intl.DateTimeFormat('ja-JP', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: 'Asia/Tokyo',
      }).format(new Date(value))
    : '—';
}
export const bytes = (n?: number | null) =>
  n == null ? '—' : (n / 1048576).toLocaleString('ja-JP', { maximumFractionDigits: 2 }) + ' MiB';
export const secs = (n?: number | null) =>
  n == null ? '—' : n.toLocaleString('ja-JP', { maximumFractionDigits: 2 }) + '秒';
export const describe = (value: string | null | undefined) =>
  value
    ? ((
        {
          scheduled: '自動',
          advanced: '会話解析',
          manual: '手動',
          checking: '開始確認',
          pruning: '期限・容量に沿ってキャッシュを整理中',
          listing: '一覧の照合',
          preparing: '基本解析の準備',
          acquiring: '入力を取得中',
          analyzing: '特徴量・見どころを計算中',
          analyzed: '候補の抽出完了',
          finalizing: '画像・チャプターを処理中',
          confirming: '公開状態を確認中',
          publishing: '公開処理中',
          preview: 'プレビュー',
          done: '正常終了',
          waiting: '見送り',
          failed: '失敗',
          blocked: '自動再試行を停止',
          pending: '待機',
          complete: '完了',
          no_speech: '認識結果なし',
          skipped: '対象外',
          paused: '一時停止中',
          cache_busy: '別の処理がキャッシュを使用中',
          rate_limited: '取得回数制限',
          access_denied: 'アクセス不可',
          storage: '保存先に接続できません',
          revision_unavailable: '公開中の原本を退避できません。空き容量と保存先を確認してください',
          index_failed: '公開結果を検索に反映できません',
          capacity: 'ディスク容量不足',
          memory: 'メモリ不足',
          load: 'CPU 負荷が高いため待機',
          timeout: '時間制限',
          integrity: '入力または出力の整合性',
          pipeline: '解析処理のエラー',
          chat_download: 'チャットの取得失敗',
          media_download: '音声・画像の取得失敗',
          media_tool: '解析ツールを実行できません',
          not_final: '配信の確定を待っています',
          recognition: '音声認識処理の失敗',
          interrupted: '中断',
          twitch: '配信情報の取得失敗',
          disabled: '無効',
          sync: '配信一覧の更新待ち。基本解析の定期実行を確認してください',
          basic_pending: '基本解析を優先',
          no_audio_cache: '保存音声なし',
          stale_base: '保存した解析と公開版が異なるため会話解析を保留',
          publication_changed: '公開版の再確認待ち',
          publication_conflict: '別の更新を確認。公開版を確認してから再試行してください',
          worker_busy: '別の解析が実行中',
          analyze: '未解析分を処理',
          reanalyze: '再解析',
          retry: '再試行',
          running: '実行中',
          verified: '照合済み',
          published: '公開済み',
        } as Record<string, string>
      )[value] ?? '詳細不明')
    : '—';
export function stateOf(a: Archive) {
  if (!a.available) return '公開終了';
  if (a.live) return '配信中';
  if (a.request) return describe(a.request) + 'を受付済み';
  if (
    a.stage === 'failed' ||
    a.stage === 'blocked' ||
    a.stage === 'preparing' ||
    a.stage === 'finalizing'
  )
    return describe(a.stage);
  if (a.completedAt) return a.partial ? '一部完了' : '解析済み';
  return a.ready ? '解析待ち' : '配信の確定待ち';
}
