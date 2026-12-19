# ワーカーの操作と小規模 VPS の運用

> 第1工程（2.0.0）の記録。通常の公開 CLI と自動処理を区別する。現行のタイマー、環境、権限と復旧は [導入](deployment.md) を優先。ワーカー既定は v2、旧版比較は HIGHLIGHT_ALGORITHM=classic。

## 準備

Node.js は `apps/api/package.json` の指定に従い 22.13.0 以上で `node:sqlite` を利用できる版を使う。第1工程の試験は 24.12.0。複数接続での本番運用前に [SQLite の修正版と DB の確認](deployment.md)を行う。構成例は Node 24.24.0、SQLite 3.54.1。pnpm はルートの `packageManager` に合わせる。Python は 3.11 以上、FFmpeg は AAC、MPEG-TS、WebP エンコーダーを備えた版、ローカル入力の長さを自動検出する時は ffprobe も必要。CLI は OS に合う TwitchDownloaderCLI を用意する。Windows と Ubuntu の両方で 1.56.6 で実取得した。

以下はリポジトリのルートで実行する。既存の環境があれば仮想環境を作り直さず、その環境の依存関係を確認する。

### Windows PowerShell

```powershell
pnpm install --frozen-lockfile
py -3 -m venv tools/highlight-analyzer/.venv
$python = (Resolve-Path tools/highlight-analyzer/.venv/Scripts/python.exe).Path
& $python -m pip install -r tools/highlight-analyzer/requirements.txt
$env:TWITCH_DOWNLOADER_CLI = (Resolve-Path tools/TwitchDownloader/TwitchDownloaderCLI.exe).Path
ffmpeg -version
ffprobe -version
pnpm --filter api build
```

### Ubuntu

```sh
pnpm install --frozen-lockfile
python3 -m venv tools/highlight-analyzer/.venv
tools/highlight-analyzer/.venv/bin/python -m pip install -r tools/highlight-analyzer/requirements.txt
command -v TwitchDownloaderCLI ffmpeg ffprobe
pnpm --filter api build
```

Node パッケージや venv の Windows と Linux 間のコピーは避ける。特に WSL から同じ作業ツリーを使う場合は `HIGHLIGHT_ANALYZER_PYTHON` で Linux 専用の venv を指定する。Linux では実行権限、FFmpeg の `libwebp`、CLI の `chatdownload` と `info`、作業領域の所有者・空き容量も確認する。[Linux の検証環境](linux.md) は比較試験用。

## 公開に触れない確認

Twitch の `TWITCH_CLIENT_ID` と `TWITCH_CLIENT_SECRET` はワーカーの環境変数または `apps/api/.env.local`、`apps/api/.env` で指定する。値を Git に含めない。以下の番号は検証時の終了済み VOD。Twitch の一覧から消えた場合、手元の素材は後述のオフライン解析が使える。

```powershell
pnpm --filter api highlight:worker -- --preview 2951901903 --dry-run
pnpm --filter api highlight:worker -- --preview 2951901903
```

- `--preview ID` は配信者のアーカイブ一覧と配信中 ID を確認する。対象がない場合はエラー、ライブと重なる場合はスキップ。R2 の読込・書込・削除を行わず、ローカル公開先も使わない。結果は `<作業領域>/preview-v2/2951901903.json` と同 VOD 下の WebP。プレビュー結果は次の同一 ID のプレビューで置き換わる。比較用に残す場合は別の作業領域を指定する。
- `--dry-run` 単独では通常の保存先に対して一覧と解析済み判定を読む。メディア取得、採点、公開、期限切れの整理、ジョブ行の更新を行わない。ロックと SQLite ファイルは作られ得る。R2 への読込も避ける場合は `--preview ID --dry-run` を使う。
- プレビューでも実取得する場合は、同じ作業領域なら非公開の取得キャッシュを共有し、その領域の期限・容量制御が働く。完全に分離する場合は空の `HIGHLIGHT_WORKER_TEMP_DIR` を明示する。
- 入力を取得済みなら、仮想環境を有効にし、以下でワーカーの公開経路を使わず再計算できる。`--offline` はネットワークを使わない。収集時に確認した ID、長さと使用可能な入力を指定する。

```sh
python tools/highlight-analyzer/archive_pipeline.py prepare --offline --cache-root tools/highlight-worker-temp/cache-v2 --vod-id 2951901903 --duration-seconds 2866
```

単独入力には `--sources chat` または `--sources audio` を付ける。`auto` のオフライン実行には両方の完了記録が必要。出力は `cache-v2/<vodId>/result/highlights.json`。比較用に残したい場合は [解析 CLI](../../tools/highlight-analyzer/README.md) で出力先を分ける。

