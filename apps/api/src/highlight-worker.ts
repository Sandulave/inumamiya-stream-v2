import { failureCode } from './highlights/archive-database';
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TwitchModule } from './twitch/twitch.module';
import { HighlightStorageService } from './highlights/highlight-storage.service';
import { HighlightChaptersService } from './highlights/highlight-chapters.service';
import { HighlightWorkerService } from './highlights/highlight-worker.service';
import { parseWorkerOptions } from './highlights/highlight-worker-options';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    TwitchModule,
  ],
  // No HTTP, analytics, login or management providers are needed in the worker.
  providers: [
    HighlightWorkerService,
    HighlightStorageService,
    HighlightChaptersService,
  ],
})
class WorkerModule {}

async function bootstrap() {
  const options = parseWorkerOptions(process.argv.slice(2));
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['error', 'warn', 'log'],
  });

  const controller = new AbortController();
  const stop = () => controller.abort(new Error('Worker interrupted'));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const worker = app.get(HighlightWorkerService);
    const summary = await worker.run({ ...options, signal: controller.signal });

    if (summary.failed.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await app.close();
  }
}

bootstrap().catch((error) => {
  console.error('[Highlight Worker] failed');
  console.error(failureCode(error));
  process.exitCode = 1;
});
