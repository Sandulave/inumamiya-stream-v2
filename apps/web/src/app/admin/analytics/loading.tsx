import './analytics.css';

export default function Loading() {
  return (
    <main className="analyticsRoot" lang="ja">
      <div className="analyticsContent">
        <div className="anMast">
          <div>
            <h1>アクセス解析</h1>
            <p role="status">集計を読み込んでいます…</p>
          </div>
        </div>
      </div>
    </main>
  );
}
