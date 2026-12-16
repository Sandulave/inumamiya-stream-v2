'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { profileGallery } from '../../data/streamerData';

const icon = '/icon.png';

export default function ProfileSlider({ initialImage }: { initialImage?: string }) {
  const [missing, setMissing] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [hover, setHover] = useState(false);
  const down = useRef<{ id: number; x: number } | null>(null);
  const swiped = useRef(false);
  const avatar = initialImage?.startsWith('https://static-cdn.jtvnw.net/') ? initialImage : icon;
  const images = [
    { alt: 'いぬまみや', src: missing.includes(avatar) ? icon : avatar },
    ...profileGallery.filter((photo) => !missing.includes(photo.src)),
  ];
  const count = images.length;
  const active = index % count;
  const image = images[active];

  // Only load the current photo. A missing gallery or a slow image host
  // must not leave a broken portrait, or make a hidden profile poll forever.
  useEffect(() => {
    if (!hover || count < 2) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    const timer = window.setInterval(() => {
      if (!document.hidden && !reduce.matches) setIndex((i) => (i + 1) % count);
    }, 3600);
    return () => clearInterval(timer);
  }, [hover, count]);

  function move(direction: number) {
    setHover(false);
    setIndex((active + count + direction) % count);
  }

  return (
    <button
      type="button"
      className="profileSliderViewport"
      disabled={count < 2}
      aria-label={
        count > 1
          ? `プロフィール画像を切り替える（${active + 1} / ${count}）`
          : 'いぬまみやのプロフィール画像'
      }
      title={count > 1 ? 'クリック、左右キー、スワイプで画像を切り替え' : undefined}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse' && e.currentTarget !== document.activeElement) setHover(true);
      }}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setHover(false)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        move(e.key === 'ArrowRight' ? 1 : -1);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary) return;
        setHover(false);
        down.current = { id: e.pointerId, x: e.clientX };
        swiped.current = false;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerCancel={() => {
        down.current = null;
      }}
      onPointerUp={(e) => {
        if (down.current?.id !== e.pointerId) return;
        const dx = e.clientX - down.current.x;
        down.current = null;
        if (Math.abs(dx) < 20) return;
        swiped.current = true;
        move(dx > 0 ? -1 : 1);
      }}
      onClick={(e) => {
        if (e.detail === 0 || !swiped.current) move(1);
        swiped.current = false;
      }}
    >
      <span className="galleryImageWrapper">
        <Image
          key={image.src}
          src={image.src}
          alt={image.alt}
          fill
          sizes="(max-width: 1079px) 80px, 200px"
          unoptimized={image.src === icon}
          style={{ objectFit: 'cover' }}
          draggable={false}
          onError={() => {
            if (image.src !== icon)
              setMissing((old) => (old.includes(image.src) ? old : [...old, image.src]));
          }}
        />
      </span>
      {count > 1 && (
        <span className="profilePages" aria-hidden>
          {images.map((item, i) => (
            <span key={item.src} data-current={i === active} />
          ))}
        </span>
      )}
    </button>
  );
}
