'use client';

import { useEffect, useRef, type FormEvent } from 'react';
import { Play, Undo2 } from 'lucide-react';
import { highlightKinds } from '../../highlights/types';
import { clockTime } from '../../highlights/presentation';
import {
  inputSummary,
  ratings,
  type Comparison,
  type Detail,
  type Changes,
  type Send,
  type Scene,
  type Review,
} from './models';
import css from './admin.module.css';

function values(form: HTMLFormElement) {
  const entries = new FormData(form);
  const data: Record<string, string | number> = {};
  for (const [k, value] of entries) {
    if (typeof value !== 'string' || !value.trim()) continue;
    data[k] = ['start', 'end', 'importance', 'playbackStartSeconds', 'endSeconds'].includes(k)
      ? Number(value)
      : value.trim();
  }
  return data;
}

function Category({ value }: { value?: string }) {
  return (
    <label>
      分類
      <select name="category" defaultValue={value ?? ''}>
        <option value="">指定なし</option>
        {Object.entries(highlightKinds).map(([k, v]) => (
          <option key={k} value={k}>
            {v}
          </option>
        ))}
      </select>
    </label>
  );
}
function Extras() {
  return (
    <>
      <label>
        重要度
        <select name="importance">
          <option value="">未指定</option>
          {[1, 2, 3, 4, 5].map((n) => (
            <option key={n} value={n}>
              {n === 5 ? '5（最重要）' : n}
            </option>
          ))}
        </select>
      </label>
      <Category />
      <label className={css.full}>
        評価理由（任意）
        <input name="reason" maxLength={120} placeholder="例　ゲームの効果音だけだった" />
      </label>
    </>
  );
}
function Bounds({ duration, required = false }: { duration: number; required?: boolean }) {
  return (
    <>
      <label>
        開始（秒）
        <input name="start" type="number" step="any" min={0} max={duration} required={required} />
      </label>
      <label>
        終了（秒）
        <input name="end" type="number" step="any" min={0} max={duration} required={required} />
      </label>
    </>
  );
}
export function Playback({ id, at }: { id: string; at: number }) {
  return (
    <a
      href={'/archives/' + id + '?view=highlights&t=' + Math.max(0, Math.floor(at))}
      rel="noopener noreferrer"
      target="_blank"
    >
      <Play size={14} fill="currentColor" />
      {clockTime(at)}
    </a>
  );
}
export function Assessment({
  reviews,
  send,
  showTime = false,
}: {
  reviews: Review[];
  send: Send;
  showTime?: boolean;
}) {
  if (!reviews.length) return null;
  return (
    <ul className={css.assessments}>
      {reviews.map((r) => (
        <li key={r.id}>
          <span>
            {ratings[r.verdict]}
            {r.importance ? ' ・ 重要度' + r.importance : ''}{' '}
            {r.category ? highlightKinds[r.category] : ''}
            {showTime || r.startConfirmed || r.endConfirmed
              ? '　' + clockTime(r.start) + '〜' + clockTime(r.end)
              : ''}{' '}
            {r.reason}
          </span>
          <button onClick={() => send('withdraw', { feedbackId: r.id })} type="button">
            <Undo2 />
            取消
          </button>
        </li>
      ))}
    </ul>
  );
}
export function AdditionalReview({ data, send }: { data: Detail; send: Send }) {
  const { durationSeconds } = data.archive;
  const rows = data.feedback.filter(
    (r) =>
      r.verdict === 'reviewed' ||
      r.verdict === 'missed' ||
      !data.original?.momentCandidates.some((m) => m.timestampSeconds === r.at),
  );
  const submit = async (e: FormEvent<HTMLFormElement>, range: boolean) => {
    e.preventDefault();
    const form = e.currentTarget;
    const ok = await send('review', {
      key: data.key,
      verdict: range ? 'reviewed' : 'missed',
      ...values(form),
      ...(range ? { confirmRange: true } : {}),
    });
    if (ok) form.reset();
  };
  return (
    <>
      <details>
        <summary>検出漏れを記録</summary>
        <p>見逃した場面を区間で指定します。公開候補は追加されません。</p>
        <form className={css.fields} onSubmit={(e) => submit(e, false)}>
          <Bounds duration={durationSeconds} required />
          <Extras />
          <button className={css.primary}>検出漏れを保存</button>
        </form>
      </details>
      <details>
        <summary>全体を確認した範囲を記録</summary>
        <p>
          一部分だけ評価した場合は、その範囲で見落とした場面も先に登録してください。配信の全秒を確認したときだけ、全編の適合率や再現率を集計できます。
        </p>
        <form className={css.fields} onSubmit={(e) => submit(e, true)}>
          <Bounds duration={durationSeconds} required />
          <label className={css.check}>
            <input type="checkbox" required />
            この範囲を通して確認し、すべての良い場面と検出漏れを記録しました
          </label>
          <button className={css.primary}>確認範囲を記録</button>
        </form>
      </details>
      <Assessment reviews={rows} send={send} showTime />
    </>
  );
}

