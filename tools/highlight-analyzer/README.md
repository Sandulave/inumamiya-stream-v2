# Twitch アーカイブ解析エンジン V2

手元の音声と TwitchDownloader の時刻付き Chat JSON から、音量変化、チャット反応、候補時刻、タイムラインを出力する。音声だけ、チャットだけでも動く。既存の音声付き MP4 も読み込める。画像の全編解析、ROI の選択、OpenCV、matplotlib、GPU は不要。

- [構成と設計判断](../../docs/highlight-v2/README.md)
- [現行の保存と再計算](../../docs/highlight-v2/architecture.md)、[スコア・再生開始と終了](../../docs/highlight-v2/scoring.md)、[旧形式](../../docs/highlight-v2/data.md)
- [単体操作・環境変数](../../docs/highlight-v2/operations.md)、[定期実行と本番導入前の確認](../../docs/highlight-v2/deployment.md)
- [総合実測](../../docs/highlight-v2/final-results.md)、[精度評価](../../docs/highlight-v2/evaluation.md)、[文字起こし](../../docs/highlight-v2/transcription.md)

## 準備

ここでの実行場所は `tools/highlight-analyzer`。Python 3.11 以上で仮想環境を作り、`python -m pip install -r requirements.txt` を実行する。FFmpeg と ffprobe は PATH または `FFMPEG_PATH`、`FFPROBE_PATH` で指定。取得時は yt-dlp と TwitchDownloaderCLI を使う。ローカル解析の `analyze.py` は Twitch に接続しない。

`config.json` がなければ標準値を使う。編集する場合は `config.example.json` がひな型。旧設定の `chat_roi` は無視される。必要な場合だけ新しい設定ファイルを作り、既存の利用者設定を上書きしない。

## 保存済みデータからの解析

単体 `analyze.py` は互換性のため既定が `classic`、`archive_pipeline.py prepare` とワーカーは既定が `v2`。ワーカーで第1工程の挙動を使うには `HIGHLIGHT_ALGORITHM=classic` を指定する。

以下では入力が `input` 配下にあると仮定する。パス、ID、時間を実データに合わせる。`--output-dir` は解析ごとに出力先を分け、`--feature-dir` は同じ配信に対して共有する。

```sh
python analyze.py --algorithm v2 --input input/audio.m4a --chat-json input/chat.json --duration-seconds 2866 --vod-id 2951901903 --feature-dir ../highlight-worker-temp/lab/2951901903/features --output-dir ../highlight-worker-temp/lab/2951901903/v2 --worker
```

比較用の classic を異なる統合幅で実行する例。

```sh
python analyze.py --input input/audio.m4a --chat-json input/chat.json --duration-seconds 2866 --vod-id 2951901903 --feature-dir ../highlight-worker-temp/lab/2951901903/features --output-dir ../highlight-worker-temp/lab/2951901903/first --worker
python analyze.py --input input/audio.m4a --chat-json input/chat.json --duration-seconds 2866 --vod-id 2951901903 --feature-dir ../highlight-worker-temp/lab/2951901903/features --output-dir ../highlight-worker-temp/lab/2951901903/second --worker --merge-window 20
python compare_analysis.py ../highlight-worker-temp/lab/2951901903/first ../highlight-worker-temp/lab/2951901903/second
```

```sh
python analyze.py --input input/archive.mp4 --output-dir ../highlight-worker-temp/lab/audio
python analyze.py --chat-json input/chat.json --duration-seconds 2866 --vod-id 2951901903 --output-dir ../highlight-worker-temp/lab/chat
```

- `--duration-seconds` はチャット単独では必須。音声がある場合は省略すれば ffprobe で長さを取得する。ADTS AAC の推定時間は前後し得るため、長尺の `audio.aac` にはメタデータの長さを明示する。入力が実際より大幅に短い・長い場合は拒否する。このオプションだけで長い入力を切り出すことはできない。
- `--vod-offset` は配信途中から始まるローカル入力の開始秒数。配信全体のチャットをこの範囲に合わせる。`--sample-interval` の既定値は 1 秒。classic の `--baseline-window` と `--merge-window` は 30 秒。`--top` は比較用ランキングの件数。
- 出力は `highlights.json` と `timeline.csv`。`--worker` を指定すると CSV を省き、最大 1,800 点の `visualizationTimeline` を JSON に直接格納する。グラフ PNG は生成しない。指定先の既存出力は成功時に置き換わる。公開用の `<vodId>.json` は Node.js 側で作る。
- `analysis.sources` で欠損と正常なゼロを区別できる。v2 は1秒単位。`momentCandidates` に説明・分類・推奨再生開始・終了・独立した信号時刻・根拠を格納する。`rankScore` は表示順位用、`importance` は多様性調整前。`audioScore`、`chatScore` は発話らしさ、局所的な強さ、参加人数、反応などを使う指標。正解確率ではない。
- 以下は classic 専用。`audioScore` は有効な音量上昇、`chatScore` はイベント周辺の反応を配信内の最大値に対して 0〜100 に正規化した相対値。別配信と点数を直接比較しない。`audioRawScore` は音量スパイク、`chatRawScore` はイベントのチャット反応に対応。星への変換やクリップ照合は NestJS が行う。
- classic の `momentCandidates` は音声・チャット別の局所ピークを合流させ、近いピークをまとめたもの。代表時刻、再生開始時刻、信号ごとのピークや件数を含む。補助ランキングは `highlights`、`enhancedHighlights`、`eventHighlights`。画像由来の旧 CSV 項目は互換用の中立値。
- 入力の破損や長さの不一致はエラーになる。入力を意図的に使わない場合は該当の引数を省略する。

## 取得と再利用

`archive_pipeline.py` は R2 に書き込まない。通常は配信者・ライブ状態・アーカイブ長を確認する Node.js ワーカー経由で使う。下記は公開で終了済みの対象を手動確認したときの例。`acquire` は必要なら通信する。`prepare --offline` は検証済みキャッシュだけを使う。

```sh
python archive_pipeline.py acquire --cache-root ../highlight-worker-temp/lab/cache-v2 --vod-id 2951901903 --duration-seconds 2866
python archive_pipeline.py prepare --offline --cache-root ../highlight-worker-temp/lab/cache-v2 --vod-id 2951901903 --duration-seconds 2866
```

完了した入力は `<cache-root>/<vodId>`、採点結果はその `result/highlights.json`。`--sources audio` または `--sources chat` で使用する入力を指定できる。`thumbnails` は整数秒の `--timestamps` を必要とし、`prune` は管理対象の期限・容量を検査して不要分を削除する。自動の MP4 全編取得は行わない。

## テストと計測

```sh
python -m unittest discover -v
python -m pip install psutil
python benchmark.py --worker --algorithm v2 --input input/audio.m4a --chat-json input/chat.json --duration-seconds 2866 --vod-id 2951901903 --output-dir ../highlight-worker-temp/lab/measure-01
```

計測だけに psutil が必要。出力先は未作成のディレクトリを指定する。CPU はプロセスツリーの累積 CPU 時間を実時間で割った値で、論理1コアを 100% とする。RSS と作業領域は約 20 ミリ秒ごとの標本。旧版の計測、比較対象、通信を含む範囲と限界は [実測記録](../../docs/highlight-v2/benchmarks.md) と [結合試験](../../docs/highlight-v2/verification.md) 参照。
