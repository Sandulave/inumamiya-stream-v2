'use client';
import { useId, useRef, useState, useSyncExternalStore } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import { choiceSaved, optedIn, preferenceChanges, privateMode, setPreference } from '@/lib/audience';

export default function UsageSettings({ label }: { label?: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const saved = useSyncExternalStore(preferenceChanges, choiceSaved, () => false);
  const on = useSyncExternalStore(preferenceChanges, optedIn, () => false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const [notice, setNotice] = useState<{ on: boolean; message: string } | null>(null);
  const [available, setAvailable] = useState(true);
  const [blocked, setBlocked] = useState(false);
  async function change(next: boolean) {
    setBusy(true);
    setNotice(null);
    const ok = await setPreference(next);
    setRetry(!ok && !next);
    setNotice({
      on: ok && next,
      message: ok
        ? next
          ? '協力をオンにしました。'
          : 'このブラウザーでの計測を停止しました。'
        : next
          ? '設定を確認できませんでした。接続とブラウザーの設定をご確認ください。'
          : 'このタブからの送信を止めました。設定またはCookieを削除できませんでした。接続とブラウザーの保存設定をご確認ください。',
    });
    setBusy(false);
  }
  return (
    <>
      <button
        type="button"
        aria-label="利用状況とプライバシー"
        title="利用状況とプライバシー"
        aria-haspopup="dialog"
        className="usageTrigger"
        onClick={() => {
          setNotice(null);
          setBlocked(privateMode());
          setAvailable(document.body.dataset.audienceEnabled === 'on');
          dialog.current?.showModal();
        }}
      >
        <ShieldCheck size={19} aria-hidden />
        {label}
      </button>
      <dialog
        className="usagePanel"
        ref={dialog}
        aria-labelledby={id}
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close();
        }}
      >
        <section>
          <div className="usageHeading">
            <h2 id={id}>利用状況とプライバシー</h2>
            <button type="button" onClick={() => dialog.current?.close()} aria-label="閉じる">
              <X size={20} />
            </button>
          </div>
          <p>
            配信の探しやすさや、見どころの再生位置を見直すために使います。協力は任意です。オフのままでも、すべての視聴機能を使えます。
          </p>
          <div className="usageChoice">
            <strong>利用状況の計測</strong>
            <button
              type="button"
              role="switch"
              aria-checked={on}
              aria-label="利用状況の計測に協力する"
              disabled={busy || blocked || !available}
              onClick={() => void change(!on)}
            >
              {on ? 'オン' : 'オフ'}
              <span />
            </button>
          </div>
          <p className="usageNote" role="status">
            {notice?.on === on
              ? notice.message
              : !available
                ? 'このサイトでは現在、利用状況の計測を停止しています。'
                : blocked
                  ? 'ブラウザーの追跡拒否設定に従い、計測を停止しています。'
                  : 'このブラウザーだけの設定です。いつでも変更できます。'}
          </p>
          {(saved || retry) && !on ? (
            <button
              type="button"
              disabled={busy}
              className="usageClose"
              onClick={() => void change(false)}
            >
              {retry ? '削除を再試行' : '保存した同意と識別子を削除'}
            </button>
          ) : null}
          <h3>オンにすると送るもの</h3>
          <p>
            閲覧したページの種類、配信と見どころの番号、一覧での表示、再生時間やおおよその再生位置、検索・保存・共有などの操作、端末と流入元の大まかな分類です。
          </p>
          <p>
            検索語やチャット本文、共有先、Twitchのアカウント名は計測用に送りません。保存済み・視聴済みの一覧はこの端末に残ります。
          </p>
          <h3>データの扱い</h3>
          <p>
            訪問を数えるため、無作為な識別子をCookieに最長60日間保存します。集計を見るのはサイトの管理者です。オフにすると送信が止まり、識別子を削除します。送信済みの記録は原則90日で自動削除します。
          </p>
          <p>
            連続送信の制限には、接続元から日ごとに作る短期の符号を使います。Twitchの埋め込み動画やチャットには、
            <a
              href="https://www.twitch.tv/p/ja-jp/legal/privacy-notice/"
              target="_blank"
              rel="noreferrer"
            >
              Twitchのプライバシー方針
            </a>
            が適用されます。
          </p>
          <button type="button" className="usageClose" onClick={() => dialog.current?.close()}>
            視聴に戻る
          </button>
        </section>
      </dialog>
    </>
  );
}
