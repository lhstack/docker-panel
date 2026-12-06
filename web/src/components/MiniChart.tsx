/**
 * 轻量折线/面积图：纯 SVG 实现，避免引入图表库带来的体积与桌面端打包负担。
 * 支持多序列、渐变填充与移动端触摸读数。
 */
import { useMemo, useState } from 'react';

export interface Series {
  name: string;
  color: string;
  points: number[];
  /** 是否填充面积 */
  area?: boolean;
}

interface Props {
  series: Series[];
  height?: number;
  /** 纵轴最大值，未提供则自适应 */
  max?: number;
  /** 纵轴百分比模式（0-100） */
  percent?: boolean;
  /** 横轴标签（与 points 等长） */
  labels?: string[];
  emptyText?: string;
}

export default function MiniChart({
  series,
  height = 160,
  max,
  percent = false,
  labels,
  emptyText = '暂无数据',
}: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const width = 100; // 使用百分比坐标系，外层 SVG 自适应
  const padTop = 8;
  const padBottom = 16;

  const pointCount = useMemo(
    () => Math.max(...series.map((s) => s.points.length), 0),
    [series],
  );

  const upper = useMemo(() => {
    if (max !== undefined) return max;
    const all = series.flatMap((s) => s.points);
    const m = all.length ? Math.max(...all) : 0;
    if (percent) return Math.max(10, Math.ceil(m / 10) * 10);
    if (m <= 0) return 1;
    const magnitude = 10 ** Math.floor(Math.log10(m));
    return Math.ceil(m / magnitude) * magnitude;
  }, [series, max, percent]);

  if (!pointCount) {
    return (
      <div
        style={{
          height,
          display: 'grid',
          placeItems: 'center',
          color: 'var(--dp-text-secondary)',
          fontSize: 13,
        }}
      >
        {emptyText}
      </div>
    );
  }

  const toPath = (points: number[], close: boolean) => {
    if (!points.length) return '';
    const stepX = pointCount > 1 ? width / (pointCount - 1) : 0;
    const usable = height - padTop - padBottom;
    const coords = points.map((v, i) => {
      const x = pointCount > 1 ? i * stepX : width / 2;
      const ratio = upper > 0 ? Math.min(v / upper, 1) : 0;
      const y = padTop + usable * (1 - ratio);
      return [x, y] as const;
    });
    const d = coords
      .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`)
      .join(' ');
    if (!close) return d;
    const lastX = coords[coords.length - 1][0];
    return `${d} L${lastX.toFixed(2)},${height - padBottom} L0,${height - padBottom} Z`;
  };

  const activeIndex = hover;

  return (
    <div style={{ position: 'relative', width: '100%' }}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        style={{ width: '100%', height, display: 'block', overflow: 'visible' }}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = (e.clientX - rect.left) / rect.width;
          setHover(Math.round(Math.max(0, Math.min(1, ratio)) * (pointCount - 1)));
        }}
        onTouchMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const x = e.touches[0].clientX - rect.left;
          const ratio = x / rect.width;
          setHover(Math.round(Math.max(0, Math.min(1, ratio)) * (pointCount - 1)));
        }}
      >
        <defs>
          {series.map((s, i) => (
            <linearGradient key={i} id={`grad-${i}-${s.color.replace('#', '')}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity="0.28" />
              <stop offset="100%" stopColor={s.color} stopOpacity="0.02" />
            </linearGradient>
          ))}
        </defs>

        {/* 水平参考线 */}
        {[0, 0.25, 0.5, 0.75, 1].map((r) => {
          const y = padTop + (height - padTop - padBottom) * r;
          return (
            <line
              key={r}
              x1={0}
              x2={width}
              y1={y}
              y2={y}
              stroke="currentColor"
              strokeOpacity={0.08}
              strokeWidth={0.4}
            />
          );
        })}

        {series.map((s, i) =>
          s.area ? (
            <path
              key={`area-${i}`}
              d={toPath(s.points, true)}
              fill={`url(#grad-${i}-${s.color.replace('#', '')})`}
              stroke="none"
            />
          ) : null,
        )}

        {series.map((s, i) => (
          <path
            key={`line-${i}`}
            d={toPath(s.points, false)}
            fill="none"
            stroke={s.color}
            strokeWidth={1.2}
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}

        {activeIndex !== null && pointCount > 1 && (
          <line
            x1={(activeIndex / (pointCount - 1)) * width}
            x2={(activeIndex / (pointCount - 1)) * width}
            y1={padTop}
            y2={height - padBottom}
            stroke="currentColor"
            strokeOpacity={0.28}
            strokeWidth={0.4}
            strokeDasharray="2 2"
          />
        )}
      </svg>

      {/* 图例 */}
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 4 }}>
        {series.map((s) => (
          <span key={s.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: s.color }} />
            {s.name}
            {activeIndex !== null && s.points[activeIndex] !== undefined && (
              <b style={{ fontVariantNumeric: 'tabular-nums' }}>
                {percent
                  ? `${s.points[activeIndex].toFixed(1)}%`
                  : s.points[activeIndex].toFixed(1)}
              </b>
            )}
          </span>
        ))}
        {activeIndex !== null && labels && labels[activeIndex] && (
          <span style={{ fontSize: 12, color: 'var(--dp-text-secondary)', marginLeft: 'auto' }}>
            {labels[activeIndex]}
          </span>
        )}
      </div>
    </div>
  );
}
