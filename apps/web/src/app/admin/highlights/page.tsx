import { redirect } from 'next/navigation';
import type { Metadata } from 'next';
import AdminHeader from '../AdminHeader';
import { isAnalyticsAdmin } from '@/lib/analytics-server';
import ArchiveConsole from './ArchiveConsole';
import css from './admin.module.css';

export const metadata: Metadata = {
  title: 'アーカイブ解析管理 | いぬまみや',
  robots: { index: false, follow: false },
  referrer: 'same-origin',
};
export const dynamic = 'force-dynamic';

export default async function ArchiveAdmin() {
  if (!(await isAnalyticsAdmin())) redirect('/admin/analytics?target=highlights');
  return (
    <main className="analyticsRoot" lang="ja">
      <AdminHeader current="highlights" />
      <div className={css.main}>
        {process.env.ARCHIVE_LOCAL_PREVIEW === '1' && (
          <aside className={css.preview} aria-label="ローカル確認用">
            <strong>ローカル確認用</strong>　予約は実行されません。終了時に評価と編集は消えます。
            残したい評価は、配信ごとに「解析版の比較と評価データの出力」を開き、「評価データを保存」を選んでください。
          </aside>
        )}
        <ArchiveConsole />
      </div>
    </main>
  );
}
