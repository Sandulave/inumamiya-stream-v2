"use client";

import { useEffect, useState } from 'react';

type FeedbackPost = {
  id: string;
  name: string;
  message: string;
  createdAt: string;
};

type FeedbackListResponse = {
  posts: FeedbackPost[];
};

const MAX_NAME_LENGTH = 30;
const MAX_MESSAGE_LENGTH = 500;

export default function FeedbackBoard({ opened }: { opened: boolean }) {
  const [posts, setPosts] = useState<FeedbackPost[] | null>(null);
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [deletingPostIds, setDeletingPostIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [status, setStatus] = useState<string | null>(null);

  const canSubmit = message.trim().length > 0 && !isLoading && !isSubmitting;

  useEffect(() => {
    if (!opened) return;

    const controller = new AbortController();
    const { signal } = controller;
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    let disposed = false;

    async function loadPosts() {
      try {
        const response = await fetch('/api/feedback', { cache: 'no-store', signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const data = (await response.json()) as FeedbackListResponse;
        if (!disposed) setPosts(data.posts);
      } catch {
        if (!disposed) setPosts(null);
      } finally {
        window.clearTimeout(timeout);
        if (!disposed) setIsLoading(false);
      }
    }

    void loadPosts();
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [opened, loadAttempt]);

  // Keep the draft in memory after first use, including while this tab is hidden.
  if (!opened) return null;

  async function submitFeedback() {
    if (!canSubmit) return;

    setIsSubmitting(true);
    setStatus(null);

    try {
      const response = await fetch('/api/feedback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name, message }),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const created = (await response.json()) as FeedbackPost;
      setPosts((current) => [created, ...(current ?? [])].slice(0, 50));
      setName('');
      setMessage('');
      setStatus('投稿しました。ありがとうございます。');
    } catch {
      setStatus('投稿できませんでした。入力内容を確認して再度お試しください。');
    } finally {
      setIsSubmitting(false);
    }
  }

  async function deleteFeedback(postId: string) {
    setDeletingPostIds((current) => new Set(current).add(postId));
    setStatus(null);

    try {
      const response = await fetch(
        `/api/feedback?id=${encodeURIComponent(postId)}`,
        {
          method: 'DELETE',
        },
      );

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      setPosts((current) => (current ?? []).filter((post) => post.id !== postId));
      setStatus('削除しました。');
    } catch {
      setStatus('削除できませんでした。少し時間をおいて再度お試しください。');
    } finally {
      setDeletingPostIds((current) => {
        const next = new Set(current);
        next.delete(postId);
        return next;
      });
    }
  }

  function formatPostedAt(value: string) {
    return new Intl.DateTimeFormat('ja-JP', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Tokyo',
    }).format(new Date(value));
  }

  return (
    <section className="feedbackSection">
      <div className="panelTopBar">
        <div>
          <h2 className="panelTitle">ご意見・不具合</h2>
          <p className="feedbackLead">
            サイトの感想、不具合、ほしい改善を一言で送れます。
          </p>
        </div>
      </div>

      {/* Only the explicit button sends. Enter may be confirming an IME conversion. */}
      <form className="feedbackForm" onSubmit={(event) => event.preventDefault()}>
        <label className="feedbackField">
          <span>名前（任意）</span>
          <input
            type="text"
            value={name}
            readOnly={isSubmitting}
            maxLength={MAX_NAME_LENGTH}
            placeholder="名無しさん"
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="feedbackField">
          <span>メッセージ</span>
          <textarea
            value={message}
            readOnly={isSubmitting}
            required
            maxLength={MAX_MESSAGE_LENGTH}
            rows={4}
            placeholder="気づいたことをどうぞ"
            onChange={(event) => setMessage(event.target.value)}
          />
        </label>
        <div className="feedbackFormFooter">
          <span>{message.length}/{MAX_MESSAGE_LENGTH}</span>
          <button type="button" onClick={submitFeedback} disabled={!canSubmit}>
            {isSubmitting ? '投稿中...' : '投稿する'}
          </button>
        </div>
        {status ? <p className="feedbackStatus" role="status">{status}</p> : null}
      </form>

      <div className="feedbackPosts">
        {isLoading ? <p className="feedbackEmpty">読み込み中...</p> : null}
        {!isLoading && posts === null ? (
          <div className="loadMoreFooter">
            <p className="loadMoreStatus" role="status">投稿を読み込めませんでした。</p>
            <button
              type="button"
              className="loadMoreButton"
              onClick={() => {
                setIsLoading(true);
                setLoadAttempt((value) => value + 1);
              }}
            >
              再試行
            </button>
          </div>
        ) : null}
        {!isLoading && posts?.length === 0 ? (
          <p className="feedbackEmpty">まだ投稿はありません。</p>
        ) : null}
        {posts?.map((post) => (
          <article key={post.id} className="feedbackPostCard">
            <div className="feedbackPostHeader">
              <div>
                <strong>{post.name}</strong>
                <time dateTime={post.createdAt}>{formatPostedAt(post.createdAt)}</time>
              </div>
              <button
                type="button"
                className="feedbackDeleteButton"
                disabled={deletingPostIds.has(post.id)}
                onClick={() => void deleteFeedback(post.id)}
              >
                {deletingPostIds.has(post.id) ? '削除中...' : '削除'}
              </button>
            </div>
            <p>{post.message}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
