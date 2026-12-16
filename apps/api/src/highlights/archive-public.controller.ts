import { Controller, Get, Param, Query, Header } from '@nestjs/common';
import { ArchiveLibrary } from './archive-library.service';

@Controller('highlights')
export class ArchivePublicController {
  constructor(private readonly library: ArchiveLibrary) {}

  @Get('search')
  @Header('Cache-Control', 'private, no-store')
  search(@Query() query: Record<string, unknown>) {
    return this.library.search(query);
  }

  @Get('vods/:vodId/status')
  @Header('Cache-Control', 'no-store')
  status(@Param('vodId') id: string) {
    return this.library.status(id);
  }
}
