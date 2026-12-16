import {
  DeleteObjectsCommand,
  GetObjectCommand,
  type GetObjectCommandOutput,
  type ListObjectsV2CommandOutput,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Dirent } from 'fs';
import { createHash } from 'node:crypto';
import { statSync } from 'fs';
import { Readable } from 'node:stream';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { HighlightAnalysis } from './highlight-analysis.types';
import { retainRevision, RevisionUnavailable } from './r2-revision';
import { parseHighlightAnalysisJson } from './highlight-analysis.validation';

const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

// The Node S3 handler returns a stream once it receives the headers. Limit
// both the bytes actually received (including chunked bodies) and read time.
async function boundedBody(response: GetObjectCommandOutput, limit: number) {
  const stream = response.Body;
  if (!(stream instanceof Readable)) throw new Error('Missing R2 stream');
  const timer = setTimeout(() => {
    stream.destroy(new Error('R2 body timed out'));
  }, 30000);
  timer.unref();
  try {
    const declared = response.ContentLength;
    if (
      declared !== undefined &&
      (!Number.isSafeInteger(declared) || declared <= 0 || declared > limit)
    )
      throw new Error('Invalid R2 object size');
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const part of stream as AsyncIterable<Uint8Array>) {
      total += part.byteLength;
      if (total > limit) throw new Error('R2 body exceeds limit');
      chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part));
    }
    if (!total || (declared !== undefined && total !== declared))
      throw new Error('Incomplete R2 body');
    return Buffer.concat(chunks, total);
  } finally {
    clearTimeout(timer);
    if (!stream.destroyed) stream.destroy();
  }
}

// The migration CLI predates the worker and has a separate explicit write
// path. A worker always supplies a guard, including for an absent result.
export class PublicationConflict extends Error {
  constructor() {
    super('R2 publication changed');
  }
}

export type PublicationGuard = { expectedEtag: string | null };

export function publicationGuard(ref?: { etag?: string }): PublicationGuard {
  if (!ref) return { expectedEtag: null };
  return { expectedEtag: checkedEtag(ref.etag) };
}

function checkedEtag(tag: string | undefined) {
  if (
    !tag ||
    !/^(?:"[A-Za-z0-9._:-]{1,160}"|[A-Za-z0-9._:-]{1,160})$/.test(tag)
  )
    throw new InternalServerErrorException('Missing or invalid R2 revision');
  return tag;
}

type R2Config = {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
};

export type AnalysisRef = {
  vodId: string;
  ref: string;
  etag?: string;
  localCoverage?: { durationSeconds?: number; timelineSeconds?: number | null };
};

export type LocalAnalysisCandidate = {
  vodId: string;
  filePath: string;
  raw: string;
  analysis: HighlightAnalysis;
};

export type LocalAnalysisInvalidFile = {
  filePath: string;
  reason: string;
};

@Injectable()
export class HighlightStorageService {
  private s3Client: S3Client | null = null;
  private previewDirectory?: string;

  constructor(private readonly configService: ConfigService) {}

  static forPreview(directory: string): HighlightStorageService {
    const storage = new HighlightStorageService(new ConfigService());
    storage.previewDirectory = directory;
    return storage;
  }

  getAnalysisObjectKey(vodId: string): string {
    return `highlights/${vodId}/result.json`;
  }

  getAnalysisPrefix(vodId: string): string {
    return `highlights/${vodId}/`;
  }

  getThumbnailObjectKey(vodId: string, timestampSeconds: number): string {
    return `${this.getThumbnailPrefix(vodId)}${this.normalizeTimestampSeconds(timestampSeconds)}.webp`;
  }

  getThumbnailPrefix(vodId: string): string {
    return `highlights/${vodId}/thumbnails/`;
  }

