import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  statfs,
  unlink,
} from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

export class RevisionUnavailable extends Error {
  constructor() {
    super('Previous publication could not be preserved');
  }
}

const digest = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');

function hasCode(error: unknown, code: string) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function shared(uid: number, mode: number) {
  return process.getuid && (uid !== process.getuid() || (mode & 0o077) !== 0);
}

// Install each file without replacing an older generation. A retry after
// interruption can finish the manifest, but never "repair" a different body.
async function retain(path: string, data: Buffer) {
  const stage = path + '.' + randomUUID() + '.part';
  const handle = await open(stage, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(stage, path);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
  } finally {
    await unlink(stage);
  }
  const file = await lstat(path);
  if (
    !file.isFile() ||
    shared(file.uid, file.mode) ||
    file.nlink !== 1 ||
    file.size !== data.length ||
    !(await readFile(path)).equals(data)
  )
    throw new RevisionUnavailable();
  return file.mtime.toISOString();
}

// This directory belongs to the service and is outside the cache, results,
// and database generations. Only a replacement, never a read, lands here.
export async function retainRevision(
  directory: string,
  location: string,
  vod: string,
  tag: string,
  data: Buffer,
  minMiB: number,
) {
  if (!isAbsolute(directory) || !/^\d{1,20}$/.test(vod))
    throw new RevisionUnavailable();
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (
    !info.isDirectory() ||
    shared(info.uid, info.mode) ||
    (await realpath(root)) !== root
  )
    throw new RevisionUnavailable();
  const space = await statfs(root, { bigint: true });
  if (
    space.bavail * space.bsize <
    BigInt(Math.ceil(Math.max(128, minMiB))) * 1048576n +
      BigInt(data.length + 8192)
  )
    throw new RevisionUnavailable();
  const source = digest(location);
  const id = digest(source + '\n' + tag);
  const name = join(root, 'r2-v1-' + vod + '-' + id);
  const savedAt = await retain(name + '.json', data);
  const metadata = {
    version: 1,
    source,
    key: `highlights/${vod}/result.json`,
    etag: tag,
    savedAt,
    bytes: data.length,
    sha256: digest(data),
  };
  await retain(
    name + '.meta.json',
    Buffer.from(JSON.stringify(metadata) + '\n'),
  );
  if (process.platform !== 'win32') {
    const directoryHandle = await open(root, 'r');
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  }
}
