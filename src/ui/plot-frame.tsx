/**
 * The plot frame: everything a chart draws that is not its marks (design.md D7).
 *
 * The value scale, the gridlines and their axis labels, the baseline, the coverage hatch, and the
 * SVG viewport were re-derived in each chart, which meant the rules that make a chart honest — an
 * uncovered span is hatched, a gridline carries its value, the scale is a nice round ceiling — had
 * one copy per chart and could drift apart. They are stated once here, and each chart supplies
 * only what it draws inside the frame.
 *
 * Marks receive the scale rather than the geometry, so a chart cannot invent its own mapping from
 * value to pixel.
 */
import type { ReactNode } from 'react';
import { SERIES_ENCODINGS } from './series-encoding';

const VIEW_WIDTH = 720;
const VIEW_HEIGHT = 220;
const PADDING = { top: 12, right: 12, bottom: 28, left: 44 };

/** Horizontal gridlines above the baseline, each carrying its value in the axis gutter. */
const GRID_DIVISIONS = 4;

export const PLOT = {
  viewWidth: VIEW_WIDTH,
  viewHeight: VIEW_HEIGHT,
  padding: PADDING,
  width: VIEW_WIDTH - PADDING.left - PADDING.right,
  height: VIEW_HEIGHT - PADDING.top - PADDING.bottom,
  /** Where a bucket label sits, below the baseline. */
  labelBaseline: VIEW_HEIGHT - 8,
} as const;

/** A round ceiling, so the top gridline is a number a reader can hold. */
export function niceMax(values: readonly number[]): number {
  const max = Math.max(0, ...values);
  if (max === 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(max));
  return Math.ceil(max / magnitude) * magnitude;
}

/** The mapping from value to pixel, and the gridlines that make it readable. */
export interface PlotScale {
  /** The plot's ceiling. */
  max: number;
  y: (value: number) => number;
  /** The y of zero — the baseline every mark is measured from. */
  baseline: number;
  gridValues: number[];
  width: number;
  height: number;
}

export function plotScale(max: number): PlotScale {
  const y = (value: number) => PADDING.top + PLOT.height - (value / max) * PLOT.height;
  return {
    max,
    y,
    baseline: PADDING.top + PLOT.height,
    gridValues: Array.from({ length: GRID_DIVISIONS }, (_, i) => (max * (i + 1)) / GRID_DIVISIONS),
    width: PLOT.width,
    height: PLOT.height,
  };
}

/** SVG ids have to be unique within the document, so every chart namespaces its own. */
export function chartId(title: string): string {
  return title.replace(/\W+/g, '-').toLowerCase();
}

/**
 * Enough bucket labels to locate a point along the axis, thinned so they cannot collide. The last
 * bucket is always labelled, and a label that would crowd it is dropped rather than drawn.
 */
export function labelledIndices(count: number): number[] {
  const step = Math.max(1, Math.ceil(count / 6));
  return Array.from({ length: count }, (_, index) => index).filter(
    (index) => index === count - 1 || (index % step === 0 && count - 1 - index > step / 2),
  );
}

/** The hatch uncovered spans are filled with, defined once per chart. */
function Hatch({ id }: { id: string }) {
  return (
    <defs>
      <pattern
        id={id}
        width="6"
        height="6"
        patternUnits="userSpaceOnUse"
        patternTransform="rotate(45)"
      >
        <rect width="6" height="6" fill="var(--bg)" />
        <line x1="0" y1="0" x2="0" y2="6" stroke="var(--border)" strokeWidth="2" />
      </pattern>
    </defs>
  );
}

/**
 * The series textures area marks are filled with, namespaced per chart as the hatch is. A genuine
 * texture survives greyscale and low-vision viewing in a way three steps of one accent's lightness
 * does not.
 */
function SeriesTextures({ prefix }: { prefix: string }) {
  return (
    <defs>
      {SERIES_ENCODINGS.map((encoding) => (
        <pattern
          key={encoding.key}
          id={`${prefix}-${encoding.texture}`}
          width="6"
          height="6"
          patternUnits="userSpaceOnUse"
        >
          <rect width="6" height="6" fill="var(--accent)" />
          {encoding.texture === 'diagonal' ? (
            <path d="M0,6 L6,0" stroke="var(--surface)" strokeWidth="1.5" />
          ) : null}
          {encoding.texture === 'cross' ? (
            <path d="M0,6 L6,0 M0,0 L6,6" stroke="var(--surface)" strokeWidth="1.2" />
          ) : null}
          {encoding.texture === 'dots' ? (
            <circle cx="3" cy="3" r="1.6" fill="var(--surface)" />
          ) : null}
        </pattern>
      ))}
    </defs>
  );
}

export interface PlotSurfaceProps {
  title: string;
  scale: PlotScale;
  /** Formats a gridline's value for the axis gutter. */
  format: (value: number | null) => string;
  /** Namespaced hatch id, from {@link hatchIdFor}. Marks fill uncovered spans with it. */
  hatchId: string;
  /** Namespaced texture id prefix. Omit on a chart whose marks are strokes. */
  textureId?: string;
  /**
   * Drawn before the gridlines, so a hatched span sits underneath the scale rather than over it.
   * A chart that hatches per-bar draws its own inside `children` instead.
   */
  underlay?: ReactNode;
  /** The marks. */
  children: ReactNode;
  /** The horizontal axis labels, positioned by the chart that knows what its x means. */
  axis?: ReactNode;
}

/**
 * The SVG viewport, the scale, and the baseline. Everything drawn inside is a mark.
 *
 * The accessible name points at the value table each chart renders beside it: the SVG is not the
 * record of the numbers, the table is.
 */
export function PlotSurface({
  title,
  scale,
  format,
  hatchId,
  textureId,
  underlay,
  children,
  axis,
}: PlotSurfaceProps) {
  return (
    <svg
      className="chart-svg"
      viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label={`${title}. The underlying values follow in a table.`}
    >
      <Hatch id={hatchId} />
      {textureId ? <SeriesTextures prefix={textureId} /> : null}
      {underlay}
      {/* A scale to read a mark against. Two labels — the maximum and zero — would leave
          everything between them to be estimated against nothing. */}
      {scale.gridValues.map((value) => (
        <g key={`g-${value}`}>
          <line
            className="chart-grid"
            x1={PADDING.left}
            y1={scale.y(value)}
            x2={VIEW_WIDTH - PADDING.right}
            y2={scale.y(value)}
          />
          <text x="4" y={scale.y(value) + 4} className="chart-axis">
            {format(value)}
          </text>
        </g>
      ))}
      <line
        x1={PADDING.left}
        y1={scale.baseline}
        x2={VIEW_WIDTH - PADDING.right}
        y2={scale.baseline}
        stroke="var(--border)"
      />
      <text x="4" y={scale.baseline + 4} className="chart-axis">
        0
      </text>
      {children}
      {axis}
    </svg>
  );
}

/** Ids for one chart's `<defs>`, namespaced by its title. */
export function hatchIdFor(title: string): string {
  return `hatch-${chartId(title)}`;
}

export function textureIdFor(title: string): string {
  return `texture-${chartId(title)}`;
}