function Editor({
  scene,
  data,
  edit,
  send,
}: {
  scene: Scene;
  data: Detail;
  edit?: Changes;
  send: Send;
}) {
  const at = scene.timestampSeconds;
  const raw = data.original?.momentCandidates.find((m) => m.timestampSeconds === at);
  const neighbors = data.published?.momentCandidates ?? [];
  const earliest = Math.max(
    0,
    ...neighbors
      .filter((m) => m.timestampSeconds < at)
      .map((m) => (m.endSeconds != null ? Math.ceil(m.endSeconds) : Math.floor(m.timestampSeconds) + 1)),
  );
  const latest = Math.min(
    data.archive.durationSeconds,
    ...neighbors
      .filter((m) => m.timestampSeconds > at)
      .map((m) => Math.floor(m.playbackStartSeconds ?? Math.max(0, m.timestampSeconds - 5))),
  );
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const changes = values(form);
    if (!Object.keys(changes).length) {
      window.alert(
        '変更する項目を入力してください。既存の編集を取り消す場合は「自動判定に戻す」を使ってください。',
      );
      return;
    }
    if (!window.confirm(clockTime(at) + ' の編集を視聴ページと検索に反映しますか？')) return;
    await send('edit', { key: data.key, at, changes, confirmPublish: true });
  };
  return (
    <details>
      <summary>公開内容の編集{edit ? '（編集あり）' : ''}</summary>
      <p className={css.warn}>
        ここで反映した項目は視聴者にも表示されます。空欄・指定なしは自動判定を使用します。
      </p>
      <p className={css.note}>
        自動判定　{raw?.title ?? '見出しなし'}　{raw?.description}{' '}
        {raw?.category ? highlightKinds[raw.category] : ''}
      </p>
      <p className={css.note}>
        前後の見どころと重ならない範囲で指定してください。再生開始は{earliest}秒以降、終了は{latest}
        秒までです。
      </p>
      <form className={css.fields} onSubmit={submit} key={JSON.stringify(edit ?? {})}>
        <label className={css.full}>
          タイトル
          <input name="title" maxLength={80} defaultValue={edit?.title} placeholder={raw?.title ?? ''} />
        </label>
        <label className={css.full}>
          説明
          <input
            name="description"
            maxLength={200}
            defaultValue={edit?.description}
            placeholder={raw?.description ?? ''}
          />
        </label>
        <Category value={edit?.category} />
        <label>
          再生開始（秒）
          <input
            name="playbackStartSeconds"
            type="number"
            step="any"
            min={earliest}
            max={at}
            defaultValue={edit?.playbackStartSeconds}
            placeholder={String(raw?.playbackStartSeconds ?? '')}
          />
        </label>
        <label>
          終了（秒）
          <input
            name="endSeconds"
            type="number"
            step="any"
            min={at}
            max={latest}
            defaultValue={edit?.endSeconds}
            placeholder={String(raw?.endSeconds ?? '')}
          />
        </label>
        <div className={css.actions}>
          <button type="submit" className={css.primary}>
            公開に反映
          </button>
          {edit ? (
            <button
              type="button"
              onClick={() => {
                if (window.confirm('この場面の編集を取り消しますか？'))
                  void send('undo', { key: data.key, at, confirmPublish: true });
              }}
            >
              自動判定に戻す
            </button>
          ) : null}
        </div>
      </form>
    </details>
  );
}

