import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Logger,
  Post,
  Query,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { workerRoot } from '../highlights/archive-database';
import { AnalyticsService } from './analytics.service';
import { period, validEnvelope, type Period } from './audience-contract';
import type { AudienceReport } from './audience-model';
import { AudienceQueue } from './audience-queue';

@Controller('analytics')
export class AudienceController implements OnModuleInit, OnModuleDestroy {
  private readonly enabled: boolean;
  private readonly maintainStorage: boolean;
  private readonly writer: AudienceQueue;
  private readonly reader: AudienceQueue;
  private timer?: NodeJS.Timeout;
  private pending = new Map<Period, Promise<AudienceReport>>();
  private disposed = false;
  private warnedAt = 0;
  constructor(
    private auth: AnalyticsService,
    config: ConfigService,
  ) {
    const file =
      config.get<string>('ANALYTICS_DB_PATH') ??
      resolve(process.cwd(), 'data', 'analytics.sqlite');
    const catalog = join(workerRoot(config), 'worker-v2.sqlite');
    const secret = config.get<string>('ANALYTICS_API_TOKEN') ?? '';
    const configured =
      secret.length >= 32 &&
      (config.get<string>('ANALYTICS_ADMIN_PASSWORD')?.length ?? 0) >= 16;
    this.enabled =
      configured && config.get<string>('ANALYTICS_COLLECTION') === 'true';
    // The admin login also creates short-lived limits in a fresh, paused
    // installation. Retire them without waiting for the first site visit.
    this.maintainStorage =
      configured ||
      (file !== ':memory:' && existsSync(file) && secret.length >= 32);
    this.writer = new AudienceQueue({ file, catalog, secret, readOnly: false });
    this.reader =
      file === ':memory:'
        ? this.writer
        : new AudienceQueue({ file, catalog, secret: '', readOnly: true });
  }
  onModuleInit() {
    if (this.maintainStorage) void this.maintain();
  }
  onModuleDestroy() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.reader.close();
    this.writer.close();
  }
  private warning() {
    if (Date.now() - this.warnedAt > 900000) {
      Logger.warn(
        'Access analysis unavailable. Check database health and free space.',
        'Audience',
      );
      this.warnedAt = Date.now();
    }
  }
  private async maintain() {
    const more = await this.writer.request({ op: 'cleanup' });
    if (this.disposed) return;
    if (more === undefined) this.warning();
    this.timer = setTimeout(
      () => void this.maintain(),
      more === true ? 250 : more === undefined ? 60000 : 900000,
    ).unref();
  }
  @Post('events')
  @HttpCode(204)
  @Header('Cache-Control', 'private, no-store')
  async collect(
    @Headers('authorization') token: string | undefined,
    @Body() body: unknown,
  ) {
    this.auth.assertAccess(token);
    if (!this.enabled) throw new ServiceUnavailableException();
    if (!validEnvelope(body)) throw new BadRequestException();
    const result = await this.writer.request({ op: 'accept', item: body });
    if (result === 'invalid') throw new BadRequestException();
    if (result === 'limited') throw new HttpException('Rate limited', 429);
    if (result !== 'ok' && result !== 'replay') {
      this.warning();
      throw new ServiceUnavailableException();
    }
  }
  private async build(days: Period) {
    if ((await this.writer.request({ op: 'ready' })) !== true)
      throw new ServiceUnavailableException();
    const result = await this.reader.request({ op: 'report', days });
    if (!result || typeof result !== 'object') {
      this.warning();
      throw new ServiceUnavailableException();
    }
    return result;
  }
  @Get('report')
  @Header('Cache-Control', 'private, no-store')
  async dashboard(
    @Headers('authorization') token: string | undefined,
    @Query('days') value?: string,
  ) {
    this.auth.assertAccess(token);
    const days = period(value ?? '7');
    if (!days) throw new BadRequestException();
    let task = this.pending.get(days);
    if (!task) {
      task = this.build(days).finally(() => this.pending.delete(days));
      this.pending.set(days, task);
    }
    return { ...(await task), enabled: this.enabled };
  }
}