## 通常実行と公開

**以下のコマンドは設定されたローカル出力と、設定済みの場合は R2 を更新する。** 実行前に対象と保存先を確認する。検証には上記のプレビューを使う。

| コマンド | 動作 |
| --- | --- |
| `pnpm --filter api highlight:worker` | サーバー用の1回実行。新しい未処理を優先し最大1件。未処理がなければ正常終了 |
| `pnpm --filter api highlight:worker:prod` | ビルド済みの同モード。`apps/api` で `node dist/highlight-worker.js --mode=server` に相当 |
| `pnpm --filter api highlight:analyze-missing-all` | 解析済みを除く全件を新しい順に逐次処理 |
| `pnpm --filter api highlight:reanalyze-all -- --vod-id 2951901903` | 現在の一覧にある指定の1件を再処理。結果を上書きし得る |
| `pnpm --filter api highlight:reanalyze-all` | 既存の解析結果を含めて全件再処理。ローカルの2モードでは `--max-vods N` で件数を制限可能 |

ルートの `archive:worker`、`archive:analyze`、`archive:reanalyze` は従来の呼び出し先を維持。Windows 用 `scripts/analyze-missing-archives.ps1` には Discord 投稿とブラウザー起動があり、今回の検証では実行していない。既存変更では `TEMP` と `TMP` が F ドライブを参照する。V2 本体の保存先は `HIGHLIGHT_WORKER_TEMP_DIR` で別に指定する。通知スクリプトが見る公開用ディレクトリも、出力先を変えた場合は整合を確認する。

### 自動解析のDiscord通知

- 本番の基本解析が新しい配信の見どころを公開したときだけ、見どころへのリンクを1件投稿する。補足解析、プレビュー、手動実行、既存の公開結果の更新では投稿しない。
- 有効にするには VPS の非公開設定 `/etc/streamer-portal/highlight.env` に既存の `DISCORD_ARCHIVE_ANALYSIS_WEBHOOK_URL` を移す。空欄なら投稿しない。同じ配信を旧Windowsバッチと両方で通知しないよう、切替後は旧バッチの通知設定を外す。
- 送信結果は `journalctl -u streamer-highlight.service` の `[Archive Discord]` 行で確認する。Webhook値はログに出さない。送信開始を状態DBに記録してから投稿し、結果が不明でも自動で再送しない。失敗しても公開済みの解析は成功のままなので、Discord側の投稿有無と設定を確認する。


## 設定と上限

`apps/api/.env.example` も参照。環境変数の変更は次回起動から反映。単独の Python 実行ではシェルに設定する。

