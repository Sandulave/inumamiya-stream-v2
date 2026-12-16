'use client';

import {
  AudioLines,
  MessagesSquare,
  ChevronLeft,
  ChevronRight,
  LocateFixed,
  Play,
  X,
  ZoomIn,
} from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { clockTime, playbackStart } from '../../../highlights/presentation';
import type { HighlightMoment, HighlightTimelinePoint } from '../../../highlights/types';
import { usePlayhead, type PlaybackClock } from '../playback';
import styles from '../archive.module.css';

type Tone = 'audio' | 'chat';
type Point = { time: number; level: number; count: number | null };

function Scale() {
  return (
    <div className={styles.signalScale} aria-hidden>
      <span>100</span>
      <span>50</span>
      <span>0</span>
    </div>
  );
}

function plot(points: Point[], start: number, end: number) {
  if (end <= start || !points.length) return '';
  const x = (t: number) => (((t - start) * 100) / (end - start)).toFixed(4);
  const line = points
    .map(
      (p, i) =>
        (i ? 'L ' : 'M ') +
        x(p.time) +
        ' ' +
        (89 - 0.82 * Math.max(0, Math.min(100, p.level))).toFixed(2),
    )
    .join(' ');
  return line + ' L ' + x(points.at(-1)!.time) + ' 89 L ' + x(points[0].time) + ' 89 Z';
}

function nearest(points: Point[], t: number) {
  let lo = 0,
    hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].time < t) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && t - points[lo - 1].time < points[lo].time - t ? lo - 1 : lo;
}

function LiveMarker({ clock, start, end }: { clock: PlaybackClock; start: number; end: number }) {
  const current = usePlayhead(clock);
  if (current == null || current < start || current > end || end <= start) return null;
  const x = (100 * (current - start)) / (end - start);
  return <line className={styles.playhead} data-time={current} x1={x} x2={x} y1={0} y2={100} />;
}

export function CurrentTime({ clock }: { clock: PlaybackClock }) {
  const time = usePlayhead(clock);
  return time === null ? null : <span className={styles.now}>再生位置 {clockTime(time)}</span>;
}

