'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { RefreshCw, ChevronRight, ChevronLeft, Pause, Play } from 'lucide-react';
import { clockTime } from '../../highlights/presentation';
import {
  bytes,
  describe,
  instant,
  secs,
  stateOf,
  type Overview,
  type Detail,
  type Send,
} from './models';
import ArchiveReview from './ArchiveReview';
import css from './admin.module.css';

const endpoint = '/api/admin/highlights';
function errorText(status: number) {
  switch (status) {
    case 401:
      return 'ログインの有効期限が切れました。再度ログインしてください。';
    case 403:
      return 'このサイトの管理画面から操作してください。';
    case 400:
      return '入力内容を確認してください。時刻、記号、URL、連続した数字などは制限があります。';
    case 404:
      return '対象の配信が見つかりません。';
    case 409:
      return '処理中か、表示後にデータが変わりました。更新して確認してください。';
    default:
      return '管理サーバーに接続できません。しばらくしてから更新してください。';
  }
}

const issues: Record<string, string> = {
  capacity: '空き容量が不足しています。キャッシュと退避先を確認してください。',
  archives_unreadable: '解析の記録を読み取れません。',
  heartbeat_lost: '進行中の処理から応答が途絶えました。',
  scheduler_overdue: '基本解析の定期実行が遅れています。',
  repeated_failures: '基本解析の失敗または見送りが続いています。',
  advanced_overdue: '会話解析の定期実行が遅れています。',
  advanced_blocked: '再試行の上限に達した会話解析があります。',
  index_pending: '検索への反映が保留されています。',
  manual_review: '自動整理できない退避ファイルがあります。',
  archive_blocked: '基本解析に再試行の上限を迎えた配信があります。',
  backup_unavailable: '検査済みのバックアップを確認できません。',
  backup_overdue: '前回のバックアップから30時間以上経過しています。',
  analytics_unreadable: '利用状況の記録を読み取れません。',
  retention_overdue: '利用状況の自動整理が遅れています。',
  memory_pressure: '利用可能なメモリが少なくなっています。',
};
function Maintenance({ data }: { data: NonNullable<Overview['maintenance']> }) {
  return (
    <div className={css.maintenance}>
      <div>
        <strong>運用チェック</strong>　{instant(data.checkedAt)}
      </div>
      {data.stale ? (
        <p className={css.warn}>監視結果が届いていません。タイマーと最新のログを確認してください。</p>
      ) : data.issues.length ? (
        <ul>
          {data.issues.map((code) => (
            <li className={css.warn} key={code}>
              {issues[code] ?? '運用ログを確認してください。'}
            </li>
          ))}
        </ul>
      ) : (
        <p>前回のチェックでは警告はありませんでした。</p>
      )}
      <p className={css.note}>
        検査済みのバックアップ　{instant(data.backupAt)}　{bytes(data.backupBytes)}
        {data.analyticsBytes != null ? '　利用状況の記録　' + bytes(data.analyticsBytes) : null}
      </p>
    </div>
  );
}

