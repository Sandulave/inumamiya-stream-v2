import { BadRequestException } from '@nestjs/common';
import { momentCategories } from './highlight-analysis.types';
import { normalizeText } from './archive-search-query';

export { searchArchives, type SearchHit } from './archive-search-query';

export type SearchParams = ReturnType<typeof parseSearch>;
type Fields = Record<string, unknown>;
const bad = () => new BadRequestException('検索条件を確認してください。');

export function parseSearch(input: Fields) {
  function field(name: string, max: number) {
    const raw = input[name] ?? '';
    if (
      typeof raw !== 'string' ||
      raw.length > max ||
      /[\p{Cc}\p{Cf}]/u.test(raw)
    )
      throw bad();
    return raw.trim();
  }
  const q = field('q', 100);
  const terms = [
    ...new Set(q.split(/\s+/u).map(normalizeText).filter(Boolean)),
  ];
  if ((q && !terms.length) || terms.length > 6) throw bad();
  const game = normalizeText(field('game', 120));
  const from = field('from', 10);
  const to = field('to', 10);
  const sort = field('sort', 12) || 'relevance';
  const type = field('type', 20);
  const archive = field('expired', 5);
  const source = field('source', 10);
  const page = field('page', 4) || '1';
  const limit = field('limit', 2) || '20';
  const min = field('min', 3) || '0';
  for (const date of [from, to]) {
    if (
      date &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date)
    )
      throw bad();
  }
  if (
    (from && to && from > to) ||
    !['relevance', 'recent', 'importance'].includes(sort) ||
    (type && !momentCategories.some((k) => k === type)) ||
    !['', 'true', 'false'].includes(archive) ||
    !['', 'speech', 'moment', 'chapter', 'archive', 'topic'].includes(source) ||
    !/^[1-9]\d*$/.test(page) ||
    !/^[1-9]\d?$/.test(limit) ||
    +limit > 50 ||
    +page > 1000 ||
    !/^\d+$/.test(min) ||
    +min > 100
  )
    throw bad();
  const midnight = (d: string) => Date.parse(d + 'T00:00:00+09:00');
  return {
    terms,
    game,
    from: from ? new Date(midnight(from)).toISOString() : null,
    to: to ? new Date(midnight(to) + 86400000).toISOString() : null,
    type,
    sort,
    expired: archive === 'true',
    source,
    page: +page,
    limit: +limit,
    min: +min,
  };
}