| 変数 | 既定 | 意味 |
| --- | ---: | --- |
| `HIGHLIGHT_ANALYZER_PYTHON` | OS 別の .venv | 未作成なら Windows は `py`、Linux は `python3` |
| `TWITCH_DOWNLOADER_CLI`、`FFMPEG_PATH`、`FFPROBE_PATH` | PATH | CLI はチャット・補助チャプター用。実行ファイルは絶対パスを推奨 |
| `HIGHLIGHT_WORKER_TEMP_DIR` | `tools/highlight-worker-temp` | キャッシュ・ロック・SQLite・プレビュー。書込み可能な単一ホストの永続ディスク |
| `HIGHLIGHT_ANALYSIS_DIR` | `tools/highlight-analyzer/output` | 公開するローカル結果。API とワーカーで合わせる |
| `HIGHLIGHT_SOURCES` | `auto` | `auto`、`audio`、`chat`。意図的に片方だけを使う場合はその名前を明示 |
| `HIGHLIGHT_THUMBNAILS` | 有効 | `false` で新しい画像の生成を止める。既存画像は維持 |
| `HIGHLIGHT_FETCH_WORKERS` | 1 | 1 または 2。2 では音声とチャットだけを並行取得 |
| `HIGHLIGHT_CHAT_THREADS` | 1 | 1〜4。チャット CLI に渡し、`DOTNET_PROCESSOR_COUNT` にも使用 |
| `HIGHLIGHT_FFMPEG_THREADS` | 1 | PCM 抽出の入力スレッド数。フィルターと画像生成は1、BLAS と OpenMP もワーカーで1に固定 |
| `HIGHLIGHT_DECODE_SINGLE_CPU` | 無効 | `true` で、Linux の1スレッド復号時に許可済みの1論理 CPU へ一時限定。全体の CPUQuota は別に必要。導入例のみ有効 |
| `HIGHLIGHT_EVENT_MODEL` | なし | 任意の高度解析で [音声分類](listening.md)を使う場合だけ、検査したローカルモデルを絶対パスで指定 |
| `HIGHLIGHT_MAX_SAMPLES` | 172800 | 既定1秒間隔で48時間相当。上限を超える長さではサンプル間隔の調整を検討。通信量の上限は独立 |
| `HIGHLIGHT_CACHE_DAYS` | 7 | 1〜90。最終利用からの保持日数 |
| `HIGHLIGHT_CACHE_MIB` | 4096 | 64〜102400。V2 所有キャッシュの合計予算 |
| `HIGHLIGHT_MIN_FREE_MIB` | 1024 | 32〜102400。残す空き容量 |
| `HIGHLIGHT_AUDIO_MIB` | 2048 | 1〜8192。音声プレイリスト・断片の受信予算 |
| `HIGHLIGHT_CHAT_MIB` | 64 | 1〜1024。チャット作業領域はこの値と総予算の 1/4 の小さい方 |
| `HIGHLIGHT_THUMBNAIL_MIB` | 64 | 1〜1024。1回の映像プレイリスト・断片の受信予算 |
| `HIGHLIGHT_RETRIES` | 1 | 0〜3。初回失敗後の追加回数。HLS の 403、404、429 とリダイレクトは再試行しない |
| `HIGHLIGHT_CHAT_TIMEOUT_SECONDS` | 600 | 5〜3600。CLI のチャット取得1試行。チャプター補完は30秒 |
| `HIGHLIGHT_MEDIA_TIMEOUT_SECONDS` | 3600 | 5〜21600。HLS の取得。各リクエストは残り時間と20秒の小さい方 |
| `HIGHLIGHT_FFMPEG_TIMEOUT_SECONDS` | 1800 | 音声デコード全体の制限。ffprobe は30秒 |
| `HIGHLIGHT_PIPELINE_TIMEOUT_SECONDS` | 7200 | 5〜86400。Node.js が起動する Python 処理1回の上限。画像工程はさらに最大300秒 |
| `HIGHLIGHT_WORKER_LOCK_MAX_AGE_HOURS` | 12 | PID が判定不能な旧ロックの期限。生存 PID は回収しない |
| `HIGHLIGHT_DELETE_OBSOLETE` | 無効 | `true` で通常実行時の一覧外削除を許可。R2 では VOD 接頭辞全体が対象。旧結果を保つ場合は未設定のままにする |