  getLocalThumbnailPath(
    vodId: string,
    timestampSeconds: number,
    localDirectory = this.getLocalAnalysisDirectory(),
  ): string {
    return join(
      localDirectory,
      vodId,
      'thumbnails',
      `${this.normalizeTimestampSeconds(timestampSeconds)}.webp`,
    );
  }

  isR2Enabled(): boolean {
    return this.getR2ConfigOrNull() !== null;
  }

  getLocalAnalysisDirectory(): string {
    if (this.previewDirectory) return this.previewDirectory;
    const configured = this.configService.get<string>('HIGHLIGHT_ANALYSIS_DIR');

    if (configured) {
      return resolve(configured);
    }

    const discovered = this.findDefaultAnalysisDirectory(process.cwd());

    if (discovered) {
      return discovered;
    }

    return resolve(process.cwd(), 'tools', 'highlight-analyzer', 'output');
  }

  async getAnalysis(
    vodId: string,
    localDirectory = this.getLocalAnalysisDirectory(),
  ): Promise<HighlightAnalysis | null> {
    if (this.isR2Enabled()) {
      return (await this.getR2Revision(vodId))?.analysis ?? null;
    }

    return this.getLocalAnalysis(vodId, localDirectory);
  }

  async hasAnalysis(
    vodId: string,
    localDirectory = this.getLocalAnalysisDirectory(),
  ): Promise<boolean> {
    if (this.isR2Enabled()) {
      return (await this.getR2Revision(vodId)) !== null;
    }

    try {
      return (await this.getLocalAnalysis(vodId, localDirectory)) !== null;
    } catch {
      return false;
    }
  }

  async putAnalysisJson(
    vodId: string,
    raw: string,
    localDirectory = this.getLocalAnalysisDirectory(),
    guard?: PublicationGuard,
    confirm?: () => Promise<void>,
  ): Promise<string> {
    parseHighlightAnalysisJson(raw, this.describeAnalysisRef(vodId), vodId);

    if (this.isR2Enabled()) {
      return this.putR2AnalysisJson(vodId, raw, guard, confirm);
    }

    await confirm?.();
    return this.putLocalAnalysisJson(vodId, raw, localDirectory);
  }

  async putAnalysisJsonToR2(vodId: string, raw: string): Promise<string> {
    parseHighlightAnalysisJson(raw, this.getAnalysisObjectKey(vodId), vodId);

    return this.putR2AnalysisJson(vodId, raw);
  }

  async listAnalysisRefs(
    localDirectory = this.getLocalAnalysisDirectory(),
  ): Promise<AnalysisRef[]> {
    if (this.isR2Enabled()) {
      return this.listR2AnalysisRefs();
    }

    return this.listLocalAnalysisRefs(localDirectory);
  }

  async deleteAnalysis(
    vodId: string,
    localDirectory = this.getLocalAnalysisDirectory(),
  ): Promise<string[]> {
    if (this.isR2Enabled()) {
      if (this.configService.get<string>('HIGHLIGHT_R2_HISTORY_DIR'))
        throw new RevisionUnavailable();
      return this.deleteR2AnalysisPrefix(vodId);
    }

    const filePath = join(localDirectory, `${vodId}.json`);
    await unlink(filePath);

    return [filePath];
  }

  async putThumbnail(
    vodId: string,
    timestampSeconds: number,
    data: Buffer,
    localDirectory = this.getLocalAnalysisDirectory(),
  ): Promise<string> {
    const timestamp = this.normalizeTimestampSeconds(timestampSeconds);

    if (this.isR2Enabled()) {
      return this.putR2Thumbnail(vodId, timestamp, data);
    }

    const filePath = this.getLocalThumbnailPath(
      vodId,
      timestamp,
      localDirectory,
    );
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath + '.tmp', data);
    await rename(filePath + '.tmp', filePath);

