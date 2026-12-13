export default function ChatPanel({ src }: { src: string }) {
  // Twitch owns authentication, message history and drafts. Keep this document
  // mounted when switching panes, including during a screen rotation.
  return (
    <aside id="channel-chat" className="chatPanel" aria-label="チャンネルのチャット">
      <div className="chatWrapper">
        <iframe src={src} title="Twitch チャンネルチャット" />
      </div>
    </aside>
  );
}