`HIGHLIGHT_VOD_QUALITY` は全編 MP4 の自動取得廃止により未使用。R2 の `R2_ENDPOINT`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_BUCKET` は4つすべて設定するか、すべて未設定にする。部分設定は通常実行時にエラー。R2 やアプリ認証の情報はワーカーが起動するメディア処理の環境変数へ引き継がない。

## 容量管理と復旧

- `cache-v2` の数字だけのディレクトリのうち、所有マーカーが ID と一致するものを対象とする。期限切れを削除し、容量不足時は古い順に退避対象を選んで削除する。処理対象のために結果等の余裕 16 MiB、チャット予算、音声は毎秒 28,000 B を目安に事前確認する。取得途中の音声は既存分を考慮。実際の受信も制限する。
- 期限は次回の通常実行、取得、解析または `archive_pipeline.py prune --cache-root <対象>` で検査する。専用常駐プロセスはない。実行を止めたままでは期限が来ても自動消去されない。オフライン再解析でも整理は行われる。必要な素材の保存先・期限は事前に確認する。
- TTL と総予算は旧 MP4、公開結果、プレビュー、任意の比較先、R2 には及ばない。取得上限は回線全体や OS のハードクォータではない。yt-dlp のメタデータや TLS、チャット API の応答バイト数は含まれず、CLI の一時容量は 0.2 秒ごとの監視で瞬間的な超過があり得る。ログ、プレビューと R2 の画像蓄積も別途監視する。
- 保存済み結果が読めないときは、保存先の権限、ファイル破損、VOD ID の不一致を確認する。既存の結果を保護したまま `--preview` で別の出力を検証できる。自動削除を明示的に許可した場合でも、R2 の対象接頭辞は全ページを確認してから削除する。ページ送りに失敗した場合、その VOD の削除は始めない。複数キー削除の一部が失敗した場合は警告になる。成功済みの部分を自動で復元する仕組みはない。
- 同じ作業領域では Node.js が SQLite の排他ロックと PID ファイル、Python が OS のファイルロックを使う。起動中なら重ねて処理しない。共有ストレージを使った複数ホストの排他は実装していない。別ホストで同じ保存先に向けて同時実行しない。
- 失敗した VOD は `progress.json`、ワーカーの終了ログ、`worker-v2.sqlite` の `jobs` で確認する。現行の基本ジョブは30/60/120/240分後に再試行し、5回失敗後に保留。新しい未処理を優先。配信長の変更やローカル実行はこの待ち時間に縛られない。失敗があればワーカーは終了コード1。個別の画像失敗は警告として続行する。
- 通信中断時は同じ ID と作業領域で再実行する。長尺なら検証済みの音声部分から再開。短尺で未完の音声やチャット途中のデータは再取得し、完了済みの別入力は保持する。期限切れ・非公開・権限不足はアクセスを繰り返さない。旧 MP4 など正当に保有する入力はオフラインで利用できる。
- 制限時間や停止指示の際は実行中のパイプラインを子プロセスごと停止する。公開開始前に停止を受けた場合は新たな JSON を保存しない。強制終了後の残存プロセスや送信済み PUT の成否は確認する。ロックファイルだけを消して起動しない。
- `thumbnails.json` と警告ログに不足があれば、同じ VOD のプレビュー、必要に応じた個別再処理で補完する。通常の解析済み判定は画像不足だけではやり直さない。公開を戻す場合に備え、既存 JSON と WebP のバージョンや退避先を公開前に確認する。

## ConoHa へ導入する前に

> 以下は第1工程のプレビュー単体の例。現在の定期実行は [配置と切り替え](deployment.md) と [設定例](../../deploy/highlight-v2/highlight.env.example) を使う。旧例の `/var/lib/streamer-highlight` と現行の `/var/lib/streamer-highlights` を混在させず、API とワーカーで同じ DB・結果先を指定する。

現在のサーバーの実メモリ、空きディスク、競馬アプリのピークや既存スケジューラーは未確認。リポジトリには worker の単発コマンドと Windows 用起動スクリプトがある。追跡対象の systemd unit、cron、配信終了トリガーや本番接続先は確認できず、ローカルでも対象のタスクは確認できなかった。サーバーで別途設定されている可能性がある。今回は本番サーバー操作、タイマー作成、デプロイを行っていない。

1. サーバーで既存の起動方法と実行ユーザー、`free -h`、`df -h`、`systemctl list-timers --all`、ワーカーと競馬アプリの同時負荷を確認する。空き容量や同居サービスのヘッドルームが不足する場合は実行を保留する。
2. 専用の非特権ユーザーと 0700 の作業領域を用意する。認証設定はソース外で管理。パッケージのインストールや Node.js のビルドと常時サービスのピークを重ねない。
3. 下記の例は検証用の開始値。`ExecStart` の ID を終了済みのものに差し替え、単発プレビューで試す。ディレクトリ、Node.js の所在、読み取る設定、Web サービスからの公開用 JSON の読取権限を実環境に合わせる。
4. `systemctl show` や `memory.events` でピーク、メモリ抑制、OOM、スワップ、ディスク待ちを確認。Web の応答時間、競馬アプリの処理遅延、1回当たりの通信量を実行前と照合する。VPS の実環境で .NET のチャット取得や最大 VOD のピークを別に検査する。
5. 読込・書込先と復旧手順を確認してから、承認された切替時だけ通常の `--mode=server` にする。既存の定期起動と重複させない。単発実行用ワーカーなので、無人運転には別途サーバー側の定期起動が必要。

```ini
[Service]
Type=oneshot
User=highlight
WorkingDirectory=/opt/streamer-portal/apps/api
EnvironmentFile=/etc/streamer-portal/highlight.env
StateDirectory=streamer-highlight
StateDirectoryMode=0700
UMask=0077
Environment=HIGHLIGHT_WORKER_TEMP_DIR=/var/lib/streamer-highlight/work
Environment=HIGHLIGHT_ANALYSIS_DIR=/var/lib/streamer-highlight/output
Environment=HIGHLIGHT_ANALYZER_PYTHON=/opt/streamer-portal/tools/highlight-analyzer/.venv/bin/python
Environment=HIGHLIGHT_FETCH_WORKERS=1
Environment=HIGHLIGHT_CHAT_THREADS=1
Environment=HIGHLIGHT_FFMPEG_THREADS=1
ExecStart=/usr/bin/node dist/highlight-worker.js --mode=server --preview 2951901903
CPUQuota=50%
Nice=15
MemoryHigh=384M
MemoryMax=512M
MemorySwapMax=0
IOWeight=20
KillMode=control-group
TimeoutStartSec=135min
```

`CPUQuota=50%` は論理1コアの半分相当。2 GB の VPS で同居サービスが常に安全という保証はない。メモリ・I/O の制御はホストの cgroup 構成にも依存する。通信用の上限を小さくすると長尺や画像の取得に失敗する場合がある。高画質 MP4 への自動切替はない。追加の有料サービスは必要としないが、既存の回線、ディスク、R2 の利用量は増減する。月額費用は実際の契約と計測した実行頻度を使って見積もる。
