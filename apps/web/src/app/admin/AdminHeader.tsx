import Image from 'next/image';
import Link from 'next/link';
import { Home, LogOut } from 'lucide-react';
import './analytics/analytics.css';

export default function AdminHeader({ current }: { current: 'login' | 'highlights' | 'analytics' }) {
  const archive = current === 'highlights';
  return (
    <header className="analyticsHeader">
      <span className="analyticsBrand">
        <Image src="/icon.png" alt="" width={32} height={32} />
        いぬまみや<span>管理</span>
      </span>
      <nav aria-label="管理メニュー">
        {current !== 'login' ? (
          <Link
            href={archive ? '/admin/analytics' : '/admin/highlights'}
            className="analyticsTextButton"
            prefetch={false}
          >
            {archive ? 'アクセス解析' : 'アーカイブ解析'}
          </Link>
        ) : null}
        <Link
          href="/"
          className="analyticsIconButton"
          prefetch={false}
          title="サイトへ戻る"
          aria-label="サイトへ戻る"
        >
          <Home size={18} />
        </Link>
        {current !== 'login' ? (
          <form action="/api/admin/logout" method="post">
            <button
              className="analyticsTextButton"
              type="submit"
              aria-label="ログアウト"
              title="ログアウト"
            >
              <LogOut size={16} />
              <span>ログアウト</span>
            </button>
          </form>
        ) : null}
      </nav>
    </header>
  );
}
