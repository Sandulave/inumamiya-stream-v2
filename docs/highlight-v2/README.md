# いぬまみやのアーカイブ解析 V2

[PC・スマートフォンでの確認リストと、本番反映の前に確認すること](launch-check.md)

**今回の確認先**　[視聴・解析・運用の総合報告](service-report.md) ／ [手元で試験用の管理画面を開く](../../scripts/analytics-setup.md) ／ [利用状況の読み方](audience.md) ／ [アクセス分析の実測と試験](audience-validation.md)。管理画面のサンプルは実際の利用実績に含めない。

**導入を検討する**　[設定・バックアップ・復元と段階公開](service-operations.md) を先に確認する。今回のサーバー試験は Ubuntu の隔離環境。稼働中の ConoHa・Cloudflare には適用していない。

**見どころの文章と視聴画面を確認する**　[ローカルで開く・要約だけを更新する](viewer-stories.md) ／ [配信別の新旧比較、CPU・メモリ、再生確認、制約](viewer-validation.md)。工程 H〜L 以降の変更をまとめた。

公開終了前の Twitch アーカイブを単発ワーカーで解析する。必要な入力を保存し、音声とコメントから見どころ・再生区間・説明・グラフを先に公開する。任意のローカル音声認識は後から反映できる。検索と管理は同一ホスト上の API と SQLite を使う。自宅 PC の定期起動は不要な設計。**実際の VPS と R2 への本番導入・検証は未実施**。

|目的|資料|
|---|---|
|到達点・評価範囲を確認する|[最終報告と操作手順](release-report.md)、[完了条件24項目](completion.md)、[総合試験と性能](final-results.md)、[作業記録](progress.md)|
|ローカルで試す|[見どころ・再生・検索](viewer-stories.md)、[管理画面・人の評価](admin.md)|
|見どころから視聴につながったか確認する|[アクセス分析・評価条件](audience.md)、[端末・集計・負荷検証](audience-validation.md)|
|導入を判断する|[統合手順](service-operations.md)、[構成と保存](architecture.md)、[移行・バックアップ・ロールバック](deployment.md)、[権限と保存方針](security.md)|
|仕組みを調べる|[チャット](chat-analysis.md)、[音声](audio-analysis.md)、[得点と区間](scoring.md)、[精度評価](evaluation.md)、[試聴と音声分類](listening.md)|
|内容や発言を扱う|[文字起こし](transcription.md)、[見出しと話題](semantic-analysis.md)、[横断検索](search.md)|
|変更の順序を知る|[A〜L の工程](roadmap.md)、[第1工程との互換性](data.md)|

ワーカーの既定は `v2`。第1工程の `classic` と同じ入力・特徴量の再利用方針を保ち、検出規則や順位は更新した。単体 `analyze.py` は既存呼び出し向けに `classic` が既定。公開前プレビューで同じ入力を比較できる。旧形式を強制移行したり、過去分を一括再解析したりする必要はない。

## 第1工程の基準と参照先

以下は `4ac03fb6` を調査の基準にした第1工程の記録。表中の V2 は当時の `2.0.0`。現在の挙動と実測は上の資料を優先する。

| 参照先 | 主な内容 |
| --- | --- |
| [操作と運用](operations.md) | Windows / Linux の準備、公開しない確認、リソース上限、障害からの復旧、VPS 導入前の確認 |
| [解析とキャッシュの契約](data.md) | 保存先、欠損とゼロの意味、バージョン管理、再利用条件、公開前検証 |
| [取得方式の比較](media.md) | Twitch 実測、30 秒の同区間比較、通信量、時刻、サムネイル |
| [解析性能と結果の比較](benchmarks.md) | 旧版と V2 の同一入力比較、長尺、CPU、RSS、ディスク、検出への影響 |
| [結合試験と残課題](verification.md) | 公開前プレビューの全体計測、異常系、画面回帰、第1工程の到達点と未検証範囲 |
| [Linux 試験](linux.md) | Ubuntu 24.04 の実行環境、CPU とメモリ制限下の結果 |
| [作業記録](progress.md) | 中断時の再開用記録 |

## 第1工程の結果

| 項目 | 確認結果 |
| --- | --- |
| 保存済み入力の解析 | 47分46秒の配信で旧版 224.956 秒、V2 は同じ MP4 で 6.170 秒、音声専用で 2.473 秒、特徴量再利用で 0.339 秒。通信・画像・公開は含まない |
| 通信 | 同じ先頭30秒の TS 断片を比較し、映像付き 22,484,800 B から音声 809,716 B へ 96.4% 減少。旧版の全編通信量は未計測 |
| 既存表示 | 2本、計 48 件の候補の順序・時刻・再生開始は一致。補助ランキング、場面転換の減点や末尾の端数に差がある |
| 低資源での動作 | Ubuntu で 1 コアの 50%、メモリ上限 512 MiB の制限を適用し、実取得からの約1時間分と保存済みの12時間超を確認。ConoHa 実機での同居負荷は未検証 |
| 回帰試験 | Python 各 100 件（Windows と Ubuntu）、API 単体 210 件、結合 10 件が成功。Chromium と WebKit で視聴ページを確認。配信プレイヤーは模擬 |

最初の確認には `pnpm --filter api highlight:worker -- --preview 2951901903 --dry-run` を使う。VOD が一覧から消えた場合は、現在公開されている終了済みの ID に置き換える。`--preview` を付けたまま `--dry-run` だけを外すと、ローカルに検証用結果を生成できる。[公開先との分離と注意点](operations.md) を参照。

