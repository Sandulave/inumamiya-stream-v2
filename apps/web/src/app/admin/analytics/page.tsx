import type { Metadata } from 'next';
import AdminHeader from '../AdminHeader';
import { LockKeyhole } from 'lucide-react';
import { analyticsApi, analyticsConfigured, isAnalyticsAdmin } from '@/lib/analytics-server';
import RefreshButton from './RefreshButton';
import { period } from '@audience/audience-contract';
import type { AudienceReport } from '@audience/audience-model';
import Dashboard from './Dashboard';

export const metadata: Metadata = {
  title: 'アクセス解析 | いぬまみや',
  referrer: 'same-origin',
  robots: { index: false, follow: false },
};
export const dynamic = 'force-dynamic';

const loginErrors: Record<string, string> = {
  invalid: 'パスワードが違います。',
  limited: '試行回数の上限に達しました。15分後にお試しください。',
  unavailable: '現在ログインできません。しばらくしてからお試しください。',
};

export default async function AnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ days?: string; error?: string; target?: string }>;
}) {
  const params = await searchParams;
  const configured = analyticsConfigured();
  if (!configured || !(await isAnalyticsAdmin())) {
    return (
      <main className="analyticsRoot analyticsLoginRoot" lang="ja">
        <AdminHeader current="login" />
        <section className="analyticsLogin">
          <LockKeyhole size={28} className="analyticsLoginIcon" />
          <h1>{params.target === 'highlights' ? 'アーカイブ解析' : 'アクセス解析'}</h1>
          <p className="analyticsMuted">管理者ログイン</p>
          {!configured ? (
            <p role="status" className="analyticsNotice">
              管理画面はまだ設定されていません。
            </p>
          ) : (
            <form action="/api/admin/login" method="post">
              {params.target === 'highlights' && (
                <input type="hidden" name="target" value="highlights" />
              )}
              <label htmlFor="analytics-password">パスワード</label>
              <input
                id="analytics-password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                maxLength={512}
              />
              {typeof params.error === 'string' && Object.hasOwn(loginErrors, params.error) && (
                <p role="alert" className="analyticsError">
                  {loginErrors[params.error]}
                </p>
              )}
              <button type="submit" className="analyticsPrimaryButton">
                ログイン
              </button>
            </form>
          )}
        </section>
      </main>
    );
  }
  const days = period(params.days) ?? 7;
  let summary: (AudienceReport & { enabled: boolean }) | null = null;
  try {
    const result = await analyticsApi(`report?days=${days}`, { signal: AbortSignal.timeout(18_000) });
    if (result.ok) {
      const data = await result.json();
      if (data?.version === 1 && data?.days === days) summary = data;
    }
  } catch {
    /* Continue to provide account controls during an outage. */
  }
  return (
    <main className="analyticsRoot" lang="ja">
      <AdminHeader current="analytics" />
      {!summary ? (
        <section className="analyticsContent analyticsNotice" role="alert">
          <h1>アクセス解析</h1>
          <h2>集計を読み込めませんでした</h2>
          <p>視聴には影響しません。時間をおいて再度お試しください。</p>
          <RefreshButton />
        </section>
      ) : (
        <Dashboard
          report={summary}
          enabled={summary.enabled && process.env.ANALYTICS_COLLECTION === 'true'}
          preview={process.env.ARCHIVE_LOCAL_PREVIEW === '1'}
        />
      )}
    </main>
  );
}
