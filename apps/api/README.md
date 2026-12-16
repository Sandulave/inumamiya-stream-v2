<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ pnpm install
```

## Compile and run the project

```bash
# development
$ pnpm run start

# watch mode
$ pnpm run start:dev

# production mode
$ pnpm run start:prod
```

## Run tests

```bash
# unit tests
$ pnpm run test

# e2e tests
$ pnpm run test:e2e

# test coverage
$ pnpm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ pnpm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).

# Highlight Worker V2

保存済みの結果から見どころの説明を更新する場合は [文章だけを更新する手順](../../docs/highlight-v2/viewer-stories.md#要約だけを更新する) と [計測の再実行](../../docs/highlight-v2/viewer-validation.md#手元で再現する) を参照。基本の再解析や動画の再取得は不要。

いぬまみやの終了済み VOD を対象に、音声専用 HLS と時刻付き Chat JSON で解析する。映像は必要な見どころ画像の区間だけを取得。[最新版の構成・検証](../../docs/highlight-v2/README.md) と [自動実行・移行・復旧](../../docs/highlight-v2/deployment.md) を参照。

## 公開しない動作確認

リポジトリのルートから実行する。番号は一覧に残っている終了済み VOD に合わせる。

```powershell
pnpm --filter api highlight:worker -- --preview 2951901903 --dry-run
pnpm --filter api highlight:worker -- --preview 2951901903
```

`--preview ID` は本番の R2 とローカル公開領域を使わず、`<HIGHLIGHT_WORKER_TEMP_DIR>/preview-v2` に保存する。既定の作業領域は `tools/highlight-worker-temp`。`--dry-run` を付けると確認だけ行う。プレビューを指定しない dry-run は解析済み判定のため通常の保存先も読み取る。

## 通常実行

**通常実行は公開用の JSON と画像を更新する。** Twitch の配信一覧、現在配信中の ID を確認し、処理対象を1本ずつ実行する。再解析に指定する VOD も現在の一覧にあるものに限る。

| コマンド | 対象 |
| --- | --- |
| `pnpm --filter api highlight:worker` | 手動の増分処理。未処理優先で最大1本 |
| `pnpm --filter api highlight:worker:prod` | `pnpm --filter api build` 後の同モード |
| `pnpm --filter api highlight:worker:prod -- --scheduled` | 自動運用向け。負荷と確定を確認して最大1本、同じホストで10分ごとに起動する例 |
| `pnpm --filter api highlight:worker:prod -- --scheduled --advanced` | 別途許可したローカル音声認識。基本処理優先 |
| `pnpm --filter api highlight:analyze-missing-all` | 解析済みを除く全件 |
| `pnpm --filter api highlight:reanalyze-all` | 既存結果のあるものを含む全件 |
| `pnpm --filter api highlight:reanalyze-all -- --vod-id 2951901903` | 指定の1件のみ |

全件用の2コマンドでは `--max-vods N` を指定できる。`--dry-run`、`--preview`、モードの綴り間違い、引数の重複はエラー。手動ワーカーの重複起動や VOD 処理失敗は終了コード1。定期ワーカーの排他競合は `worker_busy` または `cache_busy` で次回を待ち、失敗回数を増やさない。基本ジョブ失敗後は30、60、120、240分の待機を経て5回目の失敗で保留。自動削除は既定で無効。`HIGHLIGHT_DELETE_OBSOLETE=true` は手動の通常一覧同期で古い結果を削除し得る。`--scheduled` では削除しない。

## 保存と表示

`TWITCH_CLIENT_ID`、`TWITCH_CLIENT_SECRET`、TwitchDownloaderCLI、Python の仮想環境、FFmpeg が必要。`.env.example` は設定例。`TWITCH_DOWNLOADER_CLI`、`HIGHLIGHT_ANALYZER_PYTHON`、`FFMPEG_PATH` は実行ファイルの絶対パスを指定できる。

- ローカルは `HIGHLIGHT_ANALYSIS_DIR`（既定 `tools/highlight-analyzer/output`）の `<vodId>.json` と `<vodId>/thumbnails/<整数秒>.webp`。
- R2 を利用する場合は `R2_ENDPOINT`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_BUCKET` をすべて設定する。部分設定はエラー。private bucket 内のキーは従来の `highlights/<vodId>/result.json` と `highlights/<vodId>/thumbnails/<整数秒>.webp`。ブラウザーから R2 を直接参照しない。
- `GET /highlights/vods/:vodId/moments` は API 配下の画像パスを返す。クリップの状態は `clipStatus`（`pending` / `ready` / `partial` / `unavailable`）で区別する。`deferClips=1` はクリップ順・クリップの絞り込みを指定しない表示向けの短い待機方式。[表示と再照会](../../docs/highlight-v2/viewer.md)を参照。新形式は結果内の `thumbnailSeconds` を使い、旧形式は VOD 単位で画像一覧を取得する。画像がない場合は `thumbnailUrl` が null になる。`GET /highlights/vods/:vodId/thumbnails/:timestampSeconds` は WebP を返す。画像は代表時刻、再生には新形式の推奨開始または旧形式の約5秒前を使う。
- `GET /highlights/search`、`GET /highlights/vods/:vodId/status` と認証付きの `/analytics/highlights/*` は `HIGHLIGHT_WORKER_TEMP_DIR` の永続 SQLite を利用する。公開検索は初回に読み取り専用のスレッドを1つ起動し、60秒使わなければ終了する。関連する `dist/highlights/archive-search.worker.js` も一緒に配置する。メモリが不足する場合に限り API 側で `HIGHLIGHT_SEARCH_INLINE=true` に切り替えられる。[検索仕様](../../docs/highlight-v2/search.md) と [管理操作](../../docs/highlight-v2/admin.md) を参照。
- 基本解析の失敗時に旧 JSON を消さない。画像は成功分だけを保存する。R2 使用時は結果の PUT 成功後にローカル JSON を置換。原音声、チャット、特徴量、進捗は `cache-v2` に保持し、期限と容量で整理する。旧 MP4 のディレクトリは対象外。

## 既存の保守コマンド

`pnpm --filter api highlight:r2-upload -- --dry-run` は数字のファイル名、VOD ID、候補などを検査して対象を確認する。`--dry-run` を外すと検査に合格したローカル JSON で R2 の結果を上書きするため、プレビューには使わない。

`pnpm --filter api highlight:enrich -- --dry-run` は既存アーカイブの補完対象を確認する。`--vod-id ID` または `--max-vods N` を付けられる。このコマンドは確認専用で、生成とアップロードは行わない。
