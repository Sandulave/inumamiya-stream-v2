import {
  Injectable,
  NotFoundException,
  InternalServerErrorException,
} from '@nestjs/common';
import { HighlightAnalysis } from './highlight-analysis.types';
import { HighlightStorageService } from './highlight-storage.service';

@Injectable()
export class HighlightAnalysisLoader {
  constructor(private readonly storageService: HighlightStorageService) {}

  private readonly loading = new Map<string, Promise<HighlightAnalysis>>();

  findByVodId(vodId: string): Promise<HighlightAnalysis> {
    const existing = this.loading.get(vodId);
    if (existing) return existing;
    const pending = this.read(vodId).finally(() => {
      this.loading.delete(vodId);
    });
    this.loading.set(vodId, pending);
    return pending;
  }

  private async read(vodId: string): Promise<HighlightAnalysis> {
    // Validation details and paths are for operators only.
    const analysis = await this.storageService.getAnalysis(vodId).catch(() => {
      throw new InternalServerErrorException(
        '解析結果を読み込めませんでした。',
      );
    });

    if (!analysis) {
      throw new NotFoundException(
        `Analysis JSON for vodId ${vodId} was not found`,
      );
    }

    return analysis;
  }
}
