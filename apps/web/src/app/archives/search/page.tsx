import Link from 'next/link';
import UsageSettings from '../../components/UsageSettings';
import Image from 'next/image';
import SceneImage from './SceneImage';
import type { Metadata } from 'next';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Search,
  Play,
  SlidersHorizontal,
  Film,
  AudioLines,
  ChevronDown,
} from 'lucide-react';
import { highlightKinds, type HighlightKind } from '../../highlights/types';
import { clockTime } from '../../highlights/presentation';
import styles from './search.module.css';

export const metadata: Metadata = {
  title: '配信をまたいで探す | いぬまみや',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};
type Hit = {
  vodId: string;
  archiveTitle: string;
  date: string;
  availability: 'available' | 'unknown' | 'expired';
  source: 'moment' | 'speech' | 'chapter' | 'archive';
  timestampSeconds: number;
  thumbnailAvailable?: boolean;
  durationSeconds: number;
  hasTopic?: boolean;
  playbackStartSeconds: number;
  endSeconds: number | null;
  title: string;
  excerpt: string;
  game: string;
  categories: HighlightKind[];
  wording: 'signals' | 'editor' | 'transcript' | null;
};
type Results = {
  items: Hit[];
  total: number;
  page: number;
  limit: number;
  games: string[];
  speechSearch: boolean;
  lastSync: number | null;
};
const API = process.env.ARCHIVE_API_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

async function requestResults(params: URLSearchParams) {
  try {
    const response = await fetch(API + '/highlights/search?' + params.toString(), {
      cache: 'no-store',
      signal: AbortSignal.timeout(6500),
    });
    if (!response.ok) return response.status === 400 ? 'invalid' : 'error';
    const data = (await response.json()) as Results;
    if (!Array.isArray(data.items) || !Array.isArray(data.games)) return 'error';
    return data;
  } catch {
    return 'error';
  }
}

// Index normalization also accepts kana variants and full-width input.
// Keep an offset map so the original spelling and punctuation stay intact.
function matched(value: string, q: string) {
  if (!q || !value || q.length > 100) return value;
  const fold = (s: string) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[ァ-ヶ]/gu, (c) => String.fromCharCode(c.charCodeAt(0) - 96))
      .replace(/[〜~]/gu, 'ー')
      .replace(/[\p{Z}\p{P}\p{Cc}\p{Cf}]/gu, '');
  const terms = q.split(/\s+/).slice(0, 6).map(fold).filter(Boolean);
  let flat = '',
    index = 0;
  const starts: number[] = [],
    ends: number[] = [];
  for (const ch of value) {
    const key = fold(ch);
    for (let i = 0; i < key.length; i++) {
      starts.push(index);
      ends.push(index + ch.length);
    }
    flat += key;
    index += ch.length;
  }
  const matched = new Set<number>();
  for (const term of terms) {
    let at = flat.indexOf(term);
    while (at >= 0) {
      for (let j = starts[at]; j < ends[at + term.length - 1]; j++) matched.add(j);
      at = flat.indexOf(term, at + term.length);
    }
  }
  if (!matched.size) return value;
  const result = [];
  for (let start = 0; start < value.length;) {
    const mark = matched.has(start);
    let end = start + 1;
    while (end < value.length && matched.has(end) === mark) end++;
    result.push(mark ? <mark key={start}>{value.slice(start, end)}</mark> : value.slice(start, end));
    start = end;
  }
  return result;
}

// Fold repeated ASR matches only inside a displayed, playable interval.
// Every matching start time remains a separate link. Unpaired results
// (including those split across pages) stay independently reachable.
function groupMatches(rows: Hit[]) {
  const groups = new Map<Hit, Hit[]>();
  const nested = new Set<Hit>();
  for (const voice of rows) {
    if (voice.source !== 'speech' || voice.availability !== 'available' || !voice.excerpt) continue;
    const match = rows
      .filter(
        (hit) =>
          hit.vodId === voice.vodId &&
          hit.source === 'moment' &&
          hit.availability === 'available' &&
          hit.endSeconds != null &&
          voice.timestampSeconds >= hit.playbackStartSeconds &&
          voice.timestampSeconds < hit.endSeconds &&
          voice.endSeconds != null &&
          voice.endSeconds <= hit.endSeconds,
      )
      .sort(
        (a, b) =>
          Math.abs(a.timestampSeconds - voice.timestampSeconds) -
          Math.abs(b.timestampSeconds - voice.timestampSeconds),
      )[0];
    if (!match) continue;
    nested.add(voice);
    if (!groups.has(match)) groups.set(match, []);
    groups.get(match)!.push(voice);
  }
  return rows
    .filter((hit) => !nested.has(hit))
    .map((hit) => ({
      hit,
      speech: (groups.get(hit) ?? []).sort((a, b) => a.timestampSeconds - b.timestampSeconds),
    }));
}