    return filePath;
  }

  async getThumbnail(
    vodId: string,
    timestampSeconds: number,
    localDirectory = this.getLocalAnalysisDirectory(),
  ): Promise<Buffer | null> {
    const timestamp = this.normalizeTimestampSeconds(timestampSeconds);

    if (this.isR2Enabled()) {
      return this.getR2Thumbnail(vodId, timestamp);
    }

    try {
      return await readFile(
        this.getLocalThumbnailPath(vodId, timestamp, localDirectory),
      );
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return null;
      }

      throw new InternalServerErrorException(
        `Local thumbnail read failed: ${vodId}/${timestamp}`,
        { cause: error },
      );
    }
  }

  async listThumbnailTimestamps(
    vodId: string,
    localDirectory = this.getLocalAnalysisDirectory(),
  ): Promise<Set<number>> {
    if (this.isR2Enabled()) {
      return this.listR2ThumbnailTimestamps(vodId);
    }

    const thumbnailDirectory = join(localDirectory, vodId, 'thumbnails');
    const entries = await this.readLocalEntries(thumbnailDirectory);
    const timestamps = new Set<number>();

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }

      const match = entry.name.match(/^(\d+)\.webp$/);

      if (match) {
        timestamps.add(Number(match[1]));
      }
    }

    return timestamps;
  }

  async collectLocalUploadCandidates(
    localDirectory = this.getLocalAnalysisDirectory(),
  ): Promise<{
    valid: LocalAnalysisCandidate[];
    invalid: LocalAnalysisInvalidFile[];
  }> {
    const entries = await this.readLocalEntries(localDirectory);
    const valid: LocalAnalysisCandidate[] = [];
    const invalid: LocalAnalysisInvalidFile[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !/^\d+\.json$/.test(entry.name)) {
        continue;
      }

      const vodId = entry.name.replace(/\.json$/, '');
      const filePath = join(localDirectory, entry.name);

      try {
        const raw = await readFile(filePath, 'utf8');
        const analysis = parseHighlightAnalysisJson(raw, filePath, vodId);
        valid.push({ vodId, filePath, raw, analysis });
      } catch (error) {
        invalid.push({
          filePath,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { valid, invalid };
  }

  private async getLocalAnalysis(
    vodId: string,
    localDirectory: string,
  ): Promise<HighlightAnalysis | null> {
    const filePath = join(localDirectory, `${vodId}.json`);

    try {
      const raw = await readFile(filePath, 'utf8');

      return parseHighlightAnalysisJson(raw, filePath, vodId);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return null;
      }

      throw error;
    }
  }

  private async putLocalAnalysisJson(
    vodId: string,
    raw: string,
    localDirectory: string,
  ): Promise<string> {
    await mkdir(localDirectory, { recursive: true });

    const finalPath = join(localDirectory, `${vodId}.json`);
    const tempFinalPath = join(localDirectory, `${vodId}.json.tmp`);

    await writeFile(tempFinalPath, raw);
    await rename(tempFinalPath, finalPath);

    return finalPath;
  }

  private async listLocalAnalysisRefs(
    localDirectory: string,
  ): Promise<AnalysisRef[]> {
    const entries = await this.readLocalEntries(localDirectory);
    const refs: AnalysisRef[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !/^\d+\.json$/.test(entry.name)) {
        continue;
      }

      const vodId = entry.name.replace(/\.json$/, '');
      const filePath = join(localDirectory, entry.name);

      try {
        const raw = await readFile(filePath, 'utf8');
        const analysis = parseHighlightAnalysisJson(raw, filePath, vodId);
        refs.push({
          etag: 'local:' + createHash('sha256').update(raw).digest('hex'),
          vodId,
          ref: filePath,
          localCoverage: {
            durationSeconds: analysis.durationSeconds,
            timelineSeconds: analysis.visualizationTimeline
              ? (analysis.visualizationTimeline.durationSeconds ?? null)
              : undefined,
          },
        });
      } catch {
        // Invalid local files are ignored for completion/obsolete decisions.
      }
    }

    return refs;
  }

  private async readLocalEntries(localDirectory: string): Promise<Dirent[]> {
    try {
      return await readdir(localDirectory, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async getR2Revision(
    vodId: string,
  ): Promise<{ analysis: HighlightAnalysis; etag?: string } | null> {
    const key = this.getAnalysisObjectKey(vodId);

    try {
      const response = await this.getS3Client().send(
        new GetObjectCommand({
          Bucket: this.getRequiredR2Config().bucket,
          Key: key,
        }),
      );
      const bytes = await boundedBody(response, MAX_RESULT_BYTES);
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return {
        analysis: parseHighlightAnalysisJson(raw, key, vodId),
        etag: response.ETag,
      };
    } catch (error) {
      if (isMissingObjectError(error)) {
        return null;
      }

      throw new InternalServerErrorException(
        `R2 analysis read failed: ${key}`,
        {
          cause: error,
        },
      );
    }
  }

  private async protectRevision(directory: string, vod: string, tag: string) {
    const { endpoint, bucket } = this.getRequiredR2Config();
    try {
      const response = await this.getS3Client().send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: this.getAnalysisObjectKey(vod),
          IfMatch: tag,
        }),
      );
      const bytes = await boundedBody(response, MAX_RESULT_BYTES);
      if (response.ETag !== tag) throw new PublicationConflict();
      await retainRevision(
        directory,
        endpoint + '\n' + bucket,
        vod,
        tag,
        bytes,
        Number(
          this.configService.get<string>('HIGHLIGHT_MIN_FREE_MIB') ?? 1024,
        ),
      );
    } catch (error) {
      if (
        error instanceof PublicationConflict ||
        isMissingObjectError(error) ||
        isConflict(error)
      )
        throw new PublicationConflict();
      throw new RevisionUnavailable();
    }
  }

  private async putR2AnalysisJson(
    vodId: string,
    raw: string,
    guard?: PublicationGuard,
    confirm?: () => Promise<void>,
  ): Promise<string> {
    if (Buffer.byteLength(raw) > MAX_RESULT_BYTES)
      throw new InternalServerErrorException('R2 result too large');
    const condition = !guard
      ? {}
      : guard.expectedEtag === null
        ? { IfNoneMatch: '*' }
        : {
            IfMatch: checkedEtag(guard.expectedEtag),
          };
    const key = this.getAnalysisObjectKey(vodId);
    const history = this.configService.get<string>('HIGHLIGHT_R2_HISTORY_DIR');
    if (history) {
      if (!guard) throw new RevisionUnavailable();
      if (guard.expectedEtag !== null)
        await this.protectRevision(history, vodId, guard.expectedEtag);
    }
    // Run the last Twitch / pause / cancellation checks after slow disk or
    // R2 work and retain the same write precondition right up to the PUT.
    await confirm?.();

    try {
      await this.getS3Client().send(
        new PutObjectCommand({
          Bucket: this.getRequiredR2Config().bucket,
          Key: key,
          ...condition,
          Body: raw,
          ContentType: 'application/json; charset=utf-8',
        }),
      );
    } catch (error) {
      if (guard && isConflict(error)) throw new PublicationConflict();
      throw new InternalServerErrorException(
        `R2 analysis upload failed: ${key}`,
        {
          cause: error,
        },
      );
    }

    return key;
  }

  private async putR2Thumbnail(
    vodId: string,
    timestampSeconds: number,
    data: Buffer,
  ): Promise<string> {
    const key = this.getThumbnailObjectKey(vodId, timestampSeconds);
    if (data.length > MAX_THUMBNAIL_BYTES)
      throw new InternalServerErrorException('R2 thumbnail too large');

    try {
      await this.getS3Client().send(
        new PutObjectCommand({
          Bucket: this.getRequiredR2Config().bucket,
          Key: key,
          IfNoneMatch: '*',
          Body: data,
          ContentType: 'image/webp',
        }),
      );
    } catch (error) {
      throw new InternalServerErrorException(
        `R2 thumbnail upload failed: ${key}`,
        { cause: error },
      );
    }

    return key;
  }

  private async getR2Thumbnail(
    vodId: string,
    timestampSeconds: number,
  ): Promise<Buffer | null> {
    const key = this.getThumbnailObjectKey(vodId, timestampSeconds);

    try {
      const response = await this.getS3Client().send(
        new GetObjectCommand({
          Bucket: this.getRequiredR2Config().bucket,
          Key: key,
        }),
      );
      return await boundedBody(response, MAX_THUMBNAIL_BYTES);
    } catch (error) {
      if (isMissingObjectError(error)) {
        return null;
      }

      throw new InternalServerErrorException(
        `R2 thumbnail read failed: ${key}`,
        { cause: error },
      );
    }
  }

  private async listR2AnalysisRefs(): Promise<AnalysisRef[]> {
    const config = this.getRequiredR2Config();
    const refs = new Map<string, AnalysisRef>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;

    do {
      const response = await this.getS3Client().send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: 'highlights/',
          ContinuationToken: continuationToken,
        }),
      );

      continuationToken = nextPageToken(response, seenTokens);
      for (const object of response.Contents ?? []) {
        const key = object.Key;

        if (typeof key !== 'string') {
          continue;
        }

        const match = key.match(/^highlights\/(\d+)\/result\.json$/);

        if (match) {
          if (refs.has(match[1]))
            throw new InternalServerErrorException(
              'Repeated R2 result in listing',
            );
          refs.set(match[1], { vodId: match[1], ref: key, etag: object.ETag });
        }
      }
    } while (continuationToken);

    return [...refs.values()].sort((a, b) => a.vodId.localeCompare(b.vodId));
  }

  private async deleteR2AnalysisPrefix(vodId: string): Promise<string[]> {
    const config = this.getRequiredR2Config();
    const prefix = this.getAnalysisPrefix(vodId);
    // Validate the entire listing before sending any delete. Deleting one
    // page at a time could partially remove a VOD when pagination fails.
    const keys = new Set<string>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;

    do {
      const response = await this.getS3Client().send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      continuationToken = nextPageToken(response, seenTokens);
      for (const { Key } of response.Contents ?? []) {
        if (!Key?.startsWith(prefix)) {
          throw new InternalServerErrorException(
            'Unexpected key in R2 VOD listing',
          );
        }
        keys.add(Key);
      }
    } while (continuationToken);

    const objects = [...keys];
    for (let index = 0; index < objects.length; index += 1000) {
      const chunk = objects.slice(index, index + 1000);
      const result = await this.getS3Client().send(
        new DeleteObjectsCommand({
          Bucket: config.bucket,
          Delete: {
            Objects: chunk.map((Key) => ({ Key })),
            Quiet: true,
          },
        }),
      );
      if (result.Errors?.length) {
        throw new InternalServerErrorException(
          `R2 returned ${result.Errors.length} deletion errors for ${prefix}`,
        );
      }
    }
    return objects;
  }

  private async listR2ThumbnailTimestamps(vodId: string): Promise<Set<number>> {
    const config = this.getRequiredR2Config();
    const prefix = this.getThumbnailPrefix(vodId);
    const timestamps = new Set<number>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;

    do {
      const response = await this.getS3Client().send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      continuationToken = nextPageToken(response, seenTokens);
      for (const object of response.Contents ?? []) {
        const key = object.Key;

        if (typeof key !== 'string') {
          continue;
        }

        const match = key.match(
          new RegExp(`^${escapeRegExp(prefix)}(\\d+)\\.webp$`),
        );

        if (match) {
          timestamps.add(Number(match[1]));
        }
      }
    } while (continuationToken);

    return timestamps;
  }

  private getS3Client(): S3Client {
    if (!this.s3Client) {
      const config = this.getRequiredR2Config();
      this.s3Client = new S3Client({
        region: 'auto',
        endpoint: config.endpoint,
        requestHandler: {
          connectionTimeout: 5000,
          requestTimeout: 30000,
          throwOnRequestTimeout: true,
        },
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
      });
    }

    return this.s3Client;
  }

  private getRequiredR2Config(): R2Config {
    const config = this.getR2ConfigOrNull();

    if (!config) {
      throw new InternalServerErrorException('R2 storage is not configured');
    }

    return config;
  }

  private getR2ConfigOrNull(): R2Config | null {
    if (this.previewDirectory) return null;
    const endpoint = this.configService.get<string>('R2_ENDPOINT');
    const accessKeyId = this.configService.get<string>('R2_ACCESS_KEY_ID');
    const secretAccessKey = this.configService.get<string>(
      'R2_SECRET_ACCESS_KEY',
    );
    const bucket = this.configService.get<string>('R2_BUCKET');
    const values = [endpoint, accessKeyId, secretAccessKey, bucket];
    const present = values.filter((value) => value && value.trim().length > 0);

    if (present.length === 0) {
      return null;
    }

    if (present.length !== values.length) {
      throw new InternalServerErrorException(
        'R2 storage configuration is incomplete. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET together.',
      );
    }

    return {
      endpoint: endpoint as string,
      accessKeyId: accessKeyId as string,
      secretAccessKey: secretAccessKey as string,
      bucket: bucket as string,
    };
  }

  private describeAnalysisRef(vodId: string): string {
    return this.isR2Enabled()
      ? this.getAnalysisObjectKey(vodId)
      : join(this.getLocalAnalysisDirectory(), `${vodId}.json`);
  }

  private normalizeTimestampSeconds(timestampSeconds: number): number {
    if (!Number.isFinite(timestampSeconds)) {
      throw new InternalServerErrorException(
        `Invalid thumbnail timestamp: ${timestampSeconds}`,
      );
    }

    return Math.max(0, Math.floor(timestampSeconds));
  }

  private findDefaultAnalysisDirectory(startDirectory: string): string | null {
    let current = resolve(startDirectory);

    for (let depth = 0; depth < 6; depth += 1) {
      const candidate = join(current, 'tools', 'highlight-analyzer', 'output');

      try {
        const candidateStat = statSync(candidate);

        if (candidateStat.isDirectory()) {
          return candidate;
        }
      } catch {
        // Keep walking toward the workspace root.
      }

      const parent = dirname(current);

      if (parent === current) {
        break;
      }

      current = parent;
    }

    return null;
  }
}

function isConflict(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const status = isRecord(error.$metadata)
    ? error.$metadata.httpStatusCode
    : undefined;
  return (
    status === 409 ||
    status === 412 ||
    error.name === 'PreconditionFailed' ||
    error.name === 'ConditionalRequestConflict'
  );
}

function isMissingObjectError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }

  // A proxy 404 or NoSuchBucket must not withdraw a published VOD.
  return error.name === 'NoSuchKey' || error.name === 'NotFound';
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function nextPageToken(
  response: ListObjectsV2CommandOutput,
  seen: Set<string>,
): string | undefined {
  if (
    typeof response.IsTruncated !== 'boolean' ||
    (response.KeyCount !== undefined &&
      response.KeyCount !== (response.Contents?.length ?? 0)) ||
    (!response.IsTruncated && response.NextContinuationToken) ||
    response.Contents?.some((entry) => !entry.Key)
  )
    throw new InternalServerErrorException('Invalid R2 listing');
  if (!response.IsTruncated) return undefined;
  const token = response.NextContinuationToken;
  if (!token || seen.has(token)) {
    throw new InternalServerErrorException(
      'R2 listing ended with a missing or repeated page token',
    );
  }
  seen.add(token);
  return token;
}
