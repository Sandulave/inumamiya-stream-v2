import { useCallback, useEffect, useState, useSyncExternalStore, type PointerEvent } from 'react';

import {feature} from '@/lib/audience';
const key = 'inumamiya.viewer.pc.v1';
export const desktopQuery = '(min-width:1080px), (min-width:920px) and (pointer:fine)';
const defaults = { theater: false, chat: true, width: 350 };
const clamp = (width: number) => Math.round(Math.min(620, Math.max(280, width)));

function subscribe(notify: () => void) {
  window.addEventListener('storage', notify);
  return () => window.removeEventListener('storage', notify);
}
function readSettings() {
  try { return localStorage.getItem(key); } catch { return null; }
}

function parseSettings(value: string | null) {
  try {
    const saved = JSON.parse(value || '{}');
    return {
      chat: saved.chat !== false,
      theater: saved.theater === true,
      width: Number.isFinite(saved.width) ? clamp(saved.width) : defaults.width,
    };
  } catch { return defaults; }
}

type Panel = 'profile' | 'library' | null;

export function useDesktopViewer() {
  const stored = useSyncExternalStore(subscribe, readSettings, () => null);
  const [local, setLocal] = useState<typeof defaults | null>(null);
  const settings = local ?? parseSettings(stored);
  const setSettings = useCallback((update: (prev: typeof defaults) => typeof defaults) => {
    setLocal(prev => update(prev ?? parseSettings(stored)));
  }, [stored]);
  const [panel, setPanel] = useState<Panel>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!local || dragging) return;
    try { localStorage.setItem(key, JSON.stringify(local)); } catch { /* Session only */ }
  }, [local, dragging]);

  function resize(width: number) {
    setSettings(prev => ({ ...prev, width: clamp(width) }));
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    // The layout wrapper uses display: contents and has no box of its own.
    const chat = document.getElementById('channel-chat');
    if (!chat) return;
    const edge = chat.getBoundingClientRect().right;
    resize(edge - event.clientX - event.currentTarget.offsetWidth / 2);
  }

  function togglePanel(next: Panel) {
    setPanel(prev => prev === next ? null : next);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  const toggleTheater = useCallback(() => {
    feature('theater');
    setSettings(prev => ({ ...prev, theater: !prev.theater }));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [setSettings]);

  const toggleChat = useCallback(() => {
    feature(panel||!settings.chat?'chat':'chatHide');
    setPanel(null);
    setSettings(prev => ({ ...prev, chat: panel ? true : !prev.chat }));
  }, [panel, settings.chat, setSettings]);

  useEffect(() => {
    const media = matchMedia(desktopQuery);
    function shortcut(event: KeyboardEvent) {
      if (!media.matches || event.defaultPrevented || event.repeat || event.isComposing ||
        event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.target instanceof HTMLElement && (event.target.isContentEditable ||
          event.target.closest('input, textarea, select, [role="textbox"], [role="dialog"],dialog')))) return;
      switch (event.key.toLowerCase()) {
        case 't': toggleTheater(); break;
        case 'c': toggleChat(); break;
        case 'escape':
          if (document.fullscreenElement) return;
          if (panel) setPanel(null);
          else setSettings(prev => ({ ...prev, theater: false }));
          break;
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [panel, toggleTheater, toggleChat, setSettings]);

  return { ...settings, panel, togglePanel, toggleChat, toggleTheater, resize, drag, setDragging };
}