type Props = {
  tone: Tone;
  points: HighlightTimelinePoint[];
  durationSeconds: number;
  clock: PlaybackClock;
  moments: HighlightMoment[];
  selected?: HighlightMoment | null;
  onSeek: (second: number) => void;
  onSelectMoment: (moment: HighlightMoment) => void;
};
export default function SignalTimeline({
  tone,
  points,
  durationSeconds: duration,
  clock,
  moments,
  selected,
  onSeek,
  onSelectMoment,
}: Props) {
  const hint = useId();
  const title = tone === 'audio' ? '音の変化' : 'チャットの反応';
  const samples = useMemo(
    () =>
      (Array.isArray(points) ? points : [])
        .flatMap((p): Point[] => {
          const sample = p?.[tone];
          if (
            !sample ||
            !Number.isFinite(sample.peakTimestampSeconds) ||
            !Number.isFinite(sample.level) ||
            sample.peakTimestampSeconds < 0 ||
            sample.peakTimestampSeconds >= duration
          )
            return [];
          const count = p?.chat?.messageCount10s;
          return [
            {
              time: sample.peakTimestampSeconds,
              level: Math.max(0, Math.min(100, sample.level)),
              count: Number.isFinite(count) && count >= 0 ? count : null,
            },
          ];
        })
        .sort((a, b) => a.time - b.time),
    [points, tone, duration],
  );
  const path = useMemo(() => plot(samples, 0, duration), [samples, duration]);
  const [focus, setFocus] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [width, setWidth] = useState(300);
  const drag = useRef<{ start: number; active: boolean } | null>(null);
  if (!samples.length || !(duration > 0)) return <p>{title}のグラフはありません。</p>;
  const selectedTime =
    (tone === 'audio' ? selected?.audioPeakTimestampSeconds : selected?.chatPeakTimestampSeconds) ??
    selected?.timestampSeconds;
  const cursor = hover ?? focus ?? selectedTime ?? 0;
  const index = nearest(samples, cursor);
  const current = samples[index];
  const span = Math.min(duration, width);
  const start = Math.min(duration - span, Math.max(0, (focus ?? 0) - span / 2));
  const end = start + span;
  const zoom = focus === null ? [] : samples.filter((p) => p.time >= start && p.time <= end);
  // Peaks are sampled once per bucket (up to tens of seconds in long
  // archives). Keep the actual scene boundaries for choosing a start time.
  const inRange =
    focus === null
      ? []
      : moments
          .filter((m) => playbackStart(m) < end && (m.endSeconds ?? m.timestampSeconds + 5) > start)
          .sort((a, b) => playbackStart(a) - playbackStart(b));
  const sceneLink = (m: HighlightMoment) => {
    const from = clockTime(playbackStart(m));
    const label = m.title || '見どころ ' + m.timestamp;
    return (
      <button
        key={m.timestampSeconds}
        type="button"
        className={styles.rangeMoment}
        aria-current={m === selected || undefined}
        aria-label={from + 'から再生 ' + label}
        onClick={() => onSelectMoment(m)}
      >
        <Play size={14} fill="currentColor" aria-hidden />
        <span>{from}</span>
        <span>{label}</span>
      </button>
    );
  };
  const nearby = moments.find(
    (m) => cursor >= playbackStart(m) && cursor < (m.endSeconds ?? m.timestampSeconds + 5),
  );
  const level = (tone === 'audio' ? '変化 ' : '反応 ') + Math.round(current.level) + '/100';
  const count = tone === 'chat' && current.count !== null ? '10秒間に' + current.count + '件' : null;
  const tooltip = clockTime(current.time) + '　' + level + (count ? ' ・ ' + count : '');
  function sampleAt(x: number, target: SVGSVGElement, list: Point[], left = 0, right = duration) {
    const box = target.getBoundingClientRect();
    const t = left + (right - left) * Math.max(0, Math.min(1, (x - box.left) / Math.max(box.width, 1)));
    return list[nearest(list, t)];
  }
  function select(t: number) {
    setFocus(t);
    setHover(null);
  }
  function blocks(from: number, to: number) {
    return moments.map((m) => {
      const low = Math.max(playbackStart(m), from),
        high = Math.min(m.endSeconds ?? m.timestampSeconds + 5, to);
      if (high <= low) return null;
      return (
        <rect
          key={m.timestampSeconds}
          className={m === selected ? styles.activeBand : styles.band}
          x={(100 * (low - from)) / (to - from)}
          width={Math.max(0.17, (100 * (high - low)) / (to - from))}
          y={92}
          height={8}
        />
      );
    });
  }
  return (
    <div
      className={'timelineGraph timelineGraph-' + tone + ' ' + styles.graph}
      data-hovering={hover !== null || undefined}
    >
      <div className="timelineGraphTop">
        <h3>
          {tone === 'audio' ? (
            <AudioLines size={16} aria-hidden />
          ) : (
            <MessagesSquare size={16} aria-hidden />
          )}
          {title}
        </h3>
        <span className={styles.signalUnit} id={hint}>
          {tone === 'audio' ? '変化の強さ' : '反応の強さ'}（0〜100）
        </span>
        {hover !== null || focus !== null ? (
          <span className="timelineTooltip">
            <span>{clockTime(current.time)}</span>
            <span>{level}</span>
            {count ? <span>{count}</span> : null}
            {nearby?.title ? <strong>{nearby.title}</strong> : null}
          </span>
        ) : null}
        <button
          type="button"
          data-usage="graphZoom"
          className={styles.smallButton}
          onClick={() => select(clock.read() ?? selectedTime ?? current.time)}
          aria-label={title + 'を再生位置で拡大'}
        >
          <ZoomIn size={16} aria-hidden />
          拡大
        </button>
      </div>
      <div className={styles.signalPlot}>
        <Scale />
        <svg
          viewBox="0 0 100 100"
          role="slider"
          aria-describedby={hint}
          aria-label={title}
          tabIndex={0}
          aria-valuemin={0}
          aria-valuemax={duration}
          aria-valuenow={current.time}
          aria-valuetext={nearby?.title ? tooltip + ' ' + nearby.title : tooltip}
          preserveAspectRatio="none"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
            const stride = Math.max(1, Math.round(samples.length / 20));
            let next = index;
            switch (e.key) {
              case 'ArrowLeft':
              case 'ArrowDown':
                next--;
                break;
              case 'ArrowRight':
              case 'ArrowUp':
                next++;
                break;
              case 'PageUp':
                next += stride;
                break;
              case 'PageDown':
                next -= stride;
                break;
              case 'Home':
                next = 0;
                break;
              case 'End':
                next = samples.length - 1;
                break;
              case ' ':
              case 'Enter':
                onSeek(current.time);
                break;
              case 'Escape':
                e.preventDefault();
                setFocus(null);
                setHover(null);
                return;
              default:
                return;
            }
            e.preventDefault();
            select(samples[Math.max(0, Math.min(samples.length - 1, next))].time);
          }}
          onPointerDown={(e) => {
            if (!e.isPrimary || e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { start: e.clientX, active: false };
          }}
          onPointerMove={(e) => {
            const sample = sampleAt(e.clientX, e.currentTarget, samples);
            if (drag.current && (drag.current.active || Math.abs(drag.current.start - e.clientX) > 5)) {
              drag.current.active = true;
              select(sample.time);
            } else if (e.pointerType !== 'touch') setHover(sample.time);
          }}
          onPointerLeave={() => setHover(null)}
          onPointerCancel={() => {
            drag.current = null;
            setHover(null);
          }}
          onPointerUp={(e) => {
            if (!e.isPrimary || !drag.current) return;
            const time = sampleAt(e.clientX, e.currentTarget, samples).time;
            if (!drag.current.active && Math.abs(drag.current.start - e.clientX) <= 5) onSeek(time);
            select(time);
            drag.current = null;
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              e.currentTarget.releasePointerCapture(e.pointerId);
          }}
        >
          <path
            className="timelineGridLine"
            d="M 0 7 H 100 M 0 48 H 100 M 0 89 H 100 M 25 7 V 89 M 50 7 V 89 M 75 7 V 89"
          />
          {focus !== null ? (
            <rect
              className="timelineFocusRange"
              x={(100 * start) / duration}
              y={2}
              width={(100 * span) / duration}
              height={90}
            />
          ) : null}
          <path className="timelineArea" d={path} />
          {blocks(0, duration)}
          {selectedTime != null ? (
            <line
              className="timelineSelectedMarker"
              x1={(100 * selectedTime) / duration}
              x2={(100 * selectedTime) / duration}
              y1={2}
              y2={96}
            />
          ) : null}
          {hover !== null ? (
            <line
              className="timelineLensMarker"
              x1={(100 * current.time) / duration}
              x2={(100 * current.time) / duration}
              y1={3}
              y2={92}
            />
          ) : null}
          <LiveMarker clock={clock} start={0} end={duration} />
        </svg>
      </div>
      <div className="timelineAxis">
        <span>0:00</span>
        {[0.25, 0.5, 0.75].map((f) => (
          <span key={f}>{clockTime(duration * f).replace(/^00:/, '')}</span>
        ))}
        <span>{clockTime(duration).replace(/^00:/, '')}</span>
      </div>
      {focus !== null ? (
        <div className={styles.lens}>
          <div className={styles.zoomActions}>
            <button
              aria-label={title + 'の前の範囲'}
              type="button"
              onClick={() => select(Math.max(0, start))}
              disabled={start === 0}
            >
              <ChevronLeft size={18} />
            </button>
            <select
              aria-label={title + 'の表示幅'}
              value={width}
              onChange={(e) => setWidth(Number(e.target.value))}
            >
              <option value={120}>2分</option>
              <option value={300}>5分</option>
              <option value={900}>15分</option>
            </select>
            <button
              aria-label={title + 'の次の範囲'}
              type="button"
              onClick={() => select(Math.min(duration, end))}
              disabled={end >= duration}
            >
              <ChevronRight size={18} />
            </button>
            <button
              aria-label={title + 'の現在位置'}
              type="button"
              onClick={() => select(clock.read() ?? selectedTime ?? 0)}
            >
              <LocateFixed size={18} />
            </button>
            <button
              aria-label={title + 'の拡大を閉じる'}
              type="button"
              onClick={() => {
                setFocus(null);
                setHover(null);
              }}
            >
              <X size={18} />
            </button>
          </div>
          {zoom.length ? (
            <div className={styles.signalPlot}>
              <Scale />
              <svg
                viewBox="0 0 100 100"
                role="img"
                aria-label={title + 'の拡大図'}
                preserveAspectRatio="none"
                onPointerMove={(e) =>
                  setHover(sampleAt(e.clientX, e.currentTarget, zoom, start, end).time)
                }
                onPointerLeave={() => setHover(null)}
                onClick={(e) => {
                  const t = sampleAt(e.clientX, e.currentTarget, zoom, start, end).time;
                  onSeek(t);
                  setHover(t);
                }}
              >
                <path className="timelineGridLine" d="M 0 7 H 100 M 0 48 H 100 M 0 89 H 100" />
                <path d={plot(zoom, start, end)} className="timelineArea" />
                {blocks(start, end)}
                {cursor >= start && cursor <= end ? (
                  <line
                    className="timelineLensMarker"
                    x1={(100 * (cursor - start)) / span}
                    x2={(100 * (cursor - start)) / span}
                    y1={3}
                    y2={96}
                  />
                ) : null}
                <LiveMarker clock={clock} start={start} end={end} />
              </svg>
            </div>
          ) : (
            <p>この範囲にデータがありません。</p>
          )}
          <div className="timelineAxis">
            <span>{clockTime(start)}</span>
            <span>{clockTime(end)}</span>
          </div>
          {inRange.length ? (
            <div
              className={styles.rangeMoments}
              role="group"
              aria-label={title + 'の拡大範囲の見どころ'}
            >
              <strong>この範囲の見どころ</strong>
              {inRange.slice(0, 2).map(sceneLink)}
              {inRange.length > 2 ? (
                <details>
                  <summary>ほか{inRange.length - 2}件</summary>
                  {inRange.slice(2).map(sceneLink)}
                </details>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
