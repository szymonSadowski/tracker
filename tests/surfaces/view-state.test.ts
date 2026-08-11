/**
 * A chart surface's query state (spec: analytics-dashboard "A viewer changes granularity").
 *
 * The rule under test is the one that kept being re-implemented per control and per page: a
 * control changes one field and carries the rest. The team view was fixed for granularity and the
 * personal view was not, because the two shared no code — so what is asserted here is the property
 * itself, once, for every control.
 */
import { describe, expect, it } from 'vitest';
import { chartView, parseGranularity, parsePeriodDays } from '../../src/ui/view-state';

const base = '/w/ws-1';

describe('reading the state', () => {
  it('falls back to 30 days for anything that is not an offered period', () => {
    expect(parsePeriodDays('7')).toBe(7);
    expect(parsePeriodDays('90')).toBe(90);
    expect(parsePeriodDays('365')).toBe(30);
    expect(parsePeriodDays(undefined)).toBe(30);
    expect(parsePeriodDays('; DROP TABLE')).toBe(30);
  });

  it('picks a granularity that gives a readable number of buckets for the period', () => {
    expect(parseGranularity(undefined, 7)).toBe('day');
    expect(parseGranularity(undefined, 30)).toBe('week');
    expect(parseGranularity(undefined, 365)).toBe('month');
    // An explicit choice re-buckets the same period; it never changes the period itself.
    expect(parseGranularity('month', 7)).toBe('month');
  });

  it('distinguishes an unchosen author selection from an empty one', () => {
    expect(chartView(base, {}).authors).toBeUndefined();
    expect(chartView(base, { authors: '' }).authors).toEqual([]);
    expect(chartView(base, { authors: 'a,b' }).authors).toEqual(['a', 'b']);
  });
});

describe('every control carries the whole state', () => {
  const view = chartView(base, {
    period: '90',
    granularity: 'day',
    churn: 'lines',
    authors: 'ada,grace',
    team: 'team-1',
  });

  it('keeps the churn unit when the granularity changes', () => {
    // The defect this module exists for: the personal view's granularity chips dropped `churn`,
    // silently resetting the churn chart from lines back to shares.
    const href = view.href({ granularity: 'week' });

    expect(href).toContain('granularity=week');
    expect(href).toContain('churn=lines');
    expect(href).toContain('period=90');
    expect(href).toContain('authors=ada%2Cgrace');
    expect(href).toContain('team=team-1');
  });

  it('keeps the granularity, churn unit and authors when the period changes', () => {
    const href = view.href({ days: 7 });

    expect(href).toContain('period=7');
    expect(href).toContain('granularity=day');
    expect(href).toContain('churn=lines');
    expect(href).toContain('authors=ada%2Cgrace');
  });

  it('keeps everything else when the churn unit is toggled', () => {
    const href = view.href({ churn: 'shares' });

    expect(href).not.toContain('churn=lines');
    expect(href).toContain('granularity=day');
    expect(href).toContain('authors=ada%2Cgrace');
  });

  it('keeps everything else when the team changes', () => {
    const href = view.href({ team: 'team-2' });

    expect(href).toContain('team=team-2');
    expect(href).toContain('granularity=day');
    expect(href).toContain('churn=lines');
  });

  it('links back to its own surface, not another', () => {
    // A control on the personal view cannot link to the team view by forgetting a base path.
    expect(chartView('/w/ws-1/me', {}).href({ days: 7 })).toBe('/w/ws-1/me?period=7');
  });
});

describe('the author selection', () => {
  it('stays expressible when the last author is deselected', () => {
    const view = chartView(base, { authors: 'ada' });
    const href = view.toggleAuthor('ada', ['ada']).href();

    // `authors=` and no parameter at all are different states: without the empty parameter the
    // surface would fall back to its default and redraw the line the viewer just removed.
    const params = new URL(href, 'https://tracker.test').searchParams;
    expect(params.get('authors')).toBe('');
    expect(chartView(base, { authors: params.get('authors')! }).authors).toEqual([]);
  });

  it('drops ids that no longer appear in the period rather than holding them in the URL', () => {
    const view = chartView(base, { authors: 'ada,gone,grace' });

    expect(view.withKnownAuthors(['ada', 'grace'], 4).authors).toEqual(['ada', 'grace']);
  });

  it('caps the selection at the maximum the surface draws', () => {
    const view = chartView(base, { authors: 'a,b,c,d,e,f' });

    expect(view.withKnownAuthors(['a', 'b', 'c', 'd', 'e', 'f'], 4).authors).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
  });

  it('leaves an unchosen selection unchosen', () => {
    expect(chartView(base, {}).withKnownAuthors(['a'], 4).authors).toBeUndefined();
  });
});

describe('the links a surface produces', () => {
  it('omits a field the viewer never chose, so a shared link says only what it means', () => {
    expect(chartView(base, {}).href()).toBe(base);
  });

  it('carries period and team into a drill-through, plus that surface’s own filters', () => {
    const href = chartView(base, { period: '7', team: 'team-1' }).drillThrough('/w/ws-1/pulls', {
      author: 'ada',
    });

    expect(href).toContain('period=7');
    expect(href).toContain('team=team-1');
    expect(href).toContain('author=ada');
  });
});
