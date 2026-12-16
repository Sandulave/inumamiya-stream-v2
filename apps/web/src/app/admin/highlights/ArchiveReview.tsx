'use client';

import { useState } from 'react';
import { Download, ExternalLink } from 'lucide-react';
import { clockTime } from '../../highlights/presentation';
import SceneReview, { AdditionalReview, Playback } from './SceneReview';
import {
  bytes,
  inputSummary,
  describe,
  instant,
  secs,
  stateOf,
  type Archive,
  type Comparison,
  type Detail,
  type Overview,
  type Send,
} from './models';
import css from './admin.module.css';

function download(value: Comparison, file: string) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = value.vodId + '-' + file + '.json';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Compare({ data }: { data: Detail }) {
  const variants: Array<{ value: Comparison; file: string; label: string }> = [];
  if (data.original)
    variants.push({ value: data.original, file: 'original', label: '編集前の自動解析' });
  if (data.basis && data.model)
    variants.push({ value: data.basis, file: 'basic', label: '基本解析のみ' });
  if (data.preview)
    variants.push({
      value: data.preview,
      file: 'preview',
      label: 'プレビュー ' + instant(data.archive.previewAt),
    });
  data.history.forEach(({ result, key, at }) =>
    variants.push({ value: result, file: key.slice(0, 12), label: '以前の基本解析 ' + instant(at) }),
  );
  if (data.published && data.edits.length)
    variants.push({ value: data.published, file: 'edited', label: '編集反映後' });
  const [chosen, choose] = useState('');
  if (!variants.length) return null;
  const first = variants[0];
  const second = variants.slice(1).find((item) => item.file === chosen) ?? variants[1];
  const valid = data.feedback.filter((r) => r.verdict === 'good' || r.verdict === 'missed');
  return (
    <details>
      <summary>解析版の比較と評価データの出力</summary>
      <p>
        表示は各版の先頭5件。評価済みの良い場面・検出漏れの区間に代表点が入った数を参考表示します。一対一の照合や順位別の集計にはダウンロードした
        JSON を使います。
      </p>
      {second ? (
        <label className={css.pick}>
          比較対象
          <select value={second.file} onChange={(e) => choose(e.target.value)}>
            {variants.slice(1).map((row) => (
              <option key={row.file} value={row.file}>
                {row.label}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className={css.note}>
          別の解析版はまだありません。プレビューを予約すると、完了後に比較できます。
        </p>
      )}
      <div className={css.compare}>
        {[first, second].map((item) => {
          if (!item) return null;
          const { analysis, momentCandidates: rows } = item.value;
          const found = valid.filter((r) =>
            rows.some((m) => m.timestampSeconds >= r.start && m.timestampSeconds < r.end),
          ).length;
          return (
            <section key={item.file}>
              <h3>{item.label}</h3>
              <small>
                版 {analysis.algorithmVersion}　設定 {analysis.settingsSha256?.slice(0, 10) ?? '—'}
              </small>
              <p className={css.note}>{inputSummary(analysis)}</p>
              {analysis.recognition ? (
                <p className={css.note}>
                  認識 {analysis.recognition.engine}　モデル{' '}
                  {analysis.recognition.modelSha256.slice(0, 10)}　 区間選択{' '}
                  {analysis.recognition.selectionVersion ?? '記録なし'}（
                  {analysis.recognition.selectedSeconds}秒）
                  {analysis.recognition.runtime ? (
                    <>
                      <br />
                      実行環境 {analysis.recognition.runtime.platform}　CLI{' '}
                      {analysis.recognition.runtime.cliSha256.slice(0, 10)}　
                      {analysis.recognition.runtime.threads}スレッド
                    </>
                  ) : null}
                  {analysis.recognition.events ? (
                    <>
                      <br />
                      音声分類 {analysis.recognition.events.version}　モデル{' '}
                      {analysis.recognition.events.modelSha256.slice(0, 10)}　
                      {analysis.recognition.events.status === 'ready'
                        ? '対象 ' +
                          analysis.recognition.events.selectedSeconds +
                          '秒、追加 ' +
                          analysis.recognition.events.added +
                          '件（' +
                          (analysis.recognition.events.cacheHit ? '再利用、' : '') +
                          analysis.recognition.events.seconds.toFixed(1) +
                          '秒）'
                        : analysis.recognition.events.status === 'over_budget'
                          ? '長さの上限を超えたため省略'
                          : '利用できませんでした。設定と依存パッケージを確認してください。'}
                    </>
                  ) : null}
                </p>
              ) : null}
              <p>
                候補 {rows.length}件　
                {valid.length ? '参考一致 ' + found + ' / ' + valid.length : '良い場面の評価なし'}
              </p>
              <ol>
                {rows.slice(0, 5).map((m, i) => (
                  <li key={i}>
                    {data.archive.available ? (
                      <Playback
                        id={data.archive.vodId}
                        at={m.playbackStartSeconds ?? m.timestampSeconds}
                      />
                    ) : (
                      clockTime(m.timestampSeconds)
                    )}
                    {m.title || '候補 ' + clockTime(m.timestampSeconds)}
                  </li>
                ))}
              </ol>
              <button className={css.soft} onClick={() => download(item.value, item.file)}>
                <Download />
                {item.label}を保存
              </button>
            </section>
          );
        })}
      </div>
      <a
        className={css.download}
        href={'/api/admin/highlights?view=labels&vodId=' + data.archive.vodId}
        download
      >
        <Download />
        評価データを保存
      </a>
      <p className={css.note}>評価理由を含む管理者向けのファイルです。公開領域に置かないでください。</p>
    </details>
  );
}

function Operations({
  item: a,
  overview: o,
  send,
  snapshot,
}: {
  item: Archive;
  overview: Overview;
  send: Send;
  snapshot: string | null;
}) {
  const busy = o.current?.vodId === a.vodId || !!a.request;
  const failed = a.stage === 'failed' || a.stage === 'blocked';
  const action = failed ? 'retry' : a.completedAt ? 'reanalyze' : 'analyze';
  const launch = () => {
    if (action === 'analyze') {
      void send(action);
      return;
    }
    if (
      window.confirm('この配信の解析を予約します。検証に成功すると公開結果が更新されます。続けますか？')
    )
      void send(action, { confirmPublish: true, snapshot });
  };
  return (
    <>
      <div className={css.line}>
        <strong>
          {stateOf(a)}　{a.version ?? ''}
        </strong>
        <label className={css.pick}>
          優先度
          <select
            aria-label="解析の優先度"
            value={a.priority}
            onChange={(e) => send('priority', { priority: Number(e.target.value) })}
          >
            <option value={1}>高</option>
            <option value={0}>通常</option>
            <option value={-1}>低</option>
          </select>
        </label>
      </div>
      {a.failure || failed ? (
        <p className={css.warn}>
          基本解析　{a.failure ? describe(a.failure) : '原因は実行ログをご確認ください'}
          {a.attempts ? '　失敗 ' + a.attempts + '回' : ''}
          {a.stage === 'failed' && a.retryAt ? '　再試行は ' + instant(a.retryAt) + ' 以降' : ''}
        </p>
      ) : null}
      {a.advanced ? (
        <p>
          会話解析　{describe(a.advanced)} {a.advancedError ? describe(a.advancedError) : ''}　
          {a.advanced === 'failed' && a.advancedRetryAt
            ? '再試行は ' + instant(a.advancedRetryAt) + ' 以降'
            : ''}
        </p>
      ) : null}
      {a.previewAt || a.previewError ? (
        <p>
          プレビュー　{instant(a.previewAt)} {describe(a.previewError ?? 'complete')}
        </p>
      ) : null}
      <div className={css.actions}>
        <button disabled={busy} onClick={() => send('preview')}>
          プレビューを予約
        </button>
        <button disabled={busy || Boolean(a.completedAt && a.indexError)} onClick={launch}>
          {failed ? '失敗した解析を再試行' : a.completedAt ? '再解析を予約' : '解析を予約'}
        </button>
        {o.advanced && a.version?.startsWith('2.1.') ? (
          <button
            disabled={busy || !!a.indexError || a.advanced === 'pending' || a.advanced === 'running'}
            onClick={() => send('retryAdvanced')}
          >
            会話解析を再試行
          </button>
        ) : null}
        {a.completedAt || (a.indexError && failed) ? (
          <button disabled={busy || a.verificationAt === 0} onClick={() => send('refreshIndex')}>
            配信の再索引を予約
          </button>
        ) : null}
      </div>
      <p className={css.note}>
        プレビューでは公開内容を変えません。処理が終わったら「更新」で結果を読み込みます。
        {o.paused ? '現在は一時停止中です。' : ''}
      </p>
      <details>
        <summary>解析時間・取得量</summary>
        <dl className={css.metrics}>
          <div>
            <dt>基本解析（全工程）</dt>
            <dd>{a.metrics.totalMs == null ? '—' : secs(a.metrics.totalMs / 1000)}</dd>
          </div>
          <div>
            <dt>音声等の準備と計算</dt>
            <dd>{a.metrics.prepareMs == null ? '—' : secs(a.metrics.prepareMs / 1000)}</dd>
          </div>
          <div>
            <dt>画像処理</dt>
            <dd>{a.metrics.thumbnailsMs == null ? '—' : secs(a.metrics.thumbnailsMs / 1000)}</dd>
          </div>
          <div>
            <dt>音声データ取得</dt>
            <dd>{bytes(a.metrics.audioBytes)}</dd>
          </div>
          <div>
            <dt>チャット保存量</dt>
            <dd>{bytes(a.metrics.chatFileBytes)}</dd>
          </div>
          <div>
            <dt>画像データ取得</dt>
            <dd>{bytes(a.metrics.thumbnailBytes)}</dd>
          </div>
          <div>
            <dt>会話解析</dt>
            <dd>{secs(a.advancedMetrics.seconds)}</dd>
          </div>
          <div>
            <dt>会話解析の対象</dt>
            <dd>{secs(a.advancedMetrics.selectedSeconds)}</dd>
          </div>
          <div>
            <dt>認識結果の再利用</dt>
            <dd>{a.advancedMetrics.cacheHits == null ? '—' : a.advancedMetrics.cacheHits + '区間'}</dd>
          </div>
        </dl>
        <p className={css.note}>
          直近の処理で計測した値です。保存したチャットの容量は通信量とは異なります。
        </p>
      </details>
    </>
  );
}

export default function ArchiveReview({
  data: detail,
  review,
  item,
  overview,
  send,
}: {
  data: Detail;
  item?: Archive;
  review: string | null;
  overview: Overview;
  send: Send;
}) {
  // The inventory refreshes independently while a form is open. Do not
  // continue offering playback or mutations after this id disappears.
  const available = Boolean(
    item?.available && !item.live && detail.archive.available && !detail.archive.live,
  );
  const data = available ? detail : { ...detail, archive: { ...detail.archive, available: 0 } };
  const scoped: Send = (action, options) => send(action, { ...options, vodId: data.archive.vodId });
  const unmatched = data.edits.filter((e) => !e.matched);
  const rows = data.published?.momentCandidates ?? [];
  // Never send the reviewer to a different edit that reused the timestamp.
  const target =
    review && /^\d{1,7}\.[a-f0-9]{16}$/.test(review)
      ? rows.find((m) => m.timestampSeconds + '.' + m.sceneVersion === review)
      : null;
  return (
    <>
      <section className={css.status}>
        <h1>{data.archive.title}</h1>
        <div className={css.line}>
          <span>
            {instant(data.archive.createdAt)} ・ {clockTime(data.archive.durationSeconds)}　
            {data.archive.vodId}
          </span>
          {available ? (
            <a
              href={'/archives/' + data.archive.vodId + '?view=highlights'}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink />
              視聴ページで確認
            </a>
          ) : (
            <strong role="status">{item?.live || detail.archive.live ? '配信中' : '公開終了'}</strong>
          )}
        </div>
        {available && review && !target ? (
          <p role="status" className={css.warn}>
            利用状況を開いた時点と同じ見どころを確認できません。最新の掲載内容を確認してください。
          </p>
        ) : null}
        {available && item ? (
          <Operations
            item={item}
            overview={overview}
            send={scoped}
            snapshot={data.archive.completedAt ? data.snapshot : null}
          />
        ) : null}
        {item?.indexError ? (
          <p className={css.warn}>
            最新の解析を検索に反映できていません。
            {item.verificationAt === 0
              ? '次の実行で公開結果を再確認します。'
              : item.verificationAt
                ? '公開結果の再確認は ' + instant(item.verificationAt) + ' 以降です。'
                : '再索引後に確認してください。'}
          </p>
        ) : null}
        {data.archive.previewAt && !data.preview ? (
          <p className={css.warn}>プレビューを読み込めませんでした。再作成してください。</p>
        ) : null}
        <Compare data={data} />
      </section>
      {!available ? (
        <p>この配信は現在、再生・解析・編集ができません。保存した評価や解析結果は残ります。</p>
      ) : data.key ? (
        <section>
          <h2>見どころの評価　{rows.length}件</h2>
          <p>
            再生時刻を押すとその場面が別タブで開きます。評価は管理用にのみ保存されます。「良い」を押した後でも、同じ解析版の開始・終了や分類を補足できます。
          </p>
          {unmatched.map((e) => (
            <p className={css.warn} key={e.at}>
              {clockTime(e.at)} の編集は一致する候補がないため保留中です。
              {available ? (
                <button
                  className={css.soft}
                  onClick={() => {
                    if (window.confirm('この時刻に対する編集を取り消しますか？'))
                      void scoped('undo', { key: data.key, at: e.at, confirmPublish: true });
                  }}
                >
                  編集を取り消す
                </button>
              ) : null}
            </p>
          ))}
          <AdditionalReview data={data} send={scoped} />
          <ol className={css.scenes}>
            {rows.map((m, i) => (
              <SceneReview
                scene={m}
                index={i}
                key={m.timestampSeconds}
                data={data}
                send={scoped}
                targeted={target === m}
              />
            ))}
          </ol>
        </section>
      ) : (
        <p>評価できる解析結果はまだありません。</p>
      )}
    </>
  );
}
