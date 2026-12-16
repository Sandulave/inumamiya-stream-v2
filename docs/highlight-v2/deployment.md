# VPS 向けの実行構成と移行

## 運用設計

Ubuntu 24.04、メモリ約 2GB、ディスク約 98GB、Nginx と別サービスの同居を前提にした**未導入の例**。[設定ファイル](../../deploy/highlight-v2/)のパスとユーザーは仮定。実機へ接続していない。常駐ポーリングは待機中にもメモリが必要で、外部キューは復旧対象と管理コストが増える。cron と比較して CPU・メモリ制限、同一サービスの排他、再起動後の取りこぼし対策、ログをまとめて扱える systemd のタイマーと単発サービスを選んだ。

- `--scheduled` はサーバーモード限定。UTC の毎時 0/10/20/30/40/50 分に実行する例。`Persistent=true`。管理表示の予定はこの例の壁時計から求めた目安。実際のタイマー稼働はホストで確認する。単発最大1件、起動中は待機。別プロセスとの競合も SQLite の専用リースと旧 PID ファイルで防ぐ。異常終了後、再起動を Linux のブート ID と PID で判別する。
- 1分負荷÷使用可能論理 CPU 数が 0.8 超、MemAvailable 640 MiB 未満、空き 1 GiB 未満、管理者による停止、Twitch 指定待機中は次回へ。`Nice=15`、`CPUQuota=50%`、`MemoryHigh=384M`、`MemoryMax=512M`、`MemorySwapMax=0`。デフォルトで同時取得1、FFmpeg と BLAS は各1。メディアと画像には時間・容量上限あり。[取得仕様](media.md)と[前工程の操作説明](operations.md)も参照。キャッシュ 7 日 / 4096 MiB。既存の CPU 負荷や競合時の余裕を確認してから調整する。
- 全ページと配信中 ID の取得に成功してから同期。終了推定日時から240秒以上経過し、長さが複数回の観測で240秒以上変わらず、ライブ対象外のものに限定。未確定、途中終了した HLS、別 ID のチャット、不完全な解析は止める。公開直前にも同一 VOD の配信者・長さ・ライブ状態を再確認する。申請、管理優先度、未処理、公開日の順。期限対策に準備に進んだ定期の新規基本処理4回ごとに、同じ優先順の中で古いものを先に選ぶ。対象なし、プレビュー、高度解析、明示の再解析・再試行は数えない。正確な削除日時は推定しない。
- HTTP 401 はアプリトークンを再発行して1回だけ再送。429 は [Twitch のレート制限](https://dev.twitch.tv/docs/api/guide/)に従いリセット時刻等を保存。通信障害で同期自体が失敗したら前の一覧を保持して次回再試行する。個別ジョブ失敗は30/60/120/240分後とし、合計5失敗で保留。長さが変わった場合と明示再試行は別。中断した処理は次回に失敗として一度だけ計上。後続 VOD の処理を妨げない。
- 通常は音声とチャットを取得する。音声形式なしならチャットのみ、定期ジョブで2回以上失敗後にチャット取得ツールが失敗したら検証済み音声のみも許可する。両方なし、破損データ、ディスク不足では公開しない。旧結果の信号を減らす上書きは拒否。画像・チャプターは任意。定期実行では `HIGHLIGHT_DELETE_OBSOLETE` に関係なく期限切れ結果を自動削除しない。
- SQLite は既存 `worker-v2.sqlite` の `jobs` を残し追加テーブルを作成する。WAL とリース用 `.guard` を同じローカル領域に置く。別ホスト間の排他には使わない。`runs` は直近4320回。メモリとCPUは専用 cgroup が読めた場合のみ記録する。最終記録時点の値で終了後の最大値とは異なる。転送量は取得器が計測した範囲に限定し、チャットのファイルサイズと区別する。

### 中断・再試行と外部更新

- 同じ作業領域に対する定期実行が重なった場合は `worker_busy` として次回へ。実行中の記録や進捗を上書きしない。手動 CLI の重複は異常終了。親だけが終了し Python がキャッシュを使っている場合は `cache_busy` で次回へ回す。これらは個別の失敗回数を消費しない。
- 基本の画面上の再解析・再試行には `confirmPublish` と詳細で表示した `snapshot` を送る。対象が未公開なら null。予約時点で版を再照合し、時刻・長さ・ETag・基本スナップショットを `controls` の `writeBase:<id>` に固定する。更新競合、以前の予約形式などで確認情報がない場合は R2 に書き込まない。保存直後の未判明の ETag は、承認済みの版を再度読み出して一致した場合に限り補う。再度変われば停止する。
- `publication_conflict` の場合は書込予約を解除し、競合した配信を保留する。別の版を読めても自動上書きしない。次の在庫照会で新しい結果を確認して検索を更新し、必要なときだけ管理者が再度承認する。版・索引が確認できない場合は「配信の再索引を予約」を先に使う。定期実行では公開結果を削除して解決しない。
- 新しいオブジェクトの読込や索引更新に失敗した場合、前の検索結果は一時保留し、通常の制限付き再試行で再確認する。5回失敗して保留後も別の ETag を検出したときや再索引を依頼したときに読取だけで復旧できる。保留中の再照合失敗は30分後、さらに60分後の最大2回。再失敗時は次の変更か明示再索引を待つ。読み直した外部修正版の正常化と、競合していた書込の許可は別の扱い。参照元が古い間に FTS だけを再構築しても解決しない。
- 保留と再確認の情報も DB とともに退避する。復元時はタイマーを停止したまま既存の依頼・公開原本・競合状態を点検する。初回の管理画面と API の切替は一緒に行う。新旧の混在で承認の版が一致しなければ再読込する。

## 代替 Linux 試験

Ubuntu 24.04 WSL2。`install -m 644` した一時コピーで `systemd-analyze verify --man=no` とカレンダーを確認。Windows マウント上の実行・書込権限警告を避ける。実際のタイマー登録は行わない。6秒間の負荷試験で論理1コアの 50.29%、nice 15、cpu.max 50000/100000、memory.high 402653184、memory.max 536870912、swap.max 0、cpu.weight 10 を確認。io.weight は環境に無く効果未確認。制限下で40件の架空 VOD が全て失敗する試験では、初回確定待ちを含む46回で処理呼び出し40回、1.079秒、最終観測時ピーク 102,211,584 bytes。メディアと通信は代替。実素材の計測とは分ける。

## 導入前の確認

1. **本番の接続、変更、公開を個別に許可された後の手順**。以下は例であり、本番のユーザー・パス・余力・既存の自動起動方法は未確認。まず OS、実行中のサービス、CPU、通常時とピーク時の負荷・MemAvailable・swap・空き容量・inode・ディスク待ち・通信制限を記録する。競馬アプリとポータルの応答時間、エラー率を同じ時刻帯で比較できるようにする。片方でも悪化する場合は新規解析を止める。
2. API とワーカーは同じ永続ローカル領域・同じ所有者で運用する想定。API が別サーバー・使い捨ての実行環境なら共有 SQLite を直接使えない。既存 API の安全な配置を確認するまで導入しない。Nginx と別アプリのユーザー・サービス・ドメイン・ポート・データは流用しない。API、Web は既存のリリースと同じ方法で個別に切り替えられる状態を作る。
3. 現行のコード、依存ロック、ユニット、環境ファイルの保護されたコピーを保存。別のスケジューラー、手動バッチ、旧アップロード処理も含めて公開への書込元を把握する。移行時は該当する旧ワーカーだけ止め、完了・ロック解放を確認。DB・評価・編集・ローカル結果と、変更予定の R2 の JSON と画像を**元のバイト列・キー・ETag・時刻付きで非公開の別世代へ**退避し、読めることを確認する。スナップショット用の縮小 JSON でグラフや画像の原本は復元できない。
4. API には旧来の Twitch、R2、アクセス解析用の設定に加え、`HIGHLIGHT_WORKER_TEMP_DIR` と `HIGHLIGHT_ANALYSIS_DIR` をワーカーと同じ絶対パスで指定。R2 は同じバケットで API に読取、ワーカーに必要な読取・書込だけを与える。別設定の混在や R2 の部分設定を避ける。公開時は条件付き書込が有効なことを承認された隔離先で確認する。実際の権限や競合応答の確認はまだ行っていない。
5. Web は `ARCHIVE_API_URL`（サーバーからの API 基点）、`NEXT_PUBLIC_API_URL`（既存の公開経路）、`ANALYTICS_API_URL`、`ANALYTICS_SITE_ORIGIN`、サーバー専用 `ANALYTICS_API_TOKEN` と `ANALYTICS_SESSION_SECRET` を確認。API 側の `ANALYTICS_ADMIN_PASSWORD`、共有トークン、既存のアクセス解析の保存先を確認。秘密値は公開環境変数・リポジトリ・操作ログへ書かない。[権限の境界](security.md)を参照。

## DB の退避と移行

`worker-v2.sqlite` は管理・評価を含む。アクセス解析の DB は別。移行前にポータル API とワーカーの書込を止める。新規で DB がない場合、旧パスの見落としがないことを先に確認する。WAL 中の確定済み書込を含めるため [snapshot.py](../../deploy/highlight-v2/snapshot.py) を使う。Python 3.11 以上の標準ライブラリ、SQLite FTS5 対応と通常のハードリンクを作れるローカル FS を用意する。実行例は信頼できるサービス所有者で行う。空き容量を先に確認する。

```sh
cd /opt/streamer-portal
umask 077
state=/var/lib/streamer-highlights
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup="$state/before-$stamp"
python3 deploy/highlight-v2/snapshot.py "$state/work/worker-v2.sqlite" "$backup"
sha256sum "$backup/worker-v2.sqlite"
```

既存ディレクトリを指定した場合は拒否。新規ディレクトリにバックアップし、スキーマ、整合性、外部キーを検査後、最終ファイルを作る。出力された版、件数、SHA-256 を記録し、別障害領域にも非公開で保管する。異常終了時の `incomplete.sqlite` は復元に使わない。稼働中でも確定済みの単独 DB を複製できるが、R2 や別ファイルとの同時点は保証しない。

- 最初の API 利用またはワーカー起動で `user_version` を確認する。旧 `jobs` を維持してバージョン1で運用表、2で補足、3で履歴・評価・索引を段階的に追加。各段階でトランザクションを使用し、将来版を拒否する。FTS5 の作成失敗時は通常表検索を使う。
- 隔離した Ubuntu で旧版1行から3へ移行し、評価・編集・FTS を追加して稼働中の WAL から退避。未確定の変更は入らず、旧版と新版を別ディレクトリへ復元できた。前後それぞれの SHA-256 が一致。`integrity_check` は ok、`foreign_key_check` は空、FTS と編集値を確認した。Windows と Ubuntu で復元・既存先・不正 DB 等の4試験も実施。実バックアップと本番の復元所要時間は未計測。

### SQLite の実行環境と復元候補の確認

API とワーカーが使う **実際の Node バイナリそれぞれ** で、プロジェクト直下から [検査コマンド](../../scripts/check-archive-db.cjs)を実行する。コマンドライン版 SQLite の版とは別。引数なしではメモリ内で SQLite の版と3文字検索のサポートを検査する。ファイルを渡したときは新しい読み取り専用接続で検査する。実行する場面は運用開始前、復元試験、異常の調査。公開リクエストやタイマーごとには実行しない。

```sh
node scripts/check-archive-db.cjs
node scripts/check-archive-db.cjs "$backup/worker-v2.sqlite"
```

- [SQLite 公式の WAL リセットに関する説明](https://sqlite.org/wal.html#the_wal_reset_bug)に従い、複数の書き手やチェックポイント処理を用いる前に修正を含む版を使う。公表の版は 3.51.3 以降、3.50.7 および 3.44.6 への移植。`walFixByVersion` は版番号だけの目安で、配布元独自の修正は判別しない。`false` なら配布元に修正の収録を確認するか、更新した環境で試す。手元の Node 24.12.0 は SQLite 3.50.4。[Node 24.24.0](https://nodejs.org/en/blog/release/v24.24.0) の公式 Windows・Linux x64 では実測3.54.1。今回は確認用ディレクトリだけに配置した。
- `trigram` は現在のランタイムの対応状況。`database` はファイル指定時だけ検査し、現行スキーマ3、必要な表、物理整合性、外部キー、基本結果の参照先と文書数、索引の行と本文の対応を確認する。`fts=fallback` は通常表を走査する設定で、`matches=null`。本番移行前データが旧スキーマの場合は異常扱いのまま投入せず、隔離コピーで対象版への移行を検査する。終了値1または `database.ok=false` なら切替を保留する。DB の検査では R2 との一致や会話内容の正しさまでは分からない。
- WAL の読取には同じディレクトリでの補助ファイル作成が必要な場合がある。単独で退避した `snapshot.py` の出力か、その隔離コピーを優先する。稼働中の `.sqlite` だけを抜き出して判定しない。新しい接続で確認しても不一致なら、タイマーと書込みを止めて保全し[復旧手順](#ロールバック)へ進む。古い接続の `quick_check` が警告しただけで再構築や削除をしない。[再現の記録](search.md)も確認する。

## 準備と切り替え

[設定一式](../../deploy/highlight-v2/)の `/opt/streamer-portal`、`/usr/bin/node`、ユーザー `streamer-portal` は実環境と合わせる。Node 24.24.0、pnpm 10.26、Python 3.12 での構成例。実行ファイルや依存は隔離したビルド用ディレクトリで準備する。2 GB の共有サーバー上で稼働中のサービスと同時にビルドしない。別 OS や別 CPU のネイティブ依存を丸ごと移さない。

```sh
pnpm install --frozen-lockfile
pnpm --filter api build
pnpm --filter web build
python3 -m venv tools/highlight-analyzer/.venv
tools/highlight-analyzer/.venv/bin/python -m pip install -r tools/highlight-analyzer/requirements.txt
node scripts/check-archive-db.cjs
node --test scripts/check-archive-db.test.cjs
test -r apps/api/dist/highlights/archive-search.worker.js
ffmpeg -version
ffprobe -version
TwitchDownloaderCLI --version
```

`pnpm-workspace.yaml`、`apps/api/dist` と解決できる依存、`tools/highlight-analyzer` の Python コードと設定を同じツリーに含める。`config.json` は既存値を確認し、必要なら例から作成。サービスアカウントから読める配置にする。`ProtectHome=true` のためホーム以下の Node、モデル、ツールは使わない。TwitchDownloaderCLI の実行権と依存、FFmpeg の AAC・WebP 対応を確認する。`highlight.env.example` を参考にリポジトリ外の `/etc/streamer-portal/highlight.env` を新規作成し root 所有0600にする。設定例で既存ファイルを上書きしない。

1. 公開に触れない予行は新しい空の作業先とローカル結果先にする。対象 VOD は実行時点で公開中・終了済みのもの。サービスの制限を適用した一時構成で `WorkingDirectory` と同じ `apps/api` から `node dist/highlight-worker.js --mode=server --preview <ID> --dry-run`、次に `--dry-run` だけ外して実行。後者は実際に入力を取得する。`preview-v2` の ID、秒数、画像、章、入力、上位項目を確認。`--dry-run` 単独は通常の保存先を読む。両モードでロックと DB が作られ得るので退避を先に済ませる。
2. API と Web を切替後、管理者セッションと旧データの表示を確認。連続検索中に別の状態照会を行い、検索用スレッドの起動時と終了後のメモリ、応答時間を確認。余力がなければ API の `HIGHLIGHT_SEARCH_INLINE=true` で[同期方式に戻す](search.md)。旧構成の予約処理を止めたまま、下記の例でまずユニットの構文とタイマーを確認。実行するのは許可後のみ。`install` は同名の既存定義を置換するため、内容とバックアップを事前確認する。

```sh
cd /opt/streamer-portal/deploy/highlight-v2
systemd-analyze verify --man=no ./*.service ./*.timer
systemd-analyze calendar '*-*-* *:00/10:00 UTC'
sudo install -m 0644 streamer-highlight.service streamer-highlight.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start streamer-highlight.service
sudo journalctl -u streamer-highlight.service -n 80 --no-pager
sudo systemctl show streamer-highlight.service -p Result -p CPUUsageNSec -p MemoryPeak
```

3. **最初の start から公開書込の可能性がある。** 初回同期で安定待ちのときは240秒以上離れた次回の確認を待つ。1本が正常に処理され、公開先、重複、既存ページ、負荷、API、タイマーの時刻とログに問題がなければ `sudo systemctl enable --now streamer-highlight.timer`。`systemctl list-timers --all 'streamer-highlight*'` と管理画面で次回も確認。まず基本だけで通常のピーク時間帯と長尺1本以上を観測する。欠損分の一括再解析や自動削除は有効にしない。
4. 例の `HIGHLIGHT_R2_INVENTORY_SECONDS=3600` は未処理・要求がなく、全件の確認済み ETag、同一の配信一覧・長さ・題名・設定と正常な索引を確認できた定期起動だけで一覧を再利用する。Helix の照会は継続。変更、失敗、明示操作では再照会。R2 側だけの外部変更が分かるまで最大設定間隔と待機分かかり得る。並行する外部書込がある場合は既定600秒のまま運用する。
5. 高度処理は初期無効。許可と余力があれば [認識モデル](transcription.md) を確認してワーカー・API の両方に `HIGHLIGHT_ADVANCED_ALLOWED=true`、CLI、モデル、SHA-256 を設定。ワーカー用の例では `Nice=17`、CPU 35%、MemoryHigh 512 MiB、Max 640 MiB、swap 0、空き 1,024 MiB 以上。`streamer-highlight-advanced.service` と `.timer` を上記同様に配置・再読込し、管理画面で有効化して1件試す。基本処理と排他で、30分以内の同期と待ちの解消が必要。タイマーは UTC 毎時05分・35分。最大20分、3失敗で保留。`HIGHLIGHT_SPEECH_SEARCH` は API 側での独立した許可。発言検索の公開判断を先に行う。
6. 解析待ちの増加、連続失敗、容量不足、競馬アプリや視聴 API の遅延、OOM、公開キーの不一致を監視する。異常時はまず高度処理を停止、必要なら基本も停止し、既存結果を保持する。原因確認なしに上限を引き上げない。

### 復号負荷と任意の分類を確認する

- `HIGHLIGHT_DECODE_SINGLE_CPU=true` は Linux 用の例で有効。`HIGHLIGHT_FFMPEG_THREADS=1` かつ複数の CPU を利用可能な場合だけ、呼び出したスレッドと FFmpeg を継承した集合内の1つに割り当て、復号後に戻す。CPU予約や占有はしない。Windows、単一 CPU、変更不可ならそのまま動く。許可された CPU と同居プロセスの負荷を確認し、サービス開始前に同じ保存入力で有無の両方を測る。逆効果なら設定を外す。タイマーと API 全体に固定の CPU 番号を指定しない。
- [音声分類の実測と配布元](listening.md)を参照。これは追加の処理。先に日本語認識だけで起動し、安定後に別の仮想環境で `ai-edge-litert==2.4.1` の互換性を点検する。基本ワーカーと同じ Python パッケージに追加して試験し、対象の `HIGHLIGHT_ANALYZER_PYTHON` を確認。モデルはワーカーから読める公開外の絶対パス、サイズ4,126,810 B、SHA-256 は `4d8b4a53282dc83ef04e3e7dbc4fbc98082e34e44ed798e16c3a0cdd4c584faf`。合致前に有効にしない。`HIGHLIGHT_EVENT_MODEL` を追加してからテスト用の保存入力で再利用まで確認する。モデルの自動取得なし。最長15時間まで。処理時間とメモリは文字起こしだけの値を使わない。
- 負荷や判定に問題があれば次の起動前に `HIGHLIGHT_EVENT_MODEL` を外す。失敗時は `unavailable`、上限超過は `over_budget`。単に設定を外しても、保存済み補足を一括削除したり再生成したりはしない。公開前に表示内容を確認して対象ごとに更新する。処理全体を止める場合は下記へ。

## ロールバック

1. 管理者の一時停止に加え、導入済みのタイマーのみ `sudo systemctl disable --now streamer-highlight.timer`、高度版も導入済みなら同様に停止。タイマー停止だけでは実行中のサービスは続く。終了を待つか、必要時だけ `sudo systemctl stop streamer-highlight.service` および高度版で子を含め停止する。状態・ロック・処理済みキーを確認し、ポータル API の書込を止める。競馬アプリやホスト全体は再起動しない。
2. 新版 DB も別の空きディレクトリへ `snapshot.py` で退避する。新版にしかない評価・修正・実行記録を捨てない。前版 DB が必要な場合は下記のように空の作業ルートへ復元し、件数・ハッシュを照合する。古い WAL、SHM、guard、PID ファイルと混ぜない。スキーマを手作業で巻き戻さない。

```sh
restore="$state/restored-$(date -u +%Y%m%dT%H%M%SZ)"
python3 deploy/highlight-v2/snapshot.py "$backup/worker-v2.sqlite" "$restore"
sha256sum "$restore/worker-v2.sqlite"
```

3. 上記コマンドはリポジトリルートで、`state` と `backup` を退避時の値に合わせて実行する。必要なら API とワーカーの `HIGHLIGHT_WORKER_TEMP_DIR` を復元先にそろえる。DB と独立したキャッシュは空から再生成できる。旧版に DB がなかった場合は退避した旧構成に戻す。
4. まず表示だけの問題なら新規処理を止め、保存済みの結果を読める API・Web の組へ戻す。必要な場合に限って、公開済みの差分を退避リストと照合し、第三者の変更が入ったキーは止めて確認する。許可済みの対象だけ原本から条件付きで復元し、公開先とローカルをそろえる。新規キーの一括削除や `highlight:r2-upload` による全件上書きは行わない。`HIGHLIGHT_ALGORITHM=classic` は次の計算の切替であり、公開済みデータの復元機能ではない。
5. 以前の設定・実行定義・コードを復元。認証、旧形式、星・視聴、画像、API、公開状態、他サービスの応答を確認し、必要な既存ジョブだけを再開。条件付き R2 復元、実機でのサービス切替と同居負荷の確認は未実施。
