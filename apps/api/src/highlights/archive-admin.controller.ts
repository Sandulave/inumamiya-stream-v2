import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  HttpCode,
  HttpException,
  Injectable,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { AnalyticsService } from '../analytics/analytics.service';
import { ArchiveAdminService } from './archive-admin.service';

@Injectable()
export class ArchiveAdminGuard implements CanActivate {
  constructor(private readonly analytics: AnalyticsService) {}
  canActivate(context: ExecutionContext) {
    const { headers } = context
      .switchToHttp()
      .getRequest<{ headers: { authorization?: string } }>();
    this.analytics.assertAccess(headers.authorization);
    return true;
  }
}
async function safe<T>(work: () => T) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpException && error.getStatus() < 500) throw error;
    throw new ServiceUnavailableException('解析管理を利用できません。');
  }
}
@Controller('analytics/highlights')
@UseGuards(ArchiveAdminGuard)
export class ArchiveAdminController {
  constructor(private readonly service: ArchiveAdminService) {}
  @Get('overview')
  @Header('Cache-Control', 'private, no-store')
  overview() {
    return safe(() => this.service.overview());
  }
  @Get('detail')
  @Header('Cache-Control', 'private, no-store')
  detail(@Query('vodId') id: string) {
    return safe(() => this.service.detail(id));
  }
  @Get('labels')
  @Header('Cache-Control', 'private, no-store')
  labels(@Query('vodId') id: string) {
    return safe(() => this.service.labels(id));
  }
  @Post('command')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  command(@Body() input: unknown) {
    return safe(() => this.service.command(input));
  }
}
