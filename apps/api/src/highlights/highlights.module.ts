import { AnalyticsModule } from '../analytics/analytics.module';
import { ArchiveAdminService } from './archive-admin.service';
import {
  ArchiveAdminController,
  ArchiveAdminGuard,
} from './archive-admin.controller';
import { Module } from '@nestjs/common';
import { TwitchModule } from '../twitch/twitch.module';
import { HighlightAnalysisLoader } from './highlight-analysis.loader';
import { HighlightStorageService } from './highlight-storage.service';
import { HighlightsController } from './highlights.controller';
import { ArchiveLibrary } from './archive-library.service';
import { ArchivePublicController } from './archive-public.controller';
import { HighlightsService } from './highlights.service';

@Module({
  imports: [TwitchModule, AnalyticsModule],
  controllers: [
    HighlightsController,
    ArchivePublicController,
    ArchiveAdminController,
  ],
  providers: [
    ArchiveAdminGuard,
    ArchiveAdminService,
    ArchiveLibrary,
    HighlightAnalysisLoader,
    HighlightStorageService,
    HighlightsService,
  ],
  exports: [HighlightStorageService],
})
export class HighlightsModule {}
