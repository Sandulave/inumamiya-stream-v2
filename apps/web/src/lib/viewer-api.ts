// NEXT_PUBLIC_* can be frozen at build time. The isolated local viewer
// must use its loopback API even when testing a production bundle.
function viewerEndpoint() {
  if (process.env.ARCHIVE_LOCAL_PREVIEW !== '1') {
    return process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
  }
  const url = new URL(process.env.ARCHIVE_API_URL ?? '');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('Missing local preview server');
  }
  return url.origin;
}

export const API_BASE_URL = viewerEndpoint();
