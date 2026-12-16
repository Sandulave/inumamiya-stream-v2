import Link from 'next/link';
import { useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  Download,
  Film,
  ListChecks,
  Play,
  Radio,
  Search,
} from 'lucide-react';
import type {
  ArchiveMetrics,
  AudienceReport,
  Position,
  SceneMetrics,
  Signal,
} from '@audience/audience-model';
import { highlightKinds } from '../../highlights/types';
import { area, duration, exportSheet, number, percent, signals, sorts, time } from './presentation';
import SceneImage from '../../archives/search/SceneImage';

const name = (a: ArchiveMetrics) => a.title || 'アーカイブ ' + a.vod;
const dated = (a: ArchiveMetrics) =>
  a.createdAt
    ? new Date(a.createdAt).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' })
    : '配信日不明';
function ScreenMessage({ r }: { r: AudienceReport }) {
  if (!r.catalog)
    return (
      <p className="analyticsNotice">
        アーカイブの索引を参照できません。配信名・解析スコアの照合は保留中です。
      </p>
    );
  return null;
}
function Positions({ items, live = false }: { items: Position[]; live?: boolean }) {
  if (!items.length) return <p className="anEmpty">位置と時間を確認できた再生はありません。</p>;
  const max = Math.max(1, ...items.map((p) => p.ms));
  return (
    <div className="anPositions">
      <h3>{live ? '配信開始からの経過時間別' : '再生位置の分布'}</h3>
      <p className="anMuted">
        記録がある{live ? '30' : '5'}分ごとに、再生開始の回数と推定視聴時間を表示します。
      </p>
      <ul tabIndex={0} aria-label={live ? '配信開始からの時間帯' : '再生位置別の利用状況'}>
        {items.map((p) => (
          <li key={p.slot}>
            <span>{live ? area(p.slot) : time(p.slot * 300) + '〜'}</span>
            <span>{number(p.starts)} 回</span>
            <progress max={max} value={p.ms} aria-label={live ? area(p.slot) : time(p.slot * 300)} />
            <strong>{duration(p.ms)}</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}
function Find({ value, set, label }: { value: string; set: (s: string) => void; label: string }) {
  return (
    <label className="anFind">
      <Search size={17} aria-hidden />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  );
}
function More({ total, max, add }: { total: number; max: number; add: () => void }) {
  return total > max ? (
    <button className="anMore" onClick={add}>
      さらに{Math.min(total - max, 15)}件を表示 <ChevronDown size={17} aria-hidden />
    </button>
  ) : null;
}
const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase();
export function ArchiveBoard({ r, prefix }: { r: AudienceReport; prefix: string }) {
  const t = r.current;
  const [word, setWord] = useState('');
  const [order, setOrder] = useState<'views' | 'starts' | 'ms' | 'repeat'>('views');
  const [past, setPast] = useState(false);
  const [limit, setLimit] = useState(15);
  const rows = r.archives
    .filter(
      (a) =>
        (!past || Number(a.oldStarts) > 0 || Number(a.oldViews) > 0) &&
        normalize(name(a) + ' ' + a.vod).includes(normalize(word)),
    )
    .sort((a, b) => b[order] - a[order] || b.starts - a.starts || a.vod.localeCompare(b.vod));
  const old = r.archives.filter((a) => Number(a.oldStarts) > 0);
  const oldCount = old.reduce((n, a) => n + Number(a.oldStarts), 0);
  return (
    <>
      <ScreenMessage r={r} />
      <div className="anPair">
        <section className="anPanel">
          <header>
            <h2>
              <Radio size={18} aria-hidden />
              ライブ
            </h2>
            <small>配信中のトップ</small>
          </header>
          <ul className="anPairs">
            <li>
              ページ閲覧 <b>{number(t.liveViews)} PV</b>
            </li>
            <li>
              プレイヤーの切り替え <b>{number(t.livePicks)} 回</b>
            </li>
            <li>
              再生開始を確認 <b>{number(t.liveStarts)} 回</b>
            </li>
            <li>
              推定視聴時間 <b>{duration(t.liveMs)}</b>
            </li>
            <li>
              アーカイブからライブへ{' '}
              <b>{number(r.transitions.find((v) => v.label === 'archive>live')?.views ?? 0)} 回</b>
            </li>
          </ul>
          <details>
            <summary>配信開始からの推移</summary>
            <Positions items={r.live} live />
          </details>
        </section>
        <section className="anPanel">
          <header>
            <h2>
              <Film size={18} aria-hidden />
              アーカイブ
            </h2>
            <small>トップでの再生を含む</small>
          </header>
          <ul className="anPairs">
            <li>
              ページ閲覧 <b>{number(t.archiveViews)} PV</b>
            </li>
            <li>
              再生操作 <b>{number(t.archivePicks)} 回</b>
            </li>
            <li>
              再生開始を確認 <b>{number(t.archiveStarts)} 回</b>
            </li>
            <li>
              推定視聴時間 <b>{duration(t.archiveMs)}</b>
            </li>
            <li>
              配信の7日後以降に再生{' '}
              <b>{r.catalog ? old.length + '本・' + number(oldCount) + '回' : '—'}</b>
            </li>
          </ul>
          <p className="anMuted">
            配信日の判明したものを日本時間で集計。再生操作にはサイト内での位置指定を含み、埋め込み内のボタン操作は含みません。
          </p>
        </section>
      </div>
      <section className="anPanel anRank">
        <header>
          <h2>
            アーカイブ別 <small>{rows.length} 本</small>
          </h2>
          <button
            className="anDownload"
            disabled={!rows.length}
            onClick={() =>
              exportSheet(prefix + '配信', [
                [
                  '配信ID',
                  '配信名',
                  '配信日',
                  'PV',
                  '訪問',
                  '再生操作',
                  '確認開始',
                  '推定視聴秒',
                  '再視聴ブラウザー',
                  '7日後以降のPV',
                  '7日後以降の開始',
                ],
                ...rows.map((a) => [
                  a.vod,
                  name(a),
                  dated(a),
                  a.views,
                  a.visits,
                  a.picks,
                  a.starts,
                  a.ms / 1000,
                  a.repeat,
                  a.oldViews,
                  a.oldStarts,
                ]),
              ])
            }
          >
            <Download size={16} aria-hidden />
            CSV
          </button>
        </header>
        <div className="anFilters">
          <Find value={word} set={setWord} label="配信名・配信ID" />
          <select
            aria-label="配信の並び替え"
            value={order}
            onChange={(e) => setOrder(e.target.value as typeof order)}
          >
            <option value="views">閲覧数順</option>
            <option value="starts">再生開始順</option>
            <option value="ms">視聴時間順</option>
            <option value="repeat">再視聴順</option>
          </select>
          <label className="anCheck">
            <input type="checkbox" checked={past} onChange={(e) => setPast(e.target.checked)} />{' '}
            配信の7日後以降に利用
          </label>
        </div>
        <p className="anMuted">
          再視聴は、記録のある期間内に別の訪問で同じ配信を再生した推定ブラウザー数です。
        </p>
        {!rows.length ? (
          <p className="anEmpty">
            {r.archives.length
              ? 'この条件に合う配信はありません。'
              : 'アーカイブの利用記録はありません。'}
          </p>
        ) : null}
        {rows.slice(0, limit).map((a, i) => (
          <details className="anRow" key={a.vod}>
            <summary>
              <span className="anRankNo">{i + 1}</span>
              <span className="anItemTitle">
                <small>
                  {dated(a)}　{a.available === false ? '公開終了' : ''}
                </small>
                <strong>{name(a)}</strong>
              </span>
              <span className="anNumbers">
                <span>
                  閲覧<b>{number(a.views)} PV</b>
                </span>
                <span>
                  再生開始<b>{number(a.starts)}回</b>
                </span>
                <span>
                  推定視聴<b>{duration(a.ms)}</b>
                </span>
                <span>
                  再視聴<b>{number(a.repeat)}</b>
                </span>
              </span>
              <ChevronDown size={17} aria-hidden />
            </summary>
            <div className="anDetail">
              <p>
                {number(a.visits)}訪問・再生操作 {number(a.picks)}回・視聴したブラウザー 約
                {number(a.viewers)}件
              </p>
              <p>
                配信の7日後以降　
                {a.oldViews === null
                  ? '集計対象外'
                  : a.oldViews + ' PV ・再生開始 ' + a.oldStarts + '回'}
              </p>
              <Positions items={a.positions} />
              {a.available !== false ? (
                <Link
                  prefetch={false}
                  href={'/archives/' + a.vod + '?view=highlights'}
                  target="_blank"
                  rel="noreferrer"
                >
                  配信を開く <ArrowUpRight size={16} aria-hidden />
                </Link>
              ) : null}
            </div>
          </details>
        ))}
        <More total={rows.length} max={limit} add={() => setLimit((n) => n + 15)} />
      </section>
    </>
  );
}
const title = (s: SceneMetrics) => s.title || time(s.at) + ' の見どころ';
const category = (s: SceneMetrics) =>
  highlightKinds[s.category as keyof typeof highlightKinds] ?? '未照合';
function Summary({ row: s, archive: a }: { row: SceneMetrics; archive?: ArchiveMetrics }) {
  const ctr = percent(s.converted, s.shown);
  return (
    <div className="anDetail">
      <div className="anInspector">
        <div>
          <p>
            <b>{nameOrId(a, s.vod)}</b>　{a ? dated(a) : null}　{a ? number(a.views) + ' PV' : null}{' '}
            {a?.available === false ? '・公開終了' : ''}
          </p>
          <p>
            {s.status === 'match'
              ? '現在の索引と一致　' +
                category(s) +
                (s.game ? ' ・ ' + s.game : '') +
                (s.subject ? ' ・ ' + s.subject : s.topic ? ' ・ 話題あり' : '')
              : s.status === 'changed'
                ? '表示時から内容や区間が変更されました。現在のスコアとの比較を保留しています。'
                : '現在の索引と照合できません。スコアや文面の比較を保留しています。'}
          </p>
          {s.status === 'match' && a?.available !== false ? (
            <div className="anReviewLinks">
              <Link
                prefetch={false}
                href={'/archives/' + s.vod + '?view=highlights&moment=' + s.at + '&t=' + s.play}
                target="_blank"
                rel="noreferrer"
              >
                <Play size={14} aria-hidden fill="currentColor" /> {time(s.play ?? s.at)}から場面を確認{' '}
                <ArrowUpRight size={16} aria-hidden />
              </Link>
              <Link
                prefetch={false}
                href={'/admin/highlights?vodId=' + s.vod + '&review=' + s.at + '.' + s.rev}
                target="_blank"
                rel="noreferrer"
              >
                <ListChecks size={17} aria-hidden /> 評価画面で開く
                <ArrowUpRight size={16} aria-hidden />
              </Link>
            </div>
          ) : null}
        </div>
        {s.status === 'match' && a?.available !== false && s.strata.some((e) => e.image) ? (
          <SceneImage id={s.vod} at={s.at} />
        ) : null}
      </div>
      <div className="anPair">
        <ul className="anPairs">
          <li>
            表示から再生{' '}
            <b>
              {number(s.converted)} / {number(s.shown)}（{ctr}）
            </b>
          </li>
          <li>
            推定ブラウザー数{' '}
            <b>
              表示 {s.exposed} ・再生 {s.viewers}
            </b>
          </li>
          <li>
            再生操作 / 再生開始{' '}
            <b>
              {number(s.picks)} / {number(s.starts)} 回
            </b>
          </li>
          <li>
            うち位置付きリンク経由 <b>{number(s.links)} 回</b>
          </li>
          <li>
            区間の推定視聴時間 <b>{duration(s.ms)}</b>
          </li>
          <li>
            保存操作 / 表示ページの保存率{' '}
            <b>
              {number(s.saves)} 回 ・{percent(s.savedViews, s.shown)}
            </b>
          </li>
          <li>
            共有操作 <b>{number(s.shares)} 回</b>
          </li>
        </ul>
        <ul className="anPairs">
          <li>
            区間完了{' '}
            <b>
              {s.completed} / {s.bounded}（{percent(s.completed, s.bounded)}）
            </b>
          </li>
          <li>
            終了から10秒以上{' '}
            <b>
              {number(s.ten)} 回 ・{percent(s.ten, s.bounded)}
            </b>
          </li>
          <li>
            終了から1分以上{' '}
            <b>
              {number(s.minute)} 回 ・{percent(s.minute, s.bounded)}
            </b>
          </li>
          <li>
            終了から5分以上{' '}
            <b>
              {number(s.five)} 回 ・{percent(s.five, s.bounded)}
            </b>
          </li>
          <li>
            終了後の合計 <b>{duration(s.tail)}</b>
          </li>
          <li>
            終了後の平均 / 開始 <b>{s.bounded ? duration(s.tail / s.bounded) : '—'}</b>
          </li>
          <li>
            再生直後の位置変更{' '}
            <b>
              {number(s.adjusted)} 回 ・{percent(s.adjusted, s.starts)}
            </b>
          </li>
        </ul>
      </div>
      <h3>表示された条件と再生率</h3>
      {s.strata.length ? (
        <ul className="anStrata">
          {s.strata.map((e) => (
            <li key={e.band + e.sort + e.image}>
              <span>
                {sorts[e.sort]} ・{e.band}位 ・{e.image ? '画像あり' : '画像なし'}
                {s.expected !== null && !e.compared ? '（比較外）' : ''}
              </span>
              <strong>
                {e.converted} / {e.shown}（{percent(e.converted, e.shown)}）
              </strong>
            </li>
          ))}
        </ul>
      ) : (
        <p>記録された表示はありません。</p>
      )}
      <p className="anMuted">
        {s.range
          ? '再生率の参考範囲 ' + percent(s.range[0], 1) + ' 〜 ' + percent(s.range[1], 1) + '。'
          : '再生率の範囲を出すには表示や利用者数が不足しています。'}
        {s.expected === null
          ? '近い表示条件での比較は保留中です。'
          : '比較対象の再生率は ' +
            percent(s.expected, 1) +
            '（ほかの場面の表示 ' +
            s.peers +
            ' 回から推定）。'}
        {s.lower !== null
          ? '同じ配信の中で、解析スコアは下位から ' + percent(s.lower, 1) + ' の位置です。'
          : ''}
      </p>
    </div>
  );
}
function nameOrId(a: ArchiveMetrics | undefined, vod: string) {
  return a ? name(a) : '配信 ' + vod;
}
function score(s: SceneMetrics, field: string) {
  if (field === 'minuteRate')
    return s.bounded >= 10 && s.boundedViewers >= 5 ? s.minute / s.bounded : -1;
  if (field === 'completion')
    return s.bounded >= 10 && s.boundedViewers >= 5 ? s.completed / s.bounded : -1;
  if (field === 'rate') return s.shown >= 30 && s.exposed >= 10 ? s.converted / s.shown : -1;
  if (field === 'saved') return s.shown >= 30 && s.exposed >= 10 ? s.savedViews / s.shown : -1;
  if (field === 'importance') return s.score ?? -1;
  if (field === 'shows') return s.shown;
  if (field === 'minute') return s.minute;
  if (field === 'tail') return s.tail;
  return s.starts;
}
function rollup(rows: SceneMetrics[], value: (s: SceneMetrics) => string | null) {
  const groups = new Map<string, { key: string; views: number; starts: number; minute: number }>();
  for (const s of rows) {
    const key = value(s);
    if (!key) continue;
    const item = groups.get(key) ?? { key, views: 0, starts: 0, minute: 0 };
    item.views += s.shown;
    item.starts += s.starts;
    item.minute += s.minute;
    groups.set(key, item);
  }
  return [...groups.values()].sort((a, b) => b.starts - a.starts || b.minute - a.minute);
}
function Methods() {
  return (
    <details className="anNotes">
      <summary>見どころの評価方法と、少数の記録の扱い</summary>
      <p>
        表示は、画面上に候補の半分以上が1秒以上見えた場合に、ページ・版ごとに1回数えます。再生率はその後に選んで映像が進んだページの割合です。再生開始と継続の合計には、位置付きリンクからの再生も含みます。一覧で時刻だけを押したときは、配信内の位置指定として集計します。
      </p>
      <p>
        完了は区間の90%以上で映像の進みを確認し、終わりまで到達した再生です。継続はそのまま同じ配信を視聴した時間で、再生位置を大きく変えたら区切ります。1分以上を通常の視聴につながった目安とします。どちらの割合も、終了位置が分かる再生開始が分母です。配信末尾では継続しにくい点に注意してください。
      </p>
      <p>
        表示30回・推定10ブラウザーから、再生率と保存率を確認します。同じ配信・並び順・順位帯・画像の有無に絞り、各場面を推定10ブラウザー以上が見た条件だけを使います。ほかの2場面以上と比べられる表示が30回以上かつ8割以上ある場合に再生率を比較します。全体と比較できる範囲の両方で、95%ウィルソン区間が同じ方向に外れた場合だけを候補にします。スコアの高低は、5場面以上ある配信内での上位・下位3分の1です。
      </p>
      <p>
        視聴後の判定は開始10回・推定5ブラウザーからです。保存・完了・1分継続・位置変更はそれぞれ3ブラウザー以上の行動が必要です。割合順では母数が足りない場面を末尾に置きます。視聴者の重複や掲載条件の偏りがあるため、候補は確認の手がかりです。タイトルや開始位置が原因とは限りません。
      </p>
    </details>
  );
}
export function SceneBoard({ r, prefix }: { r: AudienceReport; prefix: string }) {
  const [word, setWord] = useState('');
  const [signal, setSignal] = useState('');
  const [order, setOrder] = useState('minute');
  const [vod, setVod] = useState('');
  const [limit, setLimit] = useState(15);
  const byId = new Map(r.archives.map((a) => [a.vod, a]));
  const rows = r.scenes
    .filter(
      (s) =>
        (!vod || s.vod === vod) &&
        (!signal || s.signals.includes(signal as Signal)) &&
        normalize(
          [title(s), s.vod, byId.get(s.vod)?.title, category(s), s.game, s.subject].join(' '),
        ).includes(normalize(word)),
    )
    .sort((a, b) => score(b, order) - score(a, order) || b.starts - a.starts || b.shown - a.shown);
  const categories = rollup(rows, (s) => (s.category ? category(s) : null));
  const topics = rollup(rows, (s) => s.subject);
  const display = (items: typeof categories) =>
    items.length ? (
      <ul className="anPairs">
        {items.slice(0, 7).map((i) => (
          <li key={i.key}>
            <span>{i.key}</span>
            <b>
              {i.views} / {i.starts} / {i.minute}
            </b>
          </li>
        ))}
      </ul>
    ) : (
      <p className="anEmpty">照合できた記録はありません。</p>
    );
  return (
    <>
      <ScreenMessage r={r} />
      <Methods />
      <section className="anPanel anRank">
        <header>
          <h2>
            見どころと視聴の続き <small>{rows.length} 件</small>
          </h2>
          <button
            className="anDownload"
            disabled={!rows.length}
            onClick={() =>
              exportSheet(prefix + '見どころ', [
                [
                  '配信ID',
                  '場面秒',
                  '表示版',
                  '場面名',
                  '分類',
                  '話題',
                  '解析点',
                  '表示',
                  '表示後開始ページ',
                  '再生操作',
                  '確認開始',
                  'うちリンク',
                  '区間視聴秒',
                  '終了位置あり',
                  '完了',
                  '10秒以上',
                  '1分以上',
                  '5分以上',
                  '終了後の視聴秒',
                  '保存操作',
                  '保存のあった表示ページ',
                  '共有操作',
                  '位置変更',
                  '確認候補',
                ],
                ...rows.map((s) => [
                  s.vod,
                  s.at,
                  s.rev,
                  title(s),
                  category(s),
                  s.subject,
                  s.score,
                  s.shown,
                  s.converted,
                  s.picks,
                  s.starts,
                  s.links,
                  s.ms / 1000,
                  s.bounded,
                  s.completed,
                  s.ten,
                  s.minute,
                  s.five,
                  s.tail / 1000,
                  s.saves,
                  s.savedViews,
                  s.shares,
                  s.adjusted,
                  s.signals.map((k) => signals[k]).join('・'),
                ]),
              ])
            }
          >
            <Download size={16} aria-hidden />
            CSV
          </button>
        </header>
        <div className="anFilters">
          <Find value={word} set={setWord} label="話題・分類・ゲーム" />
          <select aria-label="配信を絞り込む" value={vod} onChange={(e) => setVod(e.target.value)}>
            <option value="">すべての配信</option>
            {r.archives.map((a) => (
              <option key={a.vod} value={a.vod}>
                {name(a)}
              </option>
            ))}
          </select>
          <select
            aria-label="確認候補を絞り込む"
            value={signal}
            onChange={(e) => setSignal(e.target.value)}
          >
            <option value="">すべての場面</option>
            {Object.entries(signals).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <select aria-label="場面の並び替え" value={order} onChange={(e) => setOrder(e.target.value)}>
            {Object.entries({
              minute: '1分継続の回数順',
              minuteRate: '1分継続の割合順',
              starts: '再生開始順',
              shows: '表示回数順',
              rate: '再生率順',
              completion: '区間完了率順',
              tail: '終了後の視聴時間順',
              saved: '保存率順',
              importance: '解析スコア順',
            }).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>
        <p className="anMuted">
          1分継続は見どころの終了後に同じ配信を1分以上視聴した回数です。行を開くと表示された順位や画像の有無も確認できます。
        </p>
        {!rows.length ? (
          <p className="anEmpty">
            {r.scenes.length
              ? 'この条件に合う場面はありません。確認候補は十分な記録が集まってから表示します。'
              : '見どころの表示や再生が記録されると、ここで比較できます。'}
          </p>
        ) : null}
        {rows.slice(0, limit).map((s, i) => (
          <details key={s.vod + '-' + s.at + '-' + s.rev} className="anRow">
            <summary>
              <span className="anRankNo">{i + 1}</span>
              <span className="anItemTitle">
                <small>
                  {time(s.at)} ・ {nameOrId(byId.get(s.vod), s.vod)}
                </small>
                <strong>{title(s)}</strong>
                {s.signals.length ? (
                  <em>{s.signals.map((k) => signals[k]).join(' ・ ')}</em>
                ) : s.status !== 'match' ? (
                  <small>{s.status === 'changed' ? '以前の版' : '現在の索引と未照合'}</small>
                ) : s.exposed < 10 || s.shown < 30 ? (
                  <small>表示の比較は保留中</small>
                ) : null}
              </span>
              <span className="anNumbers">
                <span>
                  解析点<b>{s.score === null ? '—' : s.score.toFixed(1)}</b>
                </span>
                <span>
                  表示 / 開始
                  <b>
                    {number(s.shown)} / {number(s.starts)}
                  </b>
                </span>
                <span>
                  再生率<b>{percent(s.converted, s.shown)}</b>
                </span>
                <span>
                  1分継続
                  <b>
                    {number(s.minute)}回 <small>{percent(s.minute, s.bounded)}</small>
                  </b>
                </span>
              </span>
              <ChevronDown size={17} aria-hidden />
            </summary>
            <Summary row={s} archive={byId.get(s.vod)} />
          </details>
        ))}
        <More total={rows.length} max={limit} add={() => setLimit((n) => n + 15)} />
      </section>
      <div className="anPair">
        <section className="anPanel">
          <header>
            <h2>分類別</h2>
            <small>表示 / 開始 / 1分継続</small>
          </header>
          {display(categories)}
        </section>
        <section className="anPanel">
          <header>
            <h2>話題別</h2>
            <small>表示 / 開始 / 1分継続</small>
          </header>
          {display(topics)}
          <p className="anMuted">
            内容から話題を判別でき、表示時の版と一致した場面をまとめています。手動で題名・要約を直した場面は含みません。
          </p>
        </section>
      </div>
    </>
  );
}
