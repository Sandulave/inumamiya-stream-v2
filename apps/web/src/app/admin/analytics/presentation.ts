import type { Count, SceneMetrics, Signal, Totals } from '@audience/audience-model';
import { DAY } from '@audience/audience-contract';

export const number = (n: number) => n.toLocaleString('ja-JP');
export const percent = (p: number, n: number) =>
  n ? ((100 * p) / n).toFixed(1).replace(/\.0$/, '') + '%' : '—';
export function duration(ms: number) {
  if (ms > 0 && ms < 1000) return '1秒未満';
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60
    ? Math.floor(minutes / 60) + '時間' + (minutes % 60 ? (minutes % 60) + '分' : '')
    : minutes
      ? minutes + '分' + (seconds % 60 ? (seconds % 60) + '秒' : '')
      : seconds + '秒';
}
export const time = (n: number) =>
  [Math.floor(n / 3600), Math.floor(n / 60) % 60, Math.floor(n) % 60]
    .map((v) => String(v).padStart(2, '0'))
    .join(':');
export const area = (n: number) =>
  n < 0
    ? '時刻不明'
    : n === 96
      ? '48時間以降'
      : Math.floor(n / 2) + '時間' + (n % 2 ? '30' : '00') + '分〜';
export const date = (s: string) => s.replaceAll('-', '/');
export const stamp = (ms: number) =>
  new Date(ms).toLocaleString('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
export const totalTime = (s: Totals) => s.liveMs + s.archiveMs;

export const featureNames: Record<string, string> = {
  save: '見どころを保存',
  share: '共有を操作',
  chapter: 'チャプターから再生',
  graphAudio: '音のグラフから再生',
  graphChat: 'チャットのグラフから再生',
  search: '検索',
  speechSearch: '発言を検索',
  highlights: '見どころを開く',
  chat: 'チャットを表示',
  chatSeek: 'チャットから再生',
  chatHide: 'チャットを隠す',
  chatShown: 'チャット欄の表示',
  currentChat: '現在のチャットを開く',
  graphZoom: 'グラフを拡大',
  theater: 'シアター切替',
  expand: '画面を広げる・戻す',
  library: '一覧を開く',
  filter: '絞り込み',
  order: '並び替え',
  live: 'ライブへ戻る',
  clip: 'クリップを選択',
  external: 'Twitchで開く',
  resume: '続きから再生',
  previous: '前の見どころ',
  next: '次の見どころ',
  details: '解析情報を開く',
  savedList: '保存済みで絞り込み',
  archiveList: 'アーカイブ一覧',
  resetPlayer: 'プレイヤーの再読み込み',
};
export const pageNames: Record<string, string> = {
  home: 'トップ（配信外）',
  live: 'トップ（ライブ中）',
  unknown: 'トップ（状況不明）',
  archive: 'アーカイブ視聴',
  search: '横断検索',
};
export const devices: Record<string, string> = {
  mobile: 'スマートフォン',
  tablet: 'タブレット',
  desktop: 'PC ほか',
};
export const sources: Record<string, string> = {
  direct: '直接・不明',
  internal: 'サイト内',
  search: '検索サイト',
  twitch: 'Twitch',
  x: 'X',
  discord: 'Discord',
  youtube: 'YouTube',
  social: 'その他のSNS',
  other: 'その他',
};
export const sorts: Record<string, string> = {
  story: '話題優先',
  recommended: 'おすすめ',
  timestamp: '時間順',
  audio: '音の強さ',
  chat: 'チャット順',
  clips: 'クリップ順',
  deck: '先頭の案内',
  related: '配信情報',
};
export const signals: Record<Signal, string> = {
  carry: '本編を1分以上視聴',
  under: '低スコア・再生率高め',
  over: '高スコア・再生率低め',
  copy: 'タイトル・画像を確認',
  adjust: '開始位置を確認',
  complete: '区間完了が多い',
  save: '保存が多い',
};
export const units = { day: '日別', week: '週別', month: '月別', weekday: '曜日', hour: '時間帯' };
export type Unit = keyof typeof units;
export const names = ['日', '月', '火', '水', '木', '金', '土'];
export type Bucket = Count & { measured: boolean };
export function series(
  rows: Count[],
  unit: Unit,
  s: Totals,
  startedAt: number | null,
  generatedAt: number,
): Bucket[] {
  // Work in a shifted UTC calendar so a browser outside Japan produces
  // the same buckets. A missing hour tomorrow is not a zero today.
  const hour = 3600000;
  const first = startedAt == null ? Infinity : startedAt + 9 * hour;
  const last = generatedAt + 9 * hour;
  const measured = new Set<string>();
  const map = new Map(rows.map((r) => [r.label, r]));
  const labels = new Set<string>();
  const start = Date.parse(s.start);
  for (let t = start; t <= Date.parse(s.end); t += DAY) {
    const dt = new Date(t);
    if (unit === 'hour') {
      for (let h = 0; h < 24; h++) {
        const from = t + h * hour;
        if (first < from + hour && from <= last) measured.add(String(h));
      }
      continue;
    }
    if (unit === 'week') dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
    const label =
      unit === 'weekday' ? String(dt.getUTCDay()) : dt.toISOString().slice(0, unit === 'month' ? 7 : 10);
    labels.add(label);
    if (first < t + DAY && t <= last) measured.add(label);
  }
  const columns =
    unit === 'hour'
      ? Array.from({ length: 24 }, (_, i) => String(i))
      : unit === 'weekday'
        ? ['1', '2', '3', '4', '5', '6', '0']
        : [...labels];
  return columns.map((label) => ({
    ...(map.get(label) ?? { label, views: 0, visitors: 0, visits: 0 }),
    measured: map.has(label) || measured.has(label),
  }));
}
export const tick = (s: string, unit: Unit) =>
  unit === 'hour'
    ? s + '時'
    : unit === 'weekday'
      ? names[Number(s)] + '曜'
      : unit === 'month'
        ? Number(s.slice(-2)) + '月'
        : Number(s.slice(5, 7)) + '/' + Number(s.slice(-2));

// A weekly column may start before the selected interval. Display the
// dates that actually contributed, even across a month or year boundary.
export function bucketLabel(s: string, unit: Unit, period: Totals) {
  if (unit !== 'week') return tick(s, unit);
  const sunday = new Date(Date.parse(s) + 6 * DAY).toISOString().slice(0, 10);
  const from = s < period.start ? period.start : s;
  const to = sunday > period.end ? period.end : sunday;
  return tick(from, 'day') + (from === to ? '' : '〜' + tick(to, 'day'));
}

export function follow(scenes: SceneMetrics[]) {
  const sum = (key: 'starts' | 'bounded' | 'completed' | 'ten' | 'minute' | 'five' | 'tail') =>
    scenes.reduce((n, s) => n + s[key], 0);
  return {
    starts: sum('starts'),
    bounded: sum('bounded'),
    completed: sum('completed'),
    ten: sum('ten'),
    minute: sum('minute'),
    five: sum('five'),
    tail: sum('tail'),
  };
}

type Cell = string | number | null;
export function exportSheet(title: string, rows: Cell[][]) {
  const escape = (value: Cell) => {
    const raw = String(value ?? '').replace(/[\r\n\t\p{Cc}\p{Cf}]+/gu, ' ');
    const prefix = typeof value === 'string' && /^[\s　]*[=+@-]/.test(raw.normalize('NFKC')) ? "'" : '';
    return '"' + prefix + raw.replaceAll('"', '""') + '"';
  };
  const csv = rows.map((row) => row.map(escape).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = title + '.csv';
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
