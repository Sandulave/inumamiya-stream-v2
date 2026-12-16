import type { Viewport } from 'next';
import { headers } from 'next/headers';
import { API_BASE_URL } from '@/lib/viewer-api';
import { getStreamStatus } from '@/lib/stream-status';
import ProfileSlider from './components/ProfileSlider';
import UsageSettings from './components/UsageSettings';
import type { TwitchVideo } from './components/TabPanel';
import ViewerExperience from './components/ViewerExperience';

export const viewport: Viewport = { viewportFit: 'cover' };

type TwitchUser = {
  login: string;
  description: string;
  profile_image_url: string;
};

type VideoList = {
  videos: TwitchVideo[];
  pagination?: { cursor?: string };
};

const TWITCH_CHANNEL = 'inumamiya';

function normalizeHostname(host: string | null) {
  const firstHost = (host ?? 'localhost').split(',')[0].trim();

  if (firstHost.startsWith('[')) {
    const closingBracketIndex = firstHost.indexOf(']');
    return closingBracketIndex > 0
      ? firstHost.slice(1, closingBracketIndex)
      : 'localhost';
  }

  return firstHost.split(':')[0] || 'localhost';
}

async function fetchChannelData<T>(path: string): Promise<T | null> {
  try {
    const response = await fetch(`${API_BASE_URL}/twitch/${path}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    return response.ok ? (await response.json()) as T : null;
  } catch {
    return null;
  }
}

export default async function Home() {
  const [requestHeaders, user, stream, videoData] = await Promise.all([
    headers(),
    fetchChannelData<TwitchUser>(`users/${TWITCH_CHANNEL}`),
    getStreamStatus(),
    fetchChannelData<VideoList>(`videos/${TWITCH_CHANNEL}?first=6&sort=latest`),
  ]);
  const parentHost = normalizeHostname(
    requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host'),
  );

  return (
    <ViewerExperience
      channel={TWITCH_CHANNEL}
      parentHost={parentHost}
      initialStream={stream}
      videos={videoData?.videos ?? null}
      initialVideoCursor={videoData?.pagination?.cursor}
    >
      <div className="heroInner">
        <div className="heroLeft">
          <header className="pageHeader">
            <div>
              <p className="pageLabel">Twitch チャンネル</p>
              <h2 className="profileHeading">いぬまみや<span className="siteTitleSuffix">のプロフィール</span></h2>
            </div>
          </header>
          <div className="viewerHeader">
            <div className="profileSummary heroProfileSummary">
              {user ? (
                <p className="loginName heroLoginName">@{user.login}</p>
              ) : (
                <p>プロフィール情報を読み込めませんでした。</p>
              )}
              <UsageSettings label="プライバシー" />
            </div>
            <section className="gallerySection heroProfileSection">
              <ProfileSlider initialImage={user?.profile_image_url || '/icon.png'} />
            </section>
            {user ? (
              <p className="profileDescription">
                {user.description || '現在、自己紹介は設定されていません。'}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    </ViewerExperience>
  );
}