const evidenceText: Record<string, string> = {
  audioRise: '音の強まり',
  speechLike: '発話に似た音',
  laughterLike: '音声分類で笑い声に似た音',
  shoutLike: '音声分類で叫び声に似た音',
  pitchChange: '音の高さの変化',
  manyParticipants: '複数人のコメント',
  chatActivity: 'コメントの増加',
  sharedReaction: '複数人の反応',
  delayedResponse: '音に続くコメント',
  coincident: '同時刻の反応',
  topicInBoth: '発言とコメントに共通する話題',
  topicRepeated: '発言に繰り返し現れた話題',
};
const sources: Record<string, string> = {
  audio: '音声',
  chat: 'チャット',
  chapter: 'チャプター',
  transcript: '認識した発言',
  chatTopic: '同じ話題のコメント',
};
function Evidence({ scene: m, analysis }: { scene: Scene; analysis?: Comparison['analysis'] }) {
  if (!m.evidence || !analysis) return null;
  const { audio, chat } = analysis.inputs ?? {};
  const basis = {
    multiple: '複数の根拠',
    single: '単独の強い反応',
    tentative: '参考候補',
  }[m.evidence];
  const signals = m.reasons?.map((r) => evidenceText[r]).filter(Boolean) ?? [];
  const times = m.evidenceTimes?.filter(({ source }) => {
    if (source === 'audio' || source === 'transcript') return audio !== false;
    if (source === 'chat' || source === 'chatTopic') return chat !== false;
    return true;
  });
  return (
    <details>
      <summary>選ばれた根拠と時刻</summary>
      <p>
        {basis}　{analysis.algorithmVersion}
      </p>
      <p>{inputSummary(analysis)}</p>
      {m.origin === 'acoustic' ? (
        <p className={css.note}>
          ゲーム音や読み上げも含む自動判定です。音声分類の時刻を代表点とし、原因は特定していません。
        </p>
      ) : null}
      {m.wording === 'transcript' ? (
        <p className={css.note}>
          音声にはコメントの読み上げも含まれます。同じ言葉があっても、誰が話したかは特定できません。
        </p>
      ) : null}
      {signals.length ? <p>{signals.join(' ・ ')}</p> : null}
      {m.startSeconds != null && m.causeSeconds != null && !m.origin ? (
        <p className={css.facts}>
          <span>区間開始 {clockTime(m.startSeconds)}</span>
          <span>原因の推定 {clockTime(m.causeSeconds)}</span>
        </p>
      ) : null}
      {times?.length ? (
        <p className={css.facts}>
          {times.map((e, i) => (
            <span key={i}>
              {sources[e.source] ?? '参考'} {clockTime(e.seconds)}
            </span>
          ))}
        </p>
      ) : null}
      {chat !== false && m.chatPeakTimestampSeconds != null && m.participantCount != null ? (
        <p className={css.facts}>
          <span>ピーク付近10秒間の参加者 {m.participantCount}人</span>
          <span>うち反応あり {m.reactorCount ?? 0}人</span>
        </p>
      ) : null}
      <p className={css.facts}>
        {m.origin === 'conversation' ? (
          <span>会話から追加・ピーク採点なし</span>
        ) : (
          <>
            {audio !== false ? <span>音声 {Math.round(m.audioScore)}</span> : null}
            {chat !== false && m.origin !== 'acoustic' ? (
              <span>チャット {Math.round(m.chatScore)}</span>
            ) : null}
            {chat !== false && m.origin !== 'acoustic' && m.reactionScore != null ? (
              <span>反応 {Math.round(m.reactionScore)}</span>
            ) : null}
          </>
        )}
        <span>話題 {m.contentScore != null ? Math.round(m.contentScore) : '未評価'}</span>
        {m.rankScore != null ? <span>推薦 {Math.round(m.rankScore)}</span> : null}
      </p>
      <p className={css.note}>
        数値は順位の計算に使う0〜100の指標です。音やコメントの時刻だけでは、盛り上がった原因を特定できません。
      </p>
    </details>
  );
}

export default function SceneReview({
  scene: m,
  targeted,
  data,
  send,
  index,
}: {
  scene: Scene;
  targeted: boolean;
  data: Detail;
  send: Send;
  index: number;
}) {
  const at = m.timestampSeconds;
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!targeted || !row.current) return;
    row.current.focus({ preventScroll: true });
    row.current.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [targeted]);
  const existing = data.feedback.filter(
    (r) => r.at === at && r.verdict !== 'missed' && r.verdict !== 'reviewed',
  );
  const edit = data.edits.find((e) => e.at === at);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (await send('review', { key: data.key, at, ...values(form) })) form.reset();
  };
  const options = Object.entries(ratings).filter(([k]) => k !== 'missed' && k !== 'reviewed');
  const play = m.playbackStartSeconds ?? Math.max(0, at - 5);
  return (
    <li
      className={css.scene}
      ref={row}
      tabIndex={targeted ? -1 : undefined}
      data-review-target={targeted || undefined}
    >
      <div className={css.sceneTop}>
        {targeted ? <strong>利用状況から選択</strong> : null}
        <small>{index + 1}位</small>
        {data.archive.available ? <Playback id={data.archive.vodId} at={play} /> : clockTime(play)}
        <small>
          代表 {clockTime(at)}　{m.endSeconds != null ? '終了 ' + clockTime(m.endSeconds) : ''}　
          {m.category ? highlightKinds[m.category] : ''}
        </small>
      </div>
      <h3>
        {m.title || '見どころ ' + clockTime(at)}
        {edit?.timingHeld ? '（時刻を要確認）' : edit ? '（編集済み）' : ''}
      </h3>
      {edit?.timingHeld ? (
        <p className={css.warn}>
          保存した時刻の一部が今の区間に収まらないため、該当箇所だけ自動判定を表示しています。「公開内容の編集」で時刻を確認してください。
        </p>
      ) : null}
      <p>{m.description}</p>
      <Evidence scene={m} analysis={data.published?.analysis} />
      <div className={css.actions}>
        {options.slice(0, 3).map(([verdict, label]) => (
          <button
            key={verdict}
            type="button"
            aria-pressed={existing.some((r) => r.verdict === verdict)}
            onClick={() => send('review', { key: data.key, at, verdict })}
          >
            {label}
          </button>
        ))}
      </div>
      <Assessment reviews={existing} send={send} />
      <details>
        <summary>時刻・タイトル・分類の評価、理由を入力</summary>
        <form className={css.fields} onSubmit={submit}>
          <label className={css.full}>
            評価
            <select name="verdict">
              {options.map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <Bounds duration={data.archive.durationSeconds} />
          <Extras />
          <button className={css.primary}>評価を保存</button>
        </form>
      </details>
      {data.archive.available && !data.archive.live ? (
        <Editor data={data} scene={m} edit={edit?.changes} send={send} />
      ) : null}
    </li>
  );
}
