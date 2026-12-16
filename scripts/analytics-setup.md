# 利用状況の計測と管理画面

一般の視聴者は初期状態で計測オフ。管理者は `/admin/analytics` にログインする。管理画面にリンクがなくても認証を省略しない。自動解析の状況へは「アーカイブ解析」から移動できる。設定を済ませても、同意済みの記録がなければ実績は空になる。

## まず画面を確認する

開発用の設定を書き換えず、ループバックだけで起動する。PowerShell の新しいターミナルでリポジトリ直下から実行する。パスワードは手元の確認にだけ使う16文字以上のものを用意し、本番の値を使わない。既存の開発サーバーが同じビルド先を使用中でないことを確認する。

```powershell
pnpm --filter api build
if ($LASTEXITCODE) { throw 'API のビルドを確認してください' }
pnpm --filter web build
if ($LASTEXITCODE) { throw 'Web のビルドを確認してください' }
if (Test-Path Env:ARCHIVE_PREVIEW_PASSWORD) { throw '新しいターミナルを使ってください' }
$previewKey = Read-Host '確認専用のパスワード（16文字以上）' -AsSecureString
try {
  $env:ARCHIVE_PREVIEW_PASSWORD = [Net.NetworkCredential]::new('preview', $previewKey).Password
  node scripts/preview-archive-v2.cjs --production --port 3512 --sample-usage
} finally {
  Remove-Item Env:ARCHIVE_PREVIEW_PASSWORD -ErrorAction SilentlyContinue
  $previewKey.Dispose()
}
```

1. Chrome で [ローカルの利用状況](http://127.0.0.1:3512/admin/analytics) を開き、入力した確認用パスワードでログイン。「ローカル確認用」の表示を確かめる。上のコマンドでは配信も視聴行動も例示用。HTTP のループバックで Secure Cookie を扱えないブラウザーではログインが維持されないため、HTTPS の検証環境を使う。本番の属性を緩めない。
2. 「30日間」→「見どころ」→ 「1分継続の割合順」で並べ替え、行を開く。表示・再生・区間完了・終了後の視聴を別々に読む。「評価画面で開く」で同じ時刻・同じ内容へ移動できる。開いただけでは評価は保存されない。
3. 実際の配信情報を使うときは、既存の非公開コピー `tools/highlight-worker-temp/v2-preview-stories/public-references.json` がある環境に限り、上の `node` コマンド末尾に `--data tools/highlight-worker-temp/v2-preview-stories` を追加する。利用状況は引き続き模擬データ。映像を再生する閲覧画面は Twitch に接続する。検証データや実ユーザーの記録を混ぜない。
4. 計測の流れをゼロから見るには `--sample-usage` を外し、管理用とは別のブラウザープロファイルで確認する。終了は Ctrl+C。一時 DB と確認用編集は終了時に消える。強制終了した場合は OS の一時ディレクトリに残ることがある。ローカルで確認した値や CSV を運用用 DB に取り込まない。

## 開発用の設定を作る

Node.js 24.24.0、pnpm 10.26.0 で確認。解析の書き込みには WAL 修正版の SQLite が必要。既存の `.env` や運用データを使いたくない場合は先に [隔離した検証と結果](../docs/highlight-v2/audience-validation.md) を参照する。

```powershell
pnpm analytics:setup
pnpm dev
```

この手順は手元の `apps/api/.env.local`、`apps/web/.env.local` に不足する秘密と初期値を追加する。既存値を変えず、ルートの通知用ファイルは扱わない。パスワードは API 側の `ANALYTICS_ADMIN_PASSWORD` で、設定処理は値を出力しない。`http://localhost:3000/admin/analytics` で確認する。開発用の API でも別の非公開 DB を指定すること。運用用の設定と混ぜない。

両方のプロセスで `ANALYTICS_COLLECTION=true` にして再起動すると、視聴画面で協力を選べる。トップでは「いぬまみや」を押してプロフィールの「プライバシー」を選ぶ。アーカイブと検索では上部の盾のボタン「利用状況とプライバシー」を開く。オンとオフを切り替えても、開いている映像の再読み込みは行わない。トップで同意前から再生していた場合、観測は次の動画またはページの読み込みから始まることがある。集計確認には管理者のログインがない別のブラウザープロファイルを使う。管理者は除外される。同じタブで再生を確認し、ページを移動するか最大約30秒待って管理画面を更新する。ローカルの試験値を本番へ送らない。

## サーバーの設定

| 環境変数 | API | Web |
| --- | --- | --- |
| `ANALYTICS_COLLECTION` | 明示的な `true` のときだけ受付 | 明示的な `true` のときだけ有効 |
| `ANALYTICS_API_TOKEN` | 十分に無作為な32文字以上 | API と同じ値 |
| `ANALYTICS_ADMIN_PASSWORD` | 独立した16文字以上 | 指定しない |
| `ANALYTICS_SESSION_SECRET` | 指定しない | 独立した無作為な32文字以上 |
| `ANALYTICS_DB_PATH` | 非公開かつ永続のローカルファイルへの絶対パス | 指定しない |
| `ANALYTICS_API_URL` | 指定しない | 内部 API。例 `http://127.0.0.1:3001` |
| `ANALYTICS_SITE_ORIGIN` | 指定しない | ブラウザーに表示する HTTPS オリジンを明示 |

これらの変数には `NEXT_PUBLIC_` を付けない。パスワード変更時は API を再起動し、既存ログインの失効が必要なら Web のセッション秘密も更新する。管理者の有効期間は8時間。秘密の更新により同意済みブラウザーの識別子も無効になり得る。復旧後の継続率には注意する。

[集計の定義・除外・保持](../docs/highlight-v2/audience.md) と [導入・停止・復旧](../docs/highlight-v2/service-operations.md) を参照。公開時は TLS、転送ヘッダーの上書き、管理画面と計測経路のキャッシュ除外、アクセスログと DB の保護を確認してから段階的に有効にする。
