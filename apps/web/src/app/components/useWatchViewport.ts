import { desktopQuery } from './useDesktopViewer';
import { useEffect, useRef } from 'react';

export function useWatchViewport() {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const root = ref.current;
    const viewport = window.visualViewport;
    if (!root || !viewport) return;
    const desktop = window.matchMedia(desktopQuery);

    // Mobile keyboards can pan and shrink just the visual viewport. Leave
    // pinch-zoom to the browser and avoid re-rendering React on every frame.
    let frame = 0;
    function update() {
      frame = 0;
      if (!root || !viewport || desktop.matches || Math.abs(viewport.scale - 1) > 0.01) return;
      const keyboard = window.innerHeight - viewport.height > 100;
      root.toggleAttribute('data-keyboard', keyboard);
      root.style.setProperty('--watch-top', `${viewport.offsetTop}px`);
      root.style.setProperty('--watch-height', `${viewport.height}px`);
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }

    // Wait for layout before aligning the composer on very short screens.
    // The player keeps its minimum height and can still be scrolled into view.
    const observer = new ResizeObserver(() => {
      if (desktop.matches || Math.abs(viewport.scale - 1) > 0.01) return;
      if (!root.hasAttribute('data-keyboard')) root.scrollTop = 0;
      else if (root.dataset.pane === 'chat') root.scrollTop = root.scrollHeight;
    });
    observer.observe(root);
    update();
    desktop.addEventListener('change', schedule);
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('pageshow', schedule);
    return () => {
      observer.disconnect();
      desktop.removeEventListener('change', schedule);
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('pageshow', schedule);
    };
  }, []);

  return ref;
}
