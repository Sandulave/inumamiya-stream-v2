# いぬまみや視聴ページの導入・保守・復旧

2026年12月16日（日本時間）　**本番適用前の計画**。ローカルと別の Linux 環境で確認した。記載したサービス名、パス、所有者は導入例。ConoHa の現物と照合し、作業の許可を得た段階だけ実行する。常設の試験アカウント、模擬実績、公開先を自動で書き換えるインストーラーは用意しない。

[集計の定義](audience.md) ／ [測定結果](audience-validation.md) ／ [解析ワーカーの手順](deployment.md) ／ [運用の判断](operations.md) ／ [監視・退避ファイル](../../deploy/highlight-v2/)

## 依存関係と保存場所

| 処理 | 使うもの | 障害時の扱い |
| --- | --- | --- |
| 閲覧 | Cloudflare、既存のリバースプロキシ、Next.js、NestJS、Twitch 埋め込み、既存の公開画像・JSON | 計測・文字起こし・索引を待って再生する依存を作らない。外部で公開終了した映像は再生できない |
| 管理 | Next.js の管理者セッション、サーバー間認証、API のログイン制限用 SQLite | 認証ができないときは閉じる。閲覧者向けページから管理用の秘密や詳細集計を取得できない構成にする |
| アクセス分析 | 同意したブラウザー → Web → API の書き込み用スレッド → 非公開分析 DB。管理画面は別スレッドで読み取り | 欠測を許容。過去の配信・見どころとの照合には解析 DB を読み取り専用で開く。解析 DB が読めないときは照合を保留 |
| 基本解析 | 定期起動の Node.js、Twitch、Python、TwitchDownloaderCLI、FFmpeg、ffprobe、R2 またはローカル結果 | 終了確認・長さの安定待ち、音声専用 HLS と必要な入力取得、検出、章・画像、整合性検査、保存、索引。失敗した基本解析で旧結果を消さない |
| 補足 | 同じ解析 DB と音声キャッシュ、任意の whisper.cpp と固定モデル | 基本公開後に追加。認識未完や失敗で基本の表示は止めない。発言検索の公開は別判断。文章は取得済みの文脈を使い API でも組み立てる |
| 保守 | Python 3.11 以上の標準ライブラリ、SQLite FTS5、systemd、専用ローカル FS | 監視と退避に外部通信権限を持たせない。通知は管理画面と journal。外部送信は未設定 |

既存資料の記録は Ubuntu 24.04、メモリ約2 GB、ディスク約98 GB、nginx、`streamer-web` と `streamer-api`。現在の割当、空き、料金契約、競馬アプリの実ユニット名は未確認。既存資料と試験用の CPU 制限だけで余力を判断しない。