## 従来の処理と変更理由

1. `apps/api/src/highlight-worker.ts` のコマンドから NestJS ワーカーを起動。TwitchService が Helix で `inumamiya` の全ページのアーカイブと配信中 ID を取得する。旧版には公開済み一覧との差分を自動削除する経路があった。V2 は既定で差分を報告するだけにし、検証専用の `--preview` では公開先への照会も省く。
2. 旧版は TwitchDownloaderCLI の `videodownload` で MP4 を丸ごと保存してから `chatdownload` で JSON を取得した。片方の失敗で再取得が発生し得た。成功時の作業領域削除で、採点の変更にもメディアが必要になっていた。V2 は入力別に検証・保存する。
3. 旧版の OpenCV は毎秒シークして画面上のチャット欄の画素差を計算した。2,866 秒の例で旧解析時間の **97.51%** を占めた。画面の切り替えにも反応するため、実際の発言時刻・件数を優先した。音声のデコードと時刻付きコメントの集計に ROI、OpenCV、matplotlib は不要になった。
4. 公開画面は `momentCandidates` を使う。旧版の画素差は補助ランキング、場面転換フラグ、イベント減点を経て、同点の代表時刻にも影響し得た。V2 はその減点を中止した。比較した 2 本では候補 48 件の時刻と順序を維持した。補助ランキングや端数区間まで完全に同じではない。細部は [比較表](benchmarks.md) 参照。
5. 従来は Python が出した CSV を Node が再度全行読み、表示用に縮約した。PNG は公開ページに使っていなかった。V2 ワーカーは同じ時間区間とピーク選択規則でグラフを直接 JSON 化する。手元の検査用 CSV と旧形式の読込経路は残した。
6. 旧版は MP4 から候補のたびに FFmpeg を起動し、画像生成失敗が公開を止めた。V2 は既存の整数秒 WebP を再利用し、不足時刻を映像の断片単位でまとめて取得する。チャプターもチャット JSON 内のメタデータを優先し、必要な時だけ CLI の `info` を呼ぶ。

## 第1工程の実行経路

| 順 | 実装 | 入力と出力 |
| --- | --- | --- |
| 1 | [コマンド](../../apps/api/src/highlight-worker.ts) / [対象選択](../../apps/api/src/highlights/highlight-worker.service.ts) / [状態](../../apps/api/src/highlights/highlight-worker-state.ts) | 引数検査、排他、終了済み VOD の選択、公開済みの長さ検査、失敗の再試行時刻を管理。VOD は常に1件ずつ |
| 2 | [パイプライン](../../tools/highlight-analyzer/archive_pipeline.py) / [キャッシュ](../../tools/highlight-analyzer/archive_cache.py) | 入力が再利用可能かを個別に判定。今回必要な通信・一時ディスクの予算を確保 |
| 3 | [メディア取得](../../tools/highlight-analyzer/media_fetch.py) / [音声の再開](../../tools/highlight-analyzer/audio_checkpoint.py) | yt-dlp が形式を解決。終了確認と長さ検査後、音声専用 HLS だけを FFmpeg に渡して AAC を保存。実コメントは TwitchDownloaderCLI で取得 |
| 4 | [特徴量](../../tools/highlight-analyzer/features.py) / [音声](../../tools/highlight-analyzer/audio_analysis.py) / [チャット](../../tools/highlight-analyzer/chat_json.py) | 既定の1秒ごとに RMS 音量と発言件数を抽出。入力別バージョンとハッシュで再利用 |
| 5 | [採点](../../tools/highlight-analyzer/scoring.py) / [解析統括](../../tools/highlight-analyzer/analyze.py) / [表示用集計](../../tools/highlight-analyzer/visualization.py) | 移動窓の差分計算、音声とチャットの局所ピークを統合。候補、統計、最大 1,800 点のグラフを生成。解析処理から外部通信は行わない |
| 6 | [公開前検査](../../apps/api/src/highlights/highlight-worker.validation.ts) / [チャプター](../../apps/api/src/highlights/highlight-chapters.service.ts) / [保存](../../apps/api/src/highlights/highlight-storage.service.ts) | ID、範囲、グラフ、入力状態を検証。チャプター・任意の画像を補い、結果 JSON を最後に保存 |
| 7 | [表示 API](../../apps/api/src/highlights/highlights.service.ts) / [視聴ページ](../../apps/web/src/app) | 既存 JSON と V2 を共通で読み、星、クリップ、見どころ、グラフ、チャプター、画像を提供。従来の操作を維持 |

音声とチャットの取得並列数は既定 1。手元の高負荷試験用に 2 も選べる。小規模 VPS では、複数 VOD の並行処理や、ダウンロード中に PCM 特徴量まで生成する方法を採用しなかった。通信と非圧縮音声の処理を重ねると処理負荷の把握と障害時の再試行が難しくなる。圧縮音声を一度確定することで、採点の変更や抽出器の更新を通信なしで試せる。取得中のコンテナ変換と特徴量抽出時の PCM 読み出しは両方とも逐次処理する。

## 今後の確認

同意に基づく測定開始後の少数例の扱い、手動の正解区間と誤検出の収集、同居負荷と実端末の確認を優先する。最新の範囲は[総合報告](service-report.md)、以前の工程は[完了条件と未検証範囲](completion.md)を参照。
