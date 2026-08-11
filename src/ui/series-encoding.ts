/**
 * One encoding per series, consumed by the marks *and* by the legend (design.md D2).
 *
 * The legend used to describe series by border-style while the bars distinguished them by fill
 * opacity, so nothing connected a legend entry to a segment. One descriptor is what keeps them
 * from drifting apart again: `key` names the encoding in both the mark's class and the swatch's,
 * so the correspondence is assertable rather than a matter of two files agreeing by habit.
 *
 * Opacity is kept *underneath* the texture rather than replaced by it: a sliver too small to show
 * a texture still differs in lightness. Lightness alone was the bug; lightness as a fallback is
 * not (spec: "Charts are readable without relying on color alone").
 *
 * Kept beside the plot frame rather than inside the charts, because both the frame's `<defs>` and
 * the charts' marks read it and neither owns it.
 */

export interface SeriesEncoding {
  /** Names the encoding in `chart-mark-<key>` and `chart-key-<key>`. */
  key: string;
  /** Stroke dash for line marks and for the legend's line swatch. */
  dash?: string;
  /** Suffix of the per-chart `<pattern>` id that fills area marks. */
  texture: 'plain' | 'diagonal' | 'cross' | 'dots';
  opacity: number;
}

export const SERIES_ENCODINGS: readonly SeriesEncoding[] = [
  { key: 'primary', texture: 'plain', opacity: 1 },
  { key: 'secondary', dash: '6 3', texture: 'diagonal', opacity: 0.85 },
  { key: 'tertiary', dash: '1 3', texture: 'cross', opacity: 0.7 },
  { key: 'quaternary', dash: '8 3 2 3', texture: 'dots', opacity: 0.55 },
];

/** The encoding for the nth series, wrapping so a chart with more series still draws. */
export function seriesEncoding(index: number): SeriesEncoding {
  return SERIES_ENCODINGS[index % SERIES_ENCODINGS.length]!;
}

/** Whether a chart's marks are strokes or fills, so its legend can show the same thing. */
export type LegendKind = 'line' | 'fill';