function Schedule({ data, send }: { data: Overview; send: Send }) {
  const { last, paused, current, progress, counts } = data;
  const nextSlot = last?.finishedAt
    ? (Math.floor(last.finishedAt / 600000) + 1) * 600000
    : last?.nextTick;
  const late = !last || (!current && data.now - Number(nextSlot) > 600000);
  const recent = data.recent && current;
  const status = paused
    ? '一時停止中'
    : current
      ? recent
        ? '実行中'
        : '稼働を確認できません'
      : !last
        ? '自動実行の記録なし'
        : late
          ? '自動実行の記録が途絶えています'
          : last.stage === 'failed' || last.stage === 'interrupted'
            ? '前回失敗'
            : last.stage === 'waiting'
              ? '前回見送り'
              : '次回の確認待ち';
  const lastMeasured = data.runs.find((row) => row.finishedAt);
  return (
    <>
      <section className={css.status} aria-label="実行状況">
        <div className={css.line}>
          <h2 className={paused || late || last?.error || (current && !recent) ? css.warn : ''}>
            {status}
          </h2>
          <button className={css.soft} onClick={() => send(paused ? 'resume' : 'pause')}>
            {paused ? <Play /> : <Pause />}
            {paused ? '再開' : '一時停止'}
          </button>
        </div>
        <dl className={css.counts}>
          <div>
            <dt>解析待ち</dt>
            <dd>{counts.waiting}</dd>
          </div>
          <div>
            <dt>解析中</dt>
            <dd>{counts.running}</dd>
          </div>
          <div>
            <dt>解析済み</dt>
            <dd>{counts.done}</dd>
          </div>
          <div>
            <dt>失敗あり</dt>
            <dd className={counts.failed ? css.warn : ''}>{counts.failed}</dd>
          </div>
        </dl>
        <p className={css.note}>
          公開中の配信を集計。再解析待ち・会話解析の失敗は解析済みと重なる場合があります。
        </p>
        {current ? (
          <p className={css.running}>
            {recent ? '処理中' : '最後に記録した処理'}　{current.vodId}　{describe(current.stage)}
            {progress?.stage ? ' ・ ' + describe(progress.stage) : ''}
            {progress?.seconds != null
              ? '　保存音声 ' +
                clockTime(progress.seconds) +
                ' / ' +
                clockTime(progress.durationSeconds ?? 0) +
                '（' +
                bytes(progress.tsBytes) +
                '）'
              : ''}
            {progress?.selected != null
              ? '　完了 ' + progress.completed + ' / ' + progress.selected + ' 区間'
              : ''}
            <small>最終応答 {instant(data.heartbeat)}</small>
          </p>
        ) : null}
        <dl className={css.metrics}>
          <div>
            <dt>前回の自動確認</dt>
            <dd>
              {instant(last?.startedAt)} {last?.error ? describe(last.error) : ''}
            </dd>
          </div>
          <div>
            <dt>基本解析の最終正常終了</dt>
            <dd>{instant(data.lastSuccess)}</dd>
          </div>
          <div>
            <dt>次の予定枠</dt>
            <dd>{nextSlot && nextSlot > data.now ? instant(nextSlot) : '—'}</dd>
          </div>
          <div>
            <dt>配信一覧の同期</dt>
            <dd>{instant(data.lastSync)}</dd>
          </div>
          <div>
            <dt>会話解析の最終正常終了</dt>
            <dd>{instant(data.lastAdvancedSuccess)}</dd>
          </div>
          <div>
            <dt>キャッシュ</dt>
            <dd>{bytes(lastMeasured?.cacheBytes)}</dd>
          </div>
          <div>
            <dt>空き容量</dt>
            <dd>
              {bytes(
                data.maintenance && !data.maintenance.stale
                  ? data.maintenance.freeBytes
                  : lastMeasured?.freeBytes,
              )}
            </dd>
          </div>
          <div>
            <dt>検索インデックス</dt>
            <dd>{data.fts === 'ready' ? '有効' : data.fts === 'repair' ? '再構築待ち' : '通常検索'}</dd>
          </div>
        </dl>
        {data.maintenance ? <Maintenance data={data.maintenance} /> : null}
        {data.twitchRetryAt && data.twitchRetryAt > data.now ? (
          <p className={css.warn}>取得回数の制限により {instant(data.twitchRetryAt)} まで待機します。</p>
        ) : null}
        <p className={css.note}>
          時刻は日本時間。予定枠は10分間隔の設定に基づき、タイマーの実際の起動や終了時刻を保証しません。負荷が高いと処理を見送ります。—
          は記録なし。
        </p>
        <details>
          <summary>自動処理の設定とメンテナンス</summary>
          <p>
            一時停止は自動処理の次の確認点から有効です。管理操作は予約で、ワーカーが起動してから順に処理します。
          </p>
          <div className={css.actions}>
            <button onClick={() => send('missing')}>未解析をまとめて予約</button>
            <button disabled={data.pruneRequested} onClick={() => send('prune')}>
              {data.pruneRequested ? '整理の予約済み' : '期限・容量に沿ってキャッシュ整理'}
            </button>
            <button disabled={data.fts === 'repair'} onClick={() => send('repairFts')}>
              検索索引の再構築を予約
            </button>
          </div>
          <p>
            高度解析　{data.advanced ? '有効' : '無効'}　／　発言の検索　
            {data.speechSearch ? '有効' : '無効'}
          </p>
          <button
            className={css.soft}
            disabled={!data.advanced && !data.advancedAllowed}
            onClick={() => send(data.advanced ? 'disableAdvanced' : 'enableAdvanced')}
          >
            {data.advanced ? '高度解析を停止' : '高度解析を有効化'}
          </button>
          <p className={css.note}>
            {data.advancedAllowed
              ? '設定値あり。ローカルの音声モデルと高度解析タイマーが必要です。停止後も既存の補足は残ります。'
              : '有効化には管理サーバーとワーカーでローカル音声認識の設定が必要です。'}
          </p>
        </details>
        <details>
          <summary>直近の実行記録と負荷</summary>
          <ul className={css.runs}>
            {data.runs.map((row) => (
              <li key={row.id}>
                <strong>
                  {instant(row.startedAt)}　{describe(row.kind)} {row.vodId}　{describe(row.stage)}{' '}
                  {row.error ? describe(row.error) : ''}
                </strong>
                <span>
                  成功 {row.succeeded}　失敗 {row.failed}　所要{' '}
                  {row.finishedAt ? secs((row.finishedAt - row.startedAt) / 1000) : '—'}
                </span>
                <span>
                  累積CPU {row.cpuMicros != null ? secs(row.cpuMicros / 1e6) : '—'}　メモリピーク{' '}
                  {bytes(row.memoryPeak)}　キャッシュ {bytes(row.cacheBytes)}
                </span>
              </li>
            ))}
          </ul>
          {!data.runs.length ? <p>実行記録はありません。</p> : null}
        </details>
      </section>
    </>
  );
}
export default function ArchiveConsole() {
  const query = useSearchParams();
  const inputId = query.get('vodId') ?? '';
  const id = /^\d{1,20}$/.test(inputId) ? inputId : '';
  const [overview, setOverview] = useState<Overview>();
  const [detail, setDetail] = useState<Detail>();
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [connection, setConnection] = useState('');
  const [detailError, setDetailError] = useState('');
  const inflight = useRef(false);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function read() {
      if (pending || controller.signal.aborted) return;
      pending = true;
      try {
        const response = await fetch(endpoint + '?view=overview', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) {
          if (response.status === 401) {
            setOverview(undefined);
            setDetail(undefined);
          }
          setConnection(errorText(response.status));
          return;
        }
        setOverview((await response.json()) as Overview);
        setConnection('');
      } catch {
        if (!controller.signal.aborted) setConnection(errorText(0));
      } finally {
        pending = false;
      }
    }
    void read();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void read();
    }, 30000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [tick]);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    async function read() {
      try {
        const response = await fetch(endpoint + '?view=detail&vodId=' + id, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) {
          setDetail(undefined);
          setDetailError(errorText(response.status));
          return;
        }
        setDetail((await response.json()) as Detail);
        setDetailError('');
      } catch {
        if (!controller.signal.aborted) setDetailError(errorText(0));
      }
    }
    void read();
    return () => controller.abort();
  }, [id, tick]);

  function choose(selected: string) {
    if (inflight.current) return;
    setDetail(undefined);
    setMessage('');
    setError('');
    setDetailError('');
    window.history.pushState(null, '', '/admin/highlights' + (selected ? '?vodId=' + selected : ''));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  const send: Send = async (action, options = {}) => {
    if (inflight.current) return false;
    inflight.current = true;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...options }),
      });
      if (!response.ok) {
        setError(errorText(response.status));
        return false;
      }
      const result = (await response.json()) as { queued?: number };
      setMessage(
        action === 'review'
          ? '評価を記録しました。公開内容は変わりません。'
          : action === 'withdraw'
            ? '評価を取り消しました。'
            : action === 'edit'
              ? '編集を反映しました。'
              : action === 'undo'
                ? '編集を取り消しました。'
                : action === 'missing'
                  ? (result.queued ?? 0) + '件を予約しました。'
                  : '操作を受け付けました。',
      );
      refresh();
      return true;
    } catch {
      setError(errorText(0));
      return false;
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  };
  const matches =
    overview?.archives.filter((v) =>
      (v.vodId + ' ' + v.title)
        .normalize('NFKC')
        .toLowerCase()
        .includes(search.normalize('NFKC').toLowerCase().trim()),
    ) ?? [];
  const item = overview?.archives.find((a) => a.vodId === id);
  return (
    <div className={css.content}>
      <div className={css.line}>
        {id ? (
          <button className={css.back} onClick={() => choose('')}>
            <ChevronLeft />
            一覧へ
          </button>
        ) : (
          <h1>アーカイブ解析</h1>
        )}
        <button
          className={css.back}
          onClick={() => {
            refresh();
            setMessage('');
            setError('');
          }}
        >
          <RefreshCw />
          更新 {instant(overview?.now)}
        </button>
      </div>
      {connection || error || (detailError && id) ? (
        <p className={css.alert} role="alert">
          {connection || error || detailError}　<a href="/admin/highlights">管理トップへ</a>
        </p>
      ) : null}
      {message ? (
        <p className={css.success} role="status">
          {message}
        </p>
      ) : null}
      <fieldset disabled={busy || !!connection || (!!id && !!detailError)} className={css.work}>
        {!overview && !connection ? <p role="status">解析状況を読み込んでいます…</p> : null}
        {overview ? (
          id ? (
            detail?.archive.vodId === id ? (
              <ArchiveReview
                key={id}
                data={detail}
                item={item}
                overview={overview}
                send={send}
                review={query.get('review')}
              />
            ) : !detailError ? (
              <p>配信情報を読み込んでいます…</p>
            ) : null
          ) : (
            <>
              <Schedule data={overview} send={send} />
              <section>
                <div className={css.line}>
                  <h2>配信一覧　{matches.length}件</h2>
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    aria-label="配信を絞り込む"
                    placeholder="タイトル・配信IDで絞り込み"
                  />
                </div>
                <ul className={css.list}>
                  {matches.map((a) => (
                    <li key={a.vodId}>
                      <button onClick={() => choose(a.vodId)}>
                        <span className={css.lineInfo}>
                          <small>
                            {instant(a.createdAt)} ・ {clockTime(a.durationSeconds)}　{a.vodId}
                          </small>
                          <strong>{a.title}</strong>
                          <small>
                            {a.version || '—'}
                            {a.priority ? ' ・ 優先度 ' + (a.priority > 0 ? '高' : '低') : ''}{' '}
                            {a.advanced ? ' ・ 会話 ' + describe(a.advanced) : ''}
                          </small>
                        </span>
                        <span
                          className={
                            a.failure || a.advancedError || a.previewError || a.indexError
                              ? css.warn
                              : css.ok
                          }
                        >
                          {stateOf(a)}
                          {a.failure ? ' ・ ' + describe(a.failure) : ''}
                          {a.indexError ? ' ・ 索引に問題あり' : ''}
                        </span>
                        <ChevronRight />
                      </button>
                    </li>
                  ))}
                </ul>
                {!matches.length ? <p>一致する公開配信はありません。</p> : null}
                <p className={css.note}>
                  公開終了 {overview.counts.expired}件。以前の評価は配信IDを直接入力して確認できます。
                </p>
                {/^\d{1,20}$/.test(search) && !matches.some((a) => a.vodId === search) ? (
                  <button className={css.soft} onClick={() => choose(search)}>
                    配信ID {search} の記録を確認
                  </button>
                ) : null}
              </section>
            </>
          )
        ) : null}
      </fieldset>
    </div>
  );
}