function HitRow({
  hit,
  q,
  speechOnly,
  speech,
}: {
  hit: Hit;
  q: string;
  speechOnly: boolean;
  speech: Hit[];
}) {
  const ready = hit.availability === 'available' && /^\d{1,20}$/.test(hit.vodId);
  const query = new URLSearchParams({ view: 'highlights', t: String(hit.playbackStartSeconds) });
  if (hit.source === 'moment') query.set('moment', String(Math.floor(hit.timestampSeconds)));
  const voice = hit.source === 'speech';
  const isVod = hit.source === 'archive';
  const preview =
    ready && hit.thumbnailAvailable && hit.source === 'moment' && Number.isFinite(hit.timestampSeconds);
  const label =
    voice || isVod
      ? hit.archiveTitle
      : hit.title ||
        (hit.source === 'chapter' ? hit.game : '') ||
        '見どころ ' + clockTime(hit.timestampSeconds);
  const meta = hit.game === 'Just Chatting' ? '雑談' : hit.game;
  const category = hit.categories[0] && highlightKinds[hit.categories[0]];
  const excerpt =
    !voice &&
    hit.excerpt &&
    (hit.wording === 'editor' ||
      hit.hasTopic ||
      !/推定|認識|読み上げ|\d+人|音声分類|秒間|秒後|スコア|声の特徴/.test(hit.excerpt));
  const time = clockTime(isVod ? hit.durationSeconds : hit.timestampSeconds);
  const body = (
    <>
      {preview ? <SceneImage id={hit.vodId} at={Math.floor(hit.timestampSeconds)} /> : null}
      <span className={styles.line}>
        <span className={styles.time}>
          {ready ? <Play fill="currentColor" size={13} aria-hidden /> : null}
          {isVod ? '長さ ' : ''}
          {time}
        </span>
        <time dateTime={hit.date}>{hit.date.replaceAll('-', '.')}</time>
        {meta ? <span>{matched(meta, q)}</span> : null}
        <span className={styles.tag}>
          {voice
            ? '音声の一致'
            : isVod
              ? 'アーカイブ'
              : hit.source === 'chapter'
                ? 'チャプター'
                : category || '見どころ'}
        </span>
      </span>
      <strong>{matched(label, q)}</strong>
      {excerpt ? <span className={styles.snip}>{matched(hit.excerpt, q)}</span> : null}
      {!isVod && !voice ? (
        <span className={styles.caption}>
          <Film size={14} aria-hidden />
          {matched(hit.archiveTitle, q)}
        </span>
      ) : null}
      {ready ? (
        <ChevronRight className={styles.go} size={20} aria-hidden />
      ) : (
        <span className={styles.off}>
          {hit.availability === 'expired' ? '公開終了' : '公開状況を確認中'}
        </span>
      )}
    </>
  );
  return (
    <li>
      {ready ? (
        <Link
          className={styles.hit}
          prefetch={false}
          href={'/archives/' + hit.vodId + (isVod ? '' : '?' + query.toString())}
        >
          {body}
        </Link>
      ) : (
        <div className={styles.hit}>{body}</div>
      )}
      {ready && speech.length ? (
        <details className={styles.voice} suppressHydrationWarning>
          <summary>
            <AudioLines size={16} aria-hidden />
            この区間の自動認識（{speech.length}件）
            <ChevronDown size={14} aria-hidden />
          </summary>
          {speech.map((row, i) => (
            <Link
              key={i}
              prefetch={false}
              href={'/archives/' + row.vodId + '?view=highlights&t=' + row.playbackStartSeconds}
            >
              <span>
                <Play size={13} fill="currentColor" aria-hidden />
                {clockTime(row.timestampSeconds)}
              </span>
              <span>{matched(row.excerpt, q)}</span>
            </Link>
          ))}
        </details>
      ) : null}
      {voice && ready && hit.excerpt ? (
        <details className={styles.voice} open={speechOnly} suppressHydrationWarning>
          <summary>
            <AudioLines size={16} aria-hidden />
            発言の自動認識
            <ChevronDown size={14} aria-hidden />
          </summary>
          <p>{matched(hit.excerpt, q)}</p>
        </details>
      ) : null}
    </li>
  );
}

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };
export default async function ArchiveSearch({ searchParams }: Props) {
  const input = await searchParams;
  const params = new URLSearchParams();
  for (const name of ['q', 'game', 'type', 'from', 'to', 'sort', 'min', 'source', 'expired', 'page']) {
    const v = input[name];
    if (v && typeof v === 'string') params.set(name, v);
  }
  const q = params.get('q') ?? '';
  const advanced = ['game', 'from', 'to', 'source', 'expired', 'min'].filter((k) =>
    params.has(k),
  ).length;
  const results = await requestResults(params);
  const data = typeof results === 'string' ? null : results;
  const page = data?.page ?? 1;
  const pages = data ? Math.ceil(data.total / data.limit) : 0;
  const rows = groupMatches(data?.items ?? []);
  const included = rows.reduce((count, row) => count + row.speech.length, 0);
  const grouped = pages === 1 && included > 0;
  const source = params.get('source') ?? '';
  const filtered =
    [...params.keys()].some((k) => k !== 'page' && k !== 'sort') || params.get('sort') === 'importance';
  function scope(value: string) {
    const next = new URLSearchParams(params);
    next.delete('page');
    if (value) next.set('source', value);
    else next.delete('source');
    if (value === 'archive') {
      next.delete('type');
      next.delete('min');
    }
    return '/archives/search' + (next.size ? '?' + next.toString() : '');
  }
  function url(index: number) {
    const next = new URLSearchParams(params);
    next.set('page', String(index));
    return '/archives/search?' + next.toString();
  }
  return (
    <main className={styles.page}>
      <header className={styles.mast}>
        <Link href="/" aria-label="いぬまみやの視聴ページへ戻る" className={styles.back}>
          <ArrowLeft size={18} aria-hidden />
          <Image src="/icon.png" width={45} height={45} alt="" unoptimized />
          いぬまみや
        </Link>
        <h1>配信をまたいで探す</h1>
        <UsageSettings />
      </header>
      <section className={styles.content}>
        <div className={styles.controls}>
          <form
            action="/archives/search"
            method="get"
            role="search"
            key={params.toString()}
            className={styles.form}
          >
            <label className={styles.searchLabel} htmlFor="archive-phrase">
              キーワード
            </label>
            <div className={styles.box}>
              <input
                id="archive-phrase"
                name="q"
                type="search"
                defaultValue={q}
                placeholder="タイトル、ゲーム、話題など"
                aria-label="検索キーワード"
                maxLength={100}
              />
              <button type="submit">
                <Search size={18} aria-hidden />
                検索
              </button>
            </div>
            <span className={styles.hint}>空白で区切ると、すべての言葉を含む場面を探せます。</span>
            <div className={styles.row}>
              <label>
                見どころの種類
                <select name="type" defaultValue={params.get('type') ?? ''}>
                  <option value="">すべて</option>
                  {Object.entries(highlightKinds).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                並び順
                <select name="sort" defaultValue={params.get('sort') ?? 'relevance'}>
                  <option value="relevance">関連度順</option>
                  <option value="recent">新着順</option>
                  <option value="importance">重要度順</option>
                </select>
              </label>
            </div>
            <details open={results === 'invalid'} suppressHydrationWarning>
              <summary>
                <SlidersHorizontal size={16} aria-hidden />
                配信日・ゲーム・詳細条件{advanced ? '（' + advanced + '件指定中）' : ''}
              </summary>
              <div className={styles.options}>
                <label>
                  開始日
                  <input name="from" type="date" defaultValue={params.get('from') ?? ''} />
                </label>
                <label>
                  終了日
                  <input name="to" type="date" defaultValue={params.get('to') ?? ''} />
                </label>
                <label>
                  ゲーム・カテゴリ
                  <input
                    name="game"
                    maxLength={120}
                    list="archive-games"
                    defaultValue={params.get('game') ?? ''}
                    placeholder="ゲーム名の一部"
                  />
                </label>
                <datalist id="archive-games">
                  {data?.games.map((g) => (
                    <option key={g} value={g} />
                  ))}
                </datalist>
                <label>
                  検索対象
                  <select name="source" defaultValue={params.get('source') ?? ''}>
                    <option value="">すべて</option>
                    <option value="archive">配信タイトル</option>
                    <option value="moment">見どころ</option>
                    <option value="topic">話題ありの見どころ</option>
                    <option value="chapter">チャプター</option>
                    {data?.speechSearch || params.get('source') === 'speech' ? (
                      <option value="speech">発言（キーワード必須）</option>
                    ) : null}
                  </select>
                </label>
                <label>
                  重要度
                  <select name="min" defaultValue={params.get('min') ?? ''}>
                    <option value="">指定なし</option>
                    <option value="50">50以上</option>
                    <option value="70">70以上</option>
                    <option value="85">85以上</option>
                  </select>
                </label>
                <label className={styles.check}>
                  <input
                    name="expired"
                    type="checkbox"
                    value="true"
                    defaultChecked={params.get('expired') === 'true'}
                  />
                  公開終了・未確認も含める
                </label>
              </div>
              <button className={styles.apply}>条件を反映</button>
            </details>
          </form>
          <p className={styles.note}>
            {data?.speechSearch
              ? '発言の検索は一部の区間のみです。要約や認識結果には、コメントの読み上げや聞き間違いが混じることがあります。'
              : '発言の本文は検索できません。要約は聞き違いを含む場合があります。'}
          </p>
        </div>
        <div className={styles.list}>
          <nav className={styles.scope} aria-label="検索対象を切り替える">
            {(
              [
                ['', 'すべて'],
                ['topic', '話題あり'],
                ['archive', '配信一覧'],
              ] as const
            ).map(([key, value]) => (
              <Link
                key={key}
                prefetch={false}
                href={scope(key)}
                aria-current={key === source ? 'page' : undefined}
              >
                {value}
              </Link>
            ))}
          </nav>
          <div className={styles.summary}>
            <h2>
              {q
                ? '「' + q + '」の検索結果'
                : source === 'archive'
                  ? '配信一覧'
                  : source === 'chapter'
                    ? 'チャプター'
                    : source === 'topic'
                      ? '話題がわかる見どころ'
                      : source === 'speech'
                        ? '発言を探す'
                        : '見どころ'}
              {data ? (
                <span>
                  　{(grouped ? rows.length : data.total).toLocaleString('ja-JP')}件
                  {grouped
                    ? '・関連する発言' + included + '件'
                    : data.items.some((hit) => hit.source === 'speech') && source !== 'speech'
                      ? '（自動認識を含む）'
                      : ''}
                </span>
              ) : null}
            </h2>
            {filtered ? <Link href="/archives/search">条件をクリア</Link> : null}
          </div>
          {!data ? (
            <p role="alert" className={styles.empty}>
              {results === 'invalid'
                ? '日付や条件をご確認ください。キーワードは6語までです。'
                : '検索を読み込めませんでした。時間をおいてお試しください。'}
            </p>
          ) : data.items.length ? (
            <ol className={styles.results}>
              {rows.map(({ hit, speech }, i) => (
                <HitRow
                  key={hit.vodId + '-' + i}
                  hit={hit}
                  q={q}
                  speech={speech}
                  speechOnly={source === 'speech'}
                />
              ))}
            </ol>
          ) : (
            <p className={styles.empty}>
              {!data.lastSync
                ? '配信を登録する準備中です。'
                : params.get('source') === 'speech' && !q
                  ? '発言を探すにはキーワードを入力してください。'
                  : '条件に合う場面はありません。キーワードを短くするか、条件を減らしてみてください。'}
            </p>
          )}
          {pages > 1 || page > 1 ? (
            <nav className={styles.pages} aria-label="検索結果のページ">
              {page > 1 ? (
                <Link prefetch={false} href={url(page - 1)}>
                  <ChevronLeft size={18} />
                  前へ
                </Link>
              ) : null}
              <span>
                {page} / {Math.max(page, pages)}
              </span>
              {page < pages ? (
                <Link prefetch={false} href={url(page + 1)}>
                  次へ
                  <ChevronRight size={18} />
                </Link>
              ) : null}
            </nav>
          ) : null}
        </div>
      </section>
    </main>
  );
}
