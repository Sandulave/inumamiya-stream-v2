'use client';
import { useState, type ReactNode } from 'react';
import Link, { useLinkStatus } from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  Activity,
  ArrowUpRight,
  ChartColumn,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Film,
  Info,
  ListVideo,
  Route,
  UsersRound,
} from 'lucide-react';
import { periods, jstDay } from '@audience/audience-contract';
import type { AudienceReport, Count, Totals, SceneMetrics } from '@audience/audience-model';
import {
  bucketLabel,
  date,
  devices,
  duration,
  exportSheet,
  featureNames,
  follow,
  number,
  pageNames,
  percent,
  series,
  sources,
  stamp,
  tick,
  totalTime,
  units,
  type Bucket,
  type Unit,
} from './presentation';
import RefreshButton from './RefreshButton';
import { ArchiveBoard, SceneBoard } from './Rankings';

const views = [
  ['home', '概況', ChartColumn],
  ['archives', '配信別', Film],
  ['scenes', '見どころ', ListVideo],
  ['paths', '利用経路', Route],
] as const;
type Pane = (typeof views)[number][0];

function Stats({ current: t, previous }: AudienceReport) {
  const values = [
    ['ページ閲覧数', (n: Totals) => n.views, 'PV'],
    ['訪問数', (n: Totals) => n.visits, '訪問'],
    ['推定訪問者数', (n: Totals) => n.visitors, 'ブラウザー'],
    ['推定総視聴時間', totalTime, ''],
  ] as const;
  return (
    <dl className="analyticsStats">
      {values.map(([title, get, unit]) => {
        const n = get(t),
          p = previous ? get(previous) : null;
        return (
          <div key={title}>
            <dt>{title}</dt>
            <dd>
              {unit ? number(n) : duration(n)}
              {unit ? <small>{unit}</small> : null}
            </dd>
            <dd className="anComparison">
              {p !== null ? (
                <>
                  <span>前期 {unit ? number(p) : duration(p)}</span>
                  {p > 0 ? (
                    <b data-up={n > p}>
                      {n > p ? '+' : ''}
                      {Math.round(((n - p) / p) * 100)}%
                    </b>
                  ) : null}
                </>
              ) : (
                '前期の記録なし'
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function Trend({ report, prefix }: { report: AudienceReport; prefix: string }) {
  const [unit, setUnit] = useState<Unit>(report.days === 1 ? 'hour' : 'day');
  const [metric, setMetric] = useState<'views' | 'visitors' | 'visits'>('views');
  const [point, setPoint] = useState(-1);
  const rows = series(report.trend[unit], unit, report.current, report.startedAt, report.generatedAt);
  const lastMeasured = rows.findLastIndex((r) => r.measured);
  const index = point < 0 ? Math.max(0, lastMeasured) : Math.min(point, rows.length - 1);
  const active = rows[index];
  const labels = {
    views: '閲覧数（PV）',
    visits: '訪問数（訪問）',
    visitors: '推定訪問者数（ブラウザー）',
  };
  const max = Math.max(1, ...rows.map((r) => r[metric]));
  const base = 10 ** Math.floor(Math.log10(max));
  const peak = Math.max(
    2,
    Math.ceil((([1, 2, 3, 4, 5, 6, 8, 10].find((f) => base * f >= max) ?? 10) * base) / 2) * 2,
  );
  const markCount = rows.length <= 7 ? rows.length : 5;
  const label = (row: Bucket) => bucketLabel(row.label, unit, report.current);
  const title = (row: Bucket) =>
    !row.measured
      ? label(row) + '　記録範囲外'
      : label(row) +
        '　' +
        number(row.views) +
        ' PV、' +
        number(row.visits) +
        '訪問、推定' +
        number(row.visitors) +
        'ブラウザー';
  return (
    <section className="anPanel anTrend">
      <header>
        <h2>利用の推移</h2>
        <button
          className="anDownload"
          type="button"
          onClick={() =>
            exportSheet(prefix + '推移', [
              [units[unit] + '（日本時間）', '閲覧数（PV）', '訪問', '推定ブラウザー数', '記録範囲'],
              ...rows.map((r) => [
                unit === 'hour' || unit === 'weekday' ? tick(r.label, unit) : r.label,
                r.measured ? r.views : null,
                r.measured ? r.visits : null,
                r.measured ? r.visitors : null,
                r.measured ? '期間内' : '記録範囲外',
              ]),
            ])
          }
        >
          <Download aria-hidden size={15} />
          CSV
        </button>
      </header>
      <div className="anChartTools">
        <select
          value={metric}
          onChange={(e) => setMetric(e.target.value as typeof metric)}
          aria-label="縦軸の指標"
        >
          {Object.entries(labels).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
        <div className="anGroup" role="group" aria-label="グラフの区切り">
          {Object.entries(units).map(([value, name]) => (
            <button
              key={value}
              type="button"
              aria-pressed={value === unit}
              onClick={() => {
                setUnit(value as Unit);
                setPoint(-1);
              }}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <div className="anPlot">
        <div className="anAxis" aria-hidden>
          <span>{number(peak)}</span>
          <span>{number(peak / 2)}</span>
          <span>0</span>
        </div>
        <div className="anScale">
          <div
            className="anPlotArea"
            role="slider"
            tabIndex={0}
            aria-label={units[unit] + 'の' + labels[metric]}
            aria-valuemin={1}
            aria-valuemax={rows.length}
            aria-valuenow={index + 1}
            aria-valuetext={title(active)}
            onKeyDown={(e) => {
              const pos: Record<string, number> = {
                ArrowRight: index + 1,
                ArrowLeft: index - 1,
                ArrowUp: index + 1,
                ArrowDown: index - 1,
                Home: 0,
                End: rows.length - 1,
              };
              if (!Object.hasOwn(pos, e.key)) return;
              e.preventDefault();
              setPoint(Math.max(0, Math.min(rows.length - 1, pos[e.key])));
            }}
            onPointerMove={(e) => {
              if (e.pointerType === 'touch' && !e.buttons) return;
              const rect = e.currentTarget.getBoundingClientRect();
              setPoint(
                Math.max(
                  0,
                  Math.min(
                    rows.length - 1,
                    Math.floor(((e.clientX - rect.left) * rows.length) / rect.width),
                  ),
                ),
              );
            }}
            onPointerDown={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              setPoint(
                Math.max(
                  0,
                  Math.min(
                    rows.length - 1,
                    Math.floor(((e.clientX - box.left) * rows.length) / box.width),
                  ),
                ),
              );
            }}
          >
            {rows.map((r, i) => (
              <div key={r.label} data-active={i === index} data-missing={!r.measured} aria-hidden>
                <span style={{ height: (r[metric] * 100) / peak + '%' }} />
              </div>
            ))}
            {!report.current[metric] ? <p className="anEmptyPlot">この期間の記録はありません</p> : null}
          </div>
          <div className="anTicks" aria-hidden>
            {Array.from({ length: markCount }, (_, j) => {
              const i = Math.round((j * (rows.length - 1)) / Math.max(1, markCount - 1));
              const row = rows[i];
              const last = markCount - 1;
              const secondary =
                markCount > 4 && unit !== 'weekday' && j < last && (j % 2 === 1 || j === last - 1);
              // Keep the first and last date inside the scale on 30/90-day views.
              const pos = (100 * (i + 0.5)) / rows.length;
              return (
                <span
                  key={row.label}
                  data-secondary={secondary}
                  style={{ left: `clamp(1.6em, ${pos}%, 100% - 1.6em)` }}
                >
                  {unit === 'weekday' ? tick(row.label, unit).slice(0, 1) : tick(row.label, unit)}
                </span>
              );
            })}
          </div>
        </div>
      </div>
      <div className="anNavigator">
        {rows.length > 1 ? (
          <button
            type="button"
            disabled={index === 0}
            aria-label="グラフの前の値"
            onClick={() => setPoint(index - 1)}
          >
            <ChevronLeft size={17} aria-hidden />
          </button>
        ) : null}
        <div className="anReadout">
          <strong>{label(active)}</strong>
          {active.measured ? (
            <>
              <span>{number(active.views)} PV</span>
              <span>{number(active.visits)} 訪問</span>
              <span>推定 {number(active.visitors)} ブラウザー</span>
            </>
          ) : (
            <span>記録範囲外</span>
          )}
        </div>
        {rows.length > 1 ? (
          <button
            type="button"
            disabled={index === rows.length - 1}
            aria-label="グラフの次の値"
            onClick={() => setPoint(index + 1)}
          >
            <ChevronRight size={17} aria-hidden />
          </button>
        ) : null}
      </div>
      {lastMeasured >= 0 && rows.some((r) => !r.measured) ? (
        <p className="anMuted anMissing">灰色は記録が始まる前や、まだ集計できない時間帯です。</p>
      ) : null}
      <p className="anMuted">
        {unit === 'week' ? '月曜始まり。' : null}
        {unit === 'hour' ? '同じ時間帯の合計。' : null}
        日本時間。選択期間内のみ集計。グラフはタップや矢印キーで確認できます。
      </p>
    </section>
  );
}

function Distribution({
  rows,
  title,
  unit = 'PV',
  children,
}: {
  rows: [string, number][];
  title: string;
  unit?: string;
  children?: ReactNode;
}) {
  const count = rows.reduce((n, [, v]) => n + v, 0);
  return (
    <section className="anPanel">
      <header>
        <h2>{title}</h2>
        <small>{unit}</small>
      </header>
      {!count ? (
        <p className="anEmpty">まだ記録がありません。</p>
      ) : (
        <ul className="anBars">
          {rows.map(([label, value]) => (
            <li key={label}>
              <div>
                <span>{label}</span>
                <strong>
                  {number(value)} <small>{percent(value, count)}</small>
                </strong>
              </div>
              <progress aria-label={label} value={value} max={count} />
            </li>
          ))}
        </ul>
      )}
      {children}
    </section>
  );
}
function PeriodName({ days }: { days: number }) {
  const { pending } = useLinkStatus();
  return <span aria-live="polite">{pending ? '集計中…' : days === 1 ? '今日' : days + '日間'}</span>;
}

function Carry({
  scenes,
  open,
  limited,
}: {
  scenes: SceneMetrics[];
  open: () => void;
  limited: boolean;
}) {
  const s = follow(scenes);
  return (
    <section className="anPanel anCarry">
      <header>
        <h2>見どころ後の継続視聴</h2>
        <Clock size={19} aria-hidden />
      </header>
      <p>
        区間が終わったあとも、同じ配信を
        <br />
        1分以上見続けた割合
      </p>
      <div className="anValue">
        <strong>{percent(s.minute, s.bounded)}</strong>
        <span>
          {number(s.minute)} / {number(s.bounded)} 回
        </span>
      </div>
      <ul>
        {(
          [
            ['10秒', s.ten],
            ['1分', s.minute],
            ['5分', s.five],
          ] as const
        ).map(([label, n]) => (
          <li key={label}>
            <span>{label}以上</span>
            <progress aria-label={label + '以上'} value={n} max={s.bounded || 1} />
            <strong>{percent(n, s.bounded)}</strong>
          </li>
        ))}
      </ul>
      <p className="anMuted">
        {limited ? '表示上限内の合計です。' : null}
        {!s.bounded
          ? '終了位置のある見どころで再生が確認されると表示します。'
          : '終了位置が分かる見どころの再生開始回数をもとに計算しています。' +
            (s.bounded < 10 ? 'まだ少数の記録です。' : '')}
      </p>
      <button type="button" onClick={open} className="anOpen">
        見どころ別に見る <ArrowUpRight size={16} aria-hidden />
      </button>
    </section>
  );
}
function Overview({ r, open, prefix }: { r: AudienceReport; open: () => void; prefix: string }) {
  const t = r.current;
  const watch = totalTime(t);
  const pages = t.liveViews + t.archiveViews;
  return (
    <>
      <div className="anSplit">
        <Trend key={r.days} report={r} prefix={prefix} />
        <Carry scenes={r.scenes} open={open} limited={r.limited} />
      </div>
      <div className="anPair">
        <section className="anPanel">
          <header>
            <h2>ライブとアーカイブ</h2>
            <small>推定視聴時間の内訳</small>
          </header>
          <div className="anSplitBar" aria-hidden>
            {watch ? (
              <>
                <i style={{ width: (100 * t.liveMs) / watch + '%' }} />
                <b />
              </>
            ) : null}
          </div>
          <div className="anCompare" role="table" aria-label="ライブとアーカイブの比較">
            <div role="row">
              <span role="columnheader">配信</span>
              <span role="columnheader">閲覧（PV）</span>
              <span role="columnheader">推定視聴時間</span>
            </div>
            {(
              [
                ['ライブ', t.liveViews, t.liveMs],
                ['アーカイブ', t.archiveViews, t.archiveMs],
              ] as const
            ).map(([label, pv, ms]) => (
              <div key={label} role="row">
                <strong role="rowheader">{label}</strong>
                <span role="cell">
                  {number(pv)} <small>{percent(pv, pages)}</small>
                </span>
                <span role="cell">
                  {duration(ms)} <small>{percent(ms, watch)}</small>
                </span>
              </div>
            ))}
          </div>
          <p className="anMuted">
            閲覧割合はライブ中のトップとアーカイブ視聴ページの合計が分母です。時間にはトップでのアーカイブ再生も含みます。
          </p>
        </section>
        <section className="anPanel">
          <header>
            <h2>再訪の目安</h2>
            <UsersRound size={19} aria-hidden />
          </header>
          <div className="anValue">
            <strong>{percent(t.repeat, t.visitors)}</strong>
            <span>
              再訪 {number(t.repeat)} / {number(t.visitors)}
            </span>
          </div>
          {r.days < 90 && r.startedAt && jstDay(r.startedAt) < t.start ? (
            <ul className="anPairs">
              <li>
                期間内に初めて確認{' '}
                <b>
                  {number(t.visitors - t.priorVisitors)}　
                  {percent(t.visitors - t.priorVisitors, t.visitors)}
                </b>
              </li>
              <li>
                期間より前にも利用{' '}
                <b>
                  {number(t.priorVisitors)}　{percent(t.priorVisitors, t.visitors)}
                </b>
              </li>
            </ul>
          ) : (
            <p className="anMuted">期間より前の記録がないため、新規と継続を区別できません。</p>
          )}
          <p className="anMuted">
            保存期間内に2回以上訪問し、今期も利用したブラウザーの割合です。Cookieの更新や端末の違いで別に数えます。
          </p>
        </section>
      </div>
      <section className="anPanel">
        <header>
          <h2>直近の利用状況</h2>
          <small>今日を含む</small>
        </header>
        <ul className="anWindows">
          {r.windows.map(({ days, totals: s }) => (
            <li key={days}>
              <strong>{days === 1 ? '今日' : '直近' + days + '日'}</strong>
              <span>{number(s.views)} PV</span>
              <span>{number(s.visits)} 訪問</span>
              <span>推定 {number(s.visitors)} ブラウザー</span>
              <span>推定視聴 {duration(totalTime(s))}</span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
function Paths({ r, prefix }: { r: AudienceReport; prefix: string }) {
  const pairs = (rows: Count[], names: Record<string, string>): [string, number][] =>
    rows.map((b) => [names[b.label] ?? b.label, b.views]);
  return (
    <>
      <div className="anPair">
        <Distribution rows={pairs(r.pages, pageNames)} title="よく見られたページ" />
        <Distribution
          rows={r.transitions.map((b) => [
            b.label
              .split('>')
              .map((k) => pageNames[k])
              .join(' → '),
            b.views,
          ])}
          title="サイト内の移動"
          unit="回"
        >
          <p className="anMuted">
            同じタブで30分以内に続けて開いたページの組み合わせです。プレイヤーの切り替えは機能の利用に含まれます。
          </p>
        </Distribution>
        <Distribution rows={pairs(r.devices, devices)} title="利用端末">
          <p className="anMuted">ブラウザーの申告をもとにした推定です。</p>
        </Distribution>
        <Distribution rows={pairs(r.sources, sources)} title="流入元">
          <p className="anMuted">
            リンク元の分類です。アプリからの移動など、判別できないものは直接・不明に含まれます。
          </p>
        </Distribution>
      </div>
      <section className="anPanel">
        <header>
          <h2>機能の利用</h2>
          <button
            className="anDownload"
            disabled={!r.features.length}
            onClick={() =>
              exportSheet(prefix + '機能', [
                ['機能', '操作数', '利用した訪問', '総訪問数'],
                ...r.features.map((f) => [featureNames[f.name], f.uses, f.visits, r.current.visits]),
              ])
            }
          >
            <Download size={15} aria-hidden />
            CSV
          </button>
        </header>
        <p className="anMuted">
          期間中の訪問のうち、その機能を一度でも使った訪問の割合です。共有はボタンの操作のみ記録し、送信の成否は分かりません。
        </p>
        {!r.features.length ? (
          <p className="anEmpty">利用した機能の記録はありません。</p>
        ) : (
          <ol className="anFeatures">
            {r.features.map((f) => (
              <li key={f.name}>
                <strong>{featureNames[f.name] ?? f.name}</strong>
                <span>{number(f.uses)} 回</span>
                <span>{number(f.visits)} 訪問</span>
                <progress
                  aria-label={featureNames[f.name]}
                  max={r.current.visits || 1}
                  value={f.visits}
                />
                <b>{percent(f.visits, r.current.visits)}</b>
              </li>
            ))}
          </ol>
        )}
      </section>
    </>
  );
}

export default function Dashboard({
  report: r,
  enabled,
  preview,
}: {
  report: AudienceReport;
  enabled: boolean;
  preview: boolean;
}) {
  const search = useSearchParams();
  const pane = views.find(([k]) => k === search.get('pane'))?.[0] ?? 'home';
  const url = (days: number, section: Pane) =>
    '/admin/analytics?days=' + days + (section === 'home' ? '' : '&pane=' + section);
  const open = (section: Pane) => {
    window.history.replaceState(null, '', url(r.days, section));
    const el = document.getElementById('anNav');
    if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start' });
  };
  const prefix = (preview ? 'テスト用_' : '') + r.current.start + '_' + r.current.end + '_';
  return (
    <div className="analyticsContent">
      <div className="anMast">
        <div>
          <h1>
            アクセス<wbr />
            解析
          </h1>
          <p>サイト内の利用状況・日本時間</p>
        </div>
        <div className="analyticsPeriod">
          <nav aria-label="集計期間">
            {periods.map((d) => (
              <Link
                key={d}
                href={url(d, pane)}
                prefetch={false}
                scroll={false}
                aria-current={r.days === d ? 'page' : undefined}
              >
                <PeriodName days={d} />
              </Link>
            ))}
          </nav>
          <RefreshButton />
        </div>
      </div>
      {preview ? (
        <p className="anLocal">
          <Info size={16} aria-hidden />{' '}
          ローカル確認用　試験データを含みます。実際の利用実績には加算されません。
        </p>
      ) : null}
      <nav className="anNav" id="anNav" aria-label="アクセス解析の内訳">
        {views.map(([k, label, Icon]) => (
          <button
            type="button"
            key={k}
            aria-current={pane === k ? 'page' : undefined}
            onClick={() => open(k)}
          >
            <Icon size={18} aria-hidden />
            {label}
          </button>
        ))}
      </nav>
      <div className="anDate">
        <strong>
          {date(r.current.start)} – {date(r.current.end)}
        </strong>
        <span>更新 {stamp(r.generatedAt)}</span>
      </div>
      {!enabled ? (
        <p role="status" className="analyticsNotice">
          計測は停止中です。これまでの集計は確認できます。
        </p>
      ) : !r.current.visitors ? (
        <p role="status" className="analyticsNotice">
          この期間にはまだ訪問の記録がありません。計測に同意した方の利用が集計されます。
        </p>
      ) : null}
      {r.disputed > 0 ? (
        <p role="status" className="analyticsNotice">
          再生の記録がそろっていない {number(r.disputed)} ページ分を見どころの再生集計から外しています。
          {r.held ? '該当するページが閲覧数の2%を超えたため、確認候補の抽出を保留しています。' : ''}
        </p>
      ) : null}
      {r.limited ? (
        <p role="alert" className="analyticsNotice">
          一覧の表示上限に達しました。確認候補の抽出を保留しています。期間を絞ってください。
        </p>
      ) : null}
      {pane === 'home' ? (
        <>
          <Stats {...r} />
          {r.previous ? (
            <p className="anMuted anPrior">
              前期は {date(r.previous.start)} – {date(r.previous.end)}{' '}
              の記録です。今期の最終日は更新時刻までの途中集計です。
            </p>
          ) : (
            <p className="anMuted anPrior">
              {r.days === 90
                ? '90日間は前期との比較がありません。'
                : '同じ長さの前期が、初日から記録にそろうと比較を表示します。'}
              {r.startedAt && jstDay(r.startedAt) >= r.current.start
                ? '　初回の記録は' + stamp(r.startedAt) + 'です。'
                : ''}
            </p>
          )}
          <Overview r={r} open={() => open('scenes')} prefix={prefix} />
        </>
      ) : pane === 'archives' ? (
        <ArchiveBoard r={r} prefix={prefix} />
      ) : pane === 'scenes' ? (
        <SceneBoard r={r} prefix={prefix} />
      ) : (
        <Paths r={r} prefix={prefix} />
      )}
      <details className="anNotes">
        <summary>集計方法と計測範囲</summary>
        <p>
          計測に協力したブラウザーの記録です。Twitch全体の視聴者数は含みません。管理者、追跡拒否、判別できたボットを除外します。
        </p>
        <p>
          同じタブで30分以内に続く利用を1訪問とし、ページを開いた日本時間にまとめます。最大60日有効のCookieでブラウザー数を推定します。Cookieの削除や別端末の利用で、同じ人が複数回数えられることがあります。
        </p>
        <p>
          再生操作はサイトのボタンで配信や位置を指定した回数です。プレイヤー内のボタンや「視聴に戻る」は数えません。共有はボタンを押した回数で、相手に届いたかは分かりません。
        </p>
        <p>
          再生開始は映像の進行を確認した回数です。ライブは再生通知と映像の統計、アーカイブは再生位置の変化から判断します。一時停止や非表示の間、読み込み待ちを除くようにしています。短時間の再生や通信障害、埋め込みの制限で記録されないことがあります。
        </p>
        <p>
          表示・操作・時間は全て同意した訪問の範囲です。記録をもとにスコアや掲載順を自動変更することはありません。
        </p>
      </details>
      {r.legacy.views > 0 ? (
        <details className="anNotes">
          <summary>以前の集計を確認</summary>
          <p>
            同じ期間の旧方式　{number(r.legacy.views)} PV、{number(r.legacy.visits)}訪問、うちアーカイブ{' '}
            {number(r.legacy.archiveViews)} PV。集計方法が変わったため分けて表示しています。
          </p>
        </details>
      ) : null}
      <footer className="anFoot">
        <Activity size={16} aria-hidden /> {r.startedAt ? '計測開始 ' + stamp(r.startedAt) : '計測待ち'}
        　保存期間 90日 <span>自動整理 {r.purgedAt ? stamp(r.purgedAt) : '記録なし'}</span>
      </footer>
    </div>
  );
}
