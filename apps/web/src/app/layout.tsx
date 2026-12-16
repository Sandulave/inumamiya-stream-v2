import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense } from 'react';
import { collects } from '@/lib/audience-server';
import AnalyticsTracker from './components/AnalyticsTracker';
import "./globals.css";
import "./mobile.css";
import "./station.css";
// Shared by the three viewer routes. A per-component import joins their
// otherwise independent page styles in the production CSS bundle.
import "./components/usage.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "いぬまみや専用視聴ページ",
  description:
    "いぬまみやのTwitch配信とアーカイブをまとめて視聴できる専用ページです。ライブ中は配信を、オフライン時は最新のアーカイブを再生します。",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "70x70" },
      { url: "/icon.png", type: "image/png", sizes: "300x300" },
    ],
    apple: [{ url: "/apple-icon.png", type: "image/png", sizes: "300x300" }],
  },
  openGraph: {
    title: "いぬまみや専用視聴ページ",
    description:
      "いぬまみやのTwitch配信とアーカイブをまとめて視聴できる専用ページです。ライブ中は配信を、オフライン時は最新のアーカイブを再生します。",
  },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="ja"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body
        className="min-h-full flex flex-col"
        data-audience-enabled={collects() ? "on" : undefined}
        data-audience-lab={
          process.env.ARCHIVE_LOCAL_PREVIEW === "1" && process.env.AUDIENCE_TEST_DB === "1"
            ? "local"
            : undefined
        }
      >
        {children}
        <Suspense fallback={null}>
          <AnalyticsTracker />
        </Suspense>
      </body>
    </html>
  );
}