- 例では `/var/lib/streamer-highlights` 以下の `work/worker-v2.sqlite` が解析・検索・編集・保留、`results` が解析結果、`private/analytics.sqlite` がアクセス分析とログイン制限。以前の構成では `apps/api/data/analytics.sqlite` もあり得る。開始ディレクトリと指定値から現在地を確定する。新しい空ファイルへの意図しない切替に注意する。
- `work/cache-v2` は再取得の抑制、`work/ops-v1/health.json` は監視結果。`backups-v1` は退避世代、`published-v1` は条件付きで置き換える公開 JSON の原本。別の専用ディレクトリを使う。DB、履歴、鍵、モデルを Web 公開先、共有ファイルシステム、配布する成果物に入れない。
- サービス専用ユーザー所有、ディレクトリ0700、ファイル0600、umask 0077を原則とする。API とワーカーの UID と書込み先をそろえる。ワーカーは他サービスのファイルを必要としない。ディレクトリの再帰的な権限変更は行わない。退避先は通常のハードリンクと fsync を使える場所を選ぶ。
- Node.js 24.24.0 同梱の SQLite 3.54.1、pnpm 10.26.0、Python 3.12 を Linux で確認。[SQLite の WAL 修正情報](https://sqlite.org/wal.html#the_wal_reset_bug) を参照し、書き込みに使う全プロセスの実ライブラリまたは配布元の修正を点検する。保守用 Python の Linux 試験は SQLite 3.45.1 で原本読み取り・別ファイル単独書き込み。実環境でも未修正の複数書き手を混在させない。DB 本体だけのコピーは WAL にある確定済み変更を失い得るため、[SQLite のバックアップ機能](https://www.sqlite.org/backup.html)を使う。

## 1. 事前確認と負荷の判定

まず読み取りだけを行う。サービス名、パッケージ、現在の DB、ホスト時刻、共有範囲と他サービスへの影響を確認する。下の `inspect` は `/proc`、ファイルサイズ、空き容量と systemd の限られた数値を読む。DB 接続や外部送信はしない。指定先が違う、読めない、計測無効のときは空欄・null になり得る。0 と判定しない。

```sh
cd /opt/streamer-portal
state=/var/lib/streamer-highlights
analytics="$state/private/analytics.sqlite"
node -p 'JSON.stringify({node:process.version,sqlite:process.versions.sqlite})'
python3 -B -c 'import sqlite3,sys; print(sys.version.split()[0],sqlite3.sqlite_version)'
systemctl list-timers --all 'streamer-highlight*'
systemctl show streamer-api.service streamer-web.service -p User -p WorkingDirectory -p UnitFileState -p ActiveState -p Restart
journalctl --disk-usage
python3 -B deploy/highlight-v2/maintenance.py inspect --seconds 10 \
  --worker "$state/work/worker-v2.sqlite" --analytics "$analytics" \
  --backups "$state/backups-v1" --unit streamer-api.service --unit streamer-web.service
```

必要なら確認済みの同居サービス名を `--unit` で追加する。`busyPercent` はホスト全体、`cpuCorePercent` はサービスの1コアに対する概算。`receivedBytes` と `sentBytes` はループバックを除くインターフェースの期間中の合計。仮想 NIC の重複や他サービスも含む。ユニットの通信カウンターは取得可能な場合に限る。`dbBytes` は本体と存在する WAL・SHM。平常時、配信中、競馬アプリのピーク、バックアップ時、基本解析時、補足時を分けて記録する。パスワード、認証付き URL、環境変数一覧、アクセスログ全体を共有しない。

**段階を進める条件**。最初の値は運営側の暫定目安。実機の負荷測定を優先する。

- 既存サービスの応答 p95 とエラー率の基準を先に採る。5分ごとの p95 が2区間続けて平時より20%以上悪化、OOM、再起動の増加、解析時だけの連続した5xxがあれば、補足 → 基本解析の順に停止し再比較。計測が原因なら Web の受付を先に停止する。
- 基本は利用可能メモリ640 MiB以上、補足は1,024 MiB以上、1コアあたり load 0.8以下、空き1,024 MiB以上が例の開始目安。実行中の他サービス増加、退避、ページキャッシュは別。個別上限を足し合わせても安全とは言えない。メモリに余裕がないときは同時実行を避ける。
- DB 退避開始時に最低空きに加えて当該 DB と WAL の合計の3倍を要求する。世代保持分、最大4 GiBのキャッシュ設定、処理中の一時領域と結果、ログ、手動退避、別領域への復元分も確保。`df -h` と `df -i` の両方で確認する。

## 2. 配布と経路の準備

1. [ビルド・配置](deployment.md#準備と切り替え)に沿って別の Linux 環境で固定依存から作成する。`apps/api/dist/analytics/audience-worker.js`、`apps/api/dist/highlights/archive-search.worker.js`、Web のビルド、環境に合う依存、解析コード、設定、モデルのハッシュを確認する。Web のビルドにも API 側の共有形式 `apps/api/src/analytics/audience-contract.ts` が必要。実データ、既存の .env、端末用のプレビュー、テスト DB は配布しない。
2. [アクセス分析の設定一覧](../../scripts/analytics-setup.md) の秘密を運用用に個別発行し、API と Web の既存の安全な設定管理に追加。`ANALYTICS_COLLECTION=false` から始める。`ANALYTICS_API_URL=http://127.0.0.1:3001` はサーバー内の API、`ANALYTICS_SITE_ORIGIN` はブラウザーに見える実際の HTTPS オリジン。公開素材用の環境変数から秘密の送信先を取らない。計測をオフにしても、管理用のログイン制限と期限切れ整理は動く。
3. 同一ホスト構成で全クライアントからの接続経路を確認できたら API に `API_BIND_ADDRESS=127.0.0.1`、Next に対応する内部 URL を指定する。指定なしでは互換のため以前の待ち受けを維持。外部公開が必要な既存経路は許可したプロキシ経由だけとし、Nest の `/analytics/` や :3001 をインターネットへ直接通さない。Next の `/api/analytics/` とパスを取り違えない。
4. 既存の HTTPS 仮想ホストで Host を期待値に限定。管理・ログイン・計測・設定経路は CDN とプロキシで共有キャッシュしない。転送元を信頼できるプロキシに限定し、接続元の単一アドレスで `X-Forwarded-For` を上書き。転送文字列の追記や無条件で受け取ったヘッダーを使わない。欠落・複数アドレスでは制限枠が共通になる。[Cloudflare の転送元確認](https://developers.cloudflare.com/support/troubleshooting/restoring-visitor-ips/restoring-original-visitor-ips/) と [nginx realip](https://nginx.org/en/docs/http/ngx_http_realip_module.html) を参照。CDN を使う場合は最新の信頼範囲と直アクセス防止の両方を点検する。
5. ログに Cookie・完全な URL・クエリ・本文・認証ヘッダーやユーザー ID を残さない。管理と計測はレート制限・サイズ上限・キャッシュ除外を個別に確認する。例として計測の本文8 KiB、ログイン4 KiB。検索・管理編集など他の経路に一律適用しない。`nginx -t` は設定検査だけ。既存の他サイトへの影響を確認するまでプロキシをリロードしない。

## 3. 初回の保全と移行

**影響**。既存ワーカー、管理編集、API の書き込みを短時間止める。退避・検証・復元は新規ディレクトリのみに行い、運用 DB の上書きや移動はしない。通常のバックアップは稼働中にも実行できるが、2つの DB の時刻は個別。切替時には書き込みを止めて一組として確定する。

1. 現在のアプリケーション、依存、環境ファイル、ユニット、公開先の JSON・画像、ローカル結果をそれぞれ非公開の別世代に控える。鍵は DB 退避に含めない。旧 cron、バッチ、アップローダー、タイマーを一覧化し、該当する書き手だけを止める。実行中のサービスと DB 接続の終了を確かめる。ホストや同居アプリは停止しない。
2. 解析 DB が存在する場合、サービス所有者で次の例を使う。`$analytics` は**現在の**パスにする。機械的に導入例のパスへ読み替えない。下記の `before` は初回移行専用の新しい退避先。既存の定期退避の保存期間を操作しない。

```sh
cd /opt/streamer-portal
umask 077
state=/var/lib/streamer-highlights
before=$(mktemp -d "$state/before-release.XXXXXXXX")
python3 -B deploy/highlight-v2/maintenance.py backup \
  --worker "$state/work/worker-v2.sqlite" --analytics "$analytics" \
  --backups "$before" --min-mib 1024
```

3. 出力された `generation` と `skipped=0` を確認。世代名は `portal-v1-UTC時刻-乱数`。以下で `generation` には実際の名前を代入する。検証に失敗したら切替を中止する。`restore` は出力先が既にあれば拒否する。

```sh
gen="$before/${generation:?set the verified generation name}"
python3 -B deploy/highlight-v2/maintenance.py verify "$gen"
rehearsal=$(mktemp -d "$state/recovery.XXXXXXXX")
python3 -B deploy/highlight-v2/maintenance.py restore "$gen" "$rehearsal/new"
node scripts/check-archive-db.cjs "$rehearsal/new/worker/worker-v2.sqlite"
```

4. 解析 DB が未移行の形式0〜2なら最後の V2 形式3用チェックは変換後の隔離コピーに行う。解析 DB のみ存在する場合は、保守用設定に `ANALYTICS_DB_PATH` を渡さず `--analytics` を省略する。逆に旧アクセス DB のみの場合は以下で専用コピーを作り、検証済みの新ディレクトリに退避する。どちらも初回でファイルがなければ元のパスを再確認して空の専用領域を用意する。

```sh
PYTHONPATH=deploy/highlight-v2 python3 -B - "$analytics" "$before/access-only" <<'PY'
import sys
from pathlib import Path
from snapshot import analytics_snapshot
print(analytics_snapshot(Path(sys.argv[1]), Path(sys.argv[2])))
PY
```

5. 旧 `page_views` は保持期限内の旧集計として維持し、新方式の同意・再生に変換しない。解析 DB の形式は従来の3、話題の対応は既存の `controls` に追加。分析 DB は別の形式3。スキーマ0からの初期化、1からの日次表示集計、1・2からの未整合表作成は `openAudience` のトランザクションで行う。将来の形式や異なる用途の表があれば停止。パスを確認し、誤った DB への再試行を続けない。
6. まず隔離コピーと新しい秘密で予行。下記は **コピーの分析 DB を更新する**。行数の多い移行は、HTTP 経由の初回集計やサービス起動の時間制限に掛けず、停止中に実行する。初期化後に `PRAGMA user_version` が3、整合性が ok、外部キー違反なしであることを確認。既存の設定を切り替える場合も、旧世代を直接更新する必要はない。

```sh
node - "$rehearsal/new/analytics/analytics.sqlite" <<'JS'
const {statSync} = require('node:fs')
const {openAudience, purgeAudience} = require('./apps/api/dist/analytics/audience-schema')
const file = process.argv[2]
if (!statSync(file).isFile()) throw Error('missing copy')
const db = openAudience(file)
try {
  const now = Date.now()
  while (purgeAudience(db, now)) {}
  if (db.prepare('PRAGMA user_version').get().user_version !== 3 ||
      db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) throw Error('check failed')
  console.log('analytics ok')
} finally {
  db.close()
}
JS
```

コピーでは短期の送信・ログイン制限と期限外の記録を除き、復元時にも期限を再適用する。管理者が失効させたいセッションは秘密を更新する。未承認の試験、テスト DB、ダミー訪問の保存先を本番に昇格しない。移行時の保全コピーは定期整理の範囲外。復旧期間終了日に担当者が廃棄を確認する。

**既存の文章と索引の確認**。形式3の解析 DB と、見どころの文章の版は別。基本ワーカーを通常運転すると `story-ja-5` に1回3配信まで更新される。運用前に、代表配信を選んで [要約の参照コマンド](viewer-stories.md#要約だけを更新する) を復元したコピーに対して実行する。`current`、`cues`、`edits`、`counts` と画面上の題名・要約を比較する。`current` が真でもチャットの有無は別に確認する。`cues` は DB 内の有効な記録の有無で、参照のみの段階ではローカルファイルの再採用前。

`conversation-1` 等の古い印だけで `cues` が偽なら、既に保管してある一致する作業データの有無を点検。`cache-v2/<配信ID>/result/highlights.json` と `chat.json` は保存期限・権限を守り、承認済みの検証用コピーでのみ再試験する。印の版を直接書き換えない。再取得や再認識は走らない。入力がなければ音声など残っている根拠に限定される。[移行試験](service-report.md#旧版からの検索更新を中断して再開) では有効な印の有無で具体的な話題が76対11件だった。内容の後退が大きい場合は自動処理の開始前に、手元の入力を復元できるか、限られた説明で公開するかを判断する。再度更新する場合にも同じ版のまま通常処理で再走するとは限らないので、配信ごとに `snapshot` を確認して更新する。

## 4. 段階的に起動する

**準備**。`/etc/streamer-portal/highlight.env` は [解析例](../../deploy/highlight-v2/highlight.env.example)と既存値を照合。API と同じ `HIGHLIGHT_WORKER_TEMP_DIR`・`HIGHLIGHT_ANALYSIS_DIR` を設定。`/etc/streamer-portal/maintenance.env` は [保守用の例](../../deploy/highlight-v2/maintenance.env.example)から作成し、両 DB の実際の絶対パス、退避先、空き下限、保持日数のみ記載。例で既存ファイルを上書きしない。どちらもリポジトリ外で root 所有0600。systemd から読む。`ARCHIVE_LOCAL_PREVIEW`、`AUDIENCE_TEST_DB` は本番に渡さない。

| 段階 | 許可後に行う処理 | 継続条件 |
| --- | --- | --- |
| 閲覧のみ | 移行先の API・Web を組で配置。初期状態は計測と補足を無効。既設の `streamer-api.service`、`streamer-web.service` だけを順に切替 | `curl -fsS http://127.0.0.1:3001/health`、公開済みの旧新各1本、検索、画像、ログイン・ログアウト、管理外での拒否、他サービスの応答。空実績と障害の区別 |
| 保守 | まず手動でバックアップ、検査と復元、次に監視。API に `HIGHLIGHT_MONITORING=true` | 空き、退避時刻、管理の解析画面、ログ。初回の基本処理前は遅延表示の理由を確認 |
| 計測 | 同意文と経路の確認後、API → Web の順で `ANALYTICS_COLLECTION=true` にして対象だけ再起動 | 協力前はイベントなし。追跡拒否・管理者・検査用アクセスを除外。試験値を送る確認は隔離先だけ。本番では最初の自然な記録を待つ |
| 基本 | [プレビューと基本ワーカー](deployment.md#準備と切り替え)で終了済みの1本。`HIGHLIGHT_DELETE_OBSOLETE=false` | 初回の通常実行から公開の可能性あり。音声優先の取得、章・画像・区間、索引、負荷、次の安定待ちを確認。既存の解析を一括で上書きしない |
| 補足 | 基本の通常ピークと長尺を確認後だけ、モデル、実行権、ハッシュをそろえて `HIGHLIGHT_ADVANCED_ALLOWED=true` と管理者スイッチで許可 | 基本との排他、時間・メモリ・字幕の誤りを確認。発言検索の公開 `HIGHLIGHT_SPEECH_SEARCH` は別に承認。余力不足時は補足を先に止める |

```sh
cd /opt/streamer-portal/deploy/highlight-v2
systemd-analyze verify --man=no ./*.service ./*.timer
systemd-analyze calendar '*-*-* 18:22:00 UTC'
```

この2コマンドは構文と時刻の確認。下の操作はホストの **保守用ユニットを変更** し、退避と監視を起動する。`install` は同名の定義を置き換えるので、必ず事前に差分を確認する。`daemon-reload` は systemd に定義を再読込させる。

```sh
sudo install -m 0644 streamer-highlight-backup.service streamer-highlight-backup.timer \
  streamer-highlight-check.service streamer-highlight-check.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start streamer-highlight-backup.service
sudo systemctl show streamer-highlight-backup.service -p Result -p CPUUsageNSec -p MemoryPeak
sudo systemctl start streamer-highlight-check.service
sudo journalctl -u streamer-highlight-check.service -u streamer-highlight-backup.service -n 40 --no-pager
```

初回の検証と復元が成功後、許可したタイマーだけ登録する。`Persistent=true` で停止中に過ぎた実行機会を次の起動時に拾う。`--now` で直ちに動くことがある。

```sh
sudo systemctl enable --now streamer-highlight-backup.timer streamer-highlight-check.timer
systemctl list-timers --all 'streamer-highlight*'
```

基本・補足についても承認した段階ごとに **個別に** 次の手順。ここからは公開・索引・キャッシュを変更し得る。初回の手動実行は管理者と調整した確認時間帯に限る。

```sh
unit=streamer-highlight
sudo install -m 0644 "$unit.service" "$unit.timer" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start "$unit.service"
sudo systemctl show "$unit.service" -p Result -p CPUUsageNSec -p MemoryPeak
sudo journalctl -u "$unit.service" -n 40 --no-pager
```

次回が安全なことを確認したら `sudo systemctl enable --now "$unit.timer"`。補足は別の許可後に `unit=streamer-highlight-advanced` として同じ手順を使う。通常はサービスを常駐させず、タイマーだけを有効化。既存の Web と API の自動起動・再起動方針が別途必要。`systemctl is-enabled streamer-api.service streamer-web.service` と `systemctl show streamer-api.service streamer-web.service -p Restart -p NRestarts` を確認し、未設定の場合だけ運営側で対象ユニットへの `Restart=on-failure`、`RestartSec=10s` と起動回数上限を検討する。既存の管理方法との二重起動を避ける。再起動試験は隔離先で先に行い、実機は予定された保守時に復旧を確認する。

## 5. 日々の点検と障害時の判断

| タイマー | 予定（日本時間） | 上限 | 点検 |
| --- | --- | --- | --- |
| `streamer-highlight` | 毎時00分から10分おき | CPU 50%、メモリ512 MiB、135分 | 直近の定期確認と正常終了、処理中、公開状態、保留・次回再試行、公開後の索引 |
| `streamer-highlight-advanced` | 毎時05・35分 | 35%、640 MiB、20分 | 基本の待ちがあれば見送り。期限、モデル、音声キャッシュ、補足の保留と最終正常終了 |
| `streamer-highlight-backup` | 毎日03時22分 | 15%、128 MiB、25分 | 退避時刻、容量、`skipped`、定期復元の成功 |
| `streamer-highlight-check` | 毎時03分から10分おき | 15%、128 MiB、90秒 | 管理画面の「アーカイブ解析」と journal の警告 |

- `/admin/highlights` の各配信で、進行段階、失敗理由、更新、公開、再試行の時刻を照合する。正常終了時刻と直近の見送りを区別する。短い間隔で再試行しない。終了前の配信や長さの変化、稼働中の別ワーカー、空き不足では待つ。外部 API の429は再開可能時刻を優先する。401・403や保存先不明は権限を調べ、通信切断は同じ DB と検証済みキャッシュで次回の復帰を待つ。
- 補足の「再試行は … 以降」は実行できる最初の時刻。中断から30分待っても `sync` で保留なら、まず基本タイマーと直近の配信一覧同期を確認する。同期が30分を超えて古い場合、補足だけを繰り返しても再開しない。基本の次の正常な点検を待ち、その後の補足で完了済みの認識区間と検索文書を確認する。強制解除やキューの初期化はしない。[中断と再開の実測](service-report.md#補足中の強制終了からの復帰) も参照。
- 基本の直近確認35分、補足有効時の確認90分、退避30時間、期限整理45分、監視結果20分を目安に遅延を知らせる。意図した一時停止と進行中のハートビートを考慮する。連続失敗や保留、索引未反映、読み取り異常、空き容量と利用可能メモリ384 MiB未満も点検。監視ファイルは許可項目だけを表示する。監視自体が停止しているときの通知は管理画面の古さ表示に依存する。
- 同じ事象の警告は6時間に1回、警告を出した後の全復旧時に情報ログ1回。抑制中に再発して再び解消しただけでは重ねて復旧を通知しない。`journalctl -u streamer-highlight-check.service -p warning --since yesterday` で確認。外部のメッセージ送信はしていない。既に承認済みの監視基盤がある場合に限り警告コードだけを接続する。タイマー停止やホスト全断を外部から自動検知するには別の経路が必要。
- 標準出力は journal。`journalctl --disk-usage` と `systemd-analyze cat-config systemd/journald.conf` で既存の保存量・ローテーション上限を照合する。ホスト全体のログ設定や一括削除は競馬アプリにも影響する。足りない場合は対象ユニット専用の journal namespace と容量・期間上限、または既存の運用経路を選ぶ。通常の nginx ログは既存の logrotate 定義、機密の除外、保持期間を別途点検する。
- キャッシュ例は7日・4,096 MiB。解析中の入力を手で消さない。容量不足時は新しい処理を止め、専用のキャッシュ整理を使う。未検証の世代・結果・DB・WAL・ロックを一括削除しない。`.part`、途中の世代、`manual_review` は所有者と使用中のプロセスを確認してから扱う。
- 退避は `portal-v1-…` の専用形式。書き込みと復元で整合性、外部キー、SHA-256、形式と名前を照合し、世代ごとに manifest を最後に作る。標準7日、設定範囲2〜30日。期限を過ぎても各 DB の完全性を確認できた直近2世代を保護する。不足分を解析 DB だけの世代で代用しない。破損・未知ファイルを自動で消さない。月ごとと移行前後に復元予行を行う。途中で停止した期間や異常世代の保存は自動保持期限を超え得るため月次で確認する。
- 毎日1回の正常な退避で、直近の退避後の記録は最大およそ24時間分失われ得る。復元に要する時間には調査、切替、整合性確認、再索引も含む。ローカル退避だけでは VPS やボリューム全体の喪失には備えられない。承認済みの独立した暗号化保存先、別管理の復号鍵、退避内容の限定、世代期限、復元演習を実機導入条件に含める。アクセス分析 DB を公開 R2 へ転送しない。

## 6. 公開原本の保護

[Cloudflare R2 の S3 互換仕様](https://developers.cloudflare.com/r2/api/s3/api/)で対応状況を照合した。条件の評価、認可、エラー応答は許可を受けた隔離バケットでも確かめてから有効化する。実バケットでの試験は未実施。

- 新しい JSON は `If-None-Match: *`、既存 JSON は承認した ETag を維持して `If-Match`。画像も同一キーを上書きしない。既存画像の差し替えが必要なときは別の承認で扱う。基本タイマーは一覧から消えた対象を削除しない。
- ワーカーの `HIGHLIGHT_R2_HISTORY_DIR` を非公開のローカル絶対パスにすると、既存 JSON の更新時だけ、同じ ETag の条件付き取得を1回追加する。全体8 MiB以内の元バイト列を `r2-v1-配信ID-識別値.json` に残す。送信先とバケットの組のハッシュ、キー、ETag、保存時刻、サイズ、SHA-256を `.meta.json` に対で保存する。別の秘密は書き込まない。保護先の権限・空き、短い読み込み・タグの相違、同名の破損、退避失敗では置換を中止。同じ版は再試行しても上書きしない。最後に配信状態、停止指示、保存先の条件を再確認する。
- 設定例は保護を有効にする。この設定があるプロセスからは、条件のない一括上書きと R2 の接頭辞単位の削除も拒否する。別資格情報で動く古い CLI や他の書き手は保護範囲外。権限を最小化し、旧スケジューラーを停止する。未設定では従来のワーカーの条件付き公開を維持し、追加の原本退避はない。
- 旧原本の保存先はキャッシュ・DB世代管理とは別。退避量は更新した旧版の合計に比例する。月次で版、容量、公開終了・削除依頼、移行期限を確認し、不要な原本は対象を特定して廃棄する。画像と未変更の原本は別の保全対象。独立した非公開の保存先を使う場合は [Bucket Lock の範囲と保持条件](https://developers.cloudflare.com/r2/buckets/bucket-locks/) を先に確認し、同じキーを更新する本番領域や削除可能性が必要な個人情報に一括適用しない。

```sh
cd /opt/streamer-portal
python3 -B deploy/highlight-v2/maintenance.py verify-result "${metadata:?set one private .meta.json path}"
```

検査は読み取りだけ。元のキー・保存時刻・タグ・ハッシュを確認し、現在のバケットと一致することを照合する。復元の許可後も、**現在の版を先に保全し、現在の ETag が回復計画で確認した値と一致する場合だけ**対象の元バイトを条件付きで戻す。過去に保存した ETag を現在の前提条件に使わない。第三者更新、元データの欠損、配信の公開終了・取り下げがあれば停止する。全件上書き・自動削除・自動再公開はしない。

## 7. 停止・切り戻し

1. 計測だけを止めるには、Web → API の順に `ANALYTICS_COLLECTION=false` に戻し、該当サービスを順次再起動。期限整理のため DB パスとサーバー間の秘密は維持する。サーバー側でも停止できるので、既に開いたページの後着も計上しない。発言検索だけ・補足だけの障害では該当機能の許可だけを戻す。
2. 公開異常では管理画面の一時停止、該当タイマーと手動バッチの停止、サービス終了の確認。例は `sudo systemctl disable --now streamer-highlight.timer streamer-highlight-advanced.timer`。実行中の子はタイマー停止では止まらない。必要時に限り `sudo systemctl stop streamer-highlight.service streamer-highlight-advanced.service`。DB の切替時は保守タイマーと API の書き込みも止め、現在の正常な新世代と追加された編集を退避する。壊れた原本は読み取り試験用に保全する。
3. 画面だけの不具合なら整合する前版の Web・API を組で戻す。旧版の無同意の閲覧送信が再開しないよう、旧 `/api/analytics/pageview` の収集停止をプロキシ側でも継続するか、停止済みの修正版を使う。DB 世代に互換性がないときは形式番号を書き換えない。
4. 復元が必要なら正常な `generation` を選び、手順3の `verify`、`restore`、`check-archive-db.cjs` と分析 DB 検査を新しい空のパスで行う。管理画面の評価・編集、件数、全文索引、期限切れ除外を比較。API と両ワーカー、保守の全設定を同じ復元先へ合わせる。古い WAL、SHM、ガード、ロックと混ぜない。
5. まず読み取り状態で旧新各1本、チャット位置、グラフ、検索、ログイン、保守状態、他サービスの応答を確認。復元時に戻った保留・再試行・承認時の版と現在の公開版を照合する。以前の承認を機械的に再実行しない。必要な機能だけを段階的に再開する。

## 8. 費用と今後の変更

新しい有料分析 API、LLM、常駐 DB、GPU は導入しない。追加の固定契約は0件。既存 VPS で収まる場合にも、通信、バックアップの容量、R2 の GET・PUT、外部の独立保管やログの選び方で従量分は変わる。料金は契約と使用実績を確認して判断する。[実測と見積り条件](audience-validation.md)を参照。

イベントは共有の `audience-contract.ts`、計測は `lib/audience.ts` と `lib/playback-meter.ts`、保存・集計は API の `analytics`、画面は `admin/analytics`。列や指標を増やすときは、同意文、目的、分母、旧タブの送信形式、移行、削除、バックアップの形式検査、CSV、異常系の順に点検する。タイトル・要約や区間を変えたら表示版の対応を確認し、分析結果だけで公開順位を変えない。
