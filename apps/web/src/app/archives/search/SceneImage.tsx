'use client';

import Image from 'next/image';
import styles from './search.module.css';

export default function SceneImage({ id, at }: { id: string; at: number }) {
  return (
    <span className={styles.frame}>
      <Image
        unoptimized
        fill
        alt=""
        sizes="158px"
        src={'/highlights/vods/' + id + '/thumbnails/' + at}
        onError={(e) => e.currentTarget.parentElement?.setAttribute('hidden', '')}
      />
    </span>
  );
}
