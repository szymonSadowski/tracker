/**
 * Content addressing for AI results (design D7).
 *
 * Two features hash different things — classification reads titles, bodies, commit messages, and
 * paths; insights read those *plus* the pull request's commit oids, because the oids change if
 * and only if the diff does. So this is a helper over an explicit field list rather than a shared
 * function with a fixed one.
 *
 * The point of the hash is that staleness is decided from stored data alone: an unchanged pull
 * request at the current revision never reaches a provider, and no diff is fetched to find that
 * out (spec: pr-insights "Staleness is determined without retrieving the diff").
 */
import { createHash } from 'node:crypto';

/**
 * A stable digest over exactly the fields given.
 *
 * Keys are sorted so the digest does not depend on the order a caller happened to write them in.
 * Values are taken as supplied: whether a list's order is part of a change's identity is the
 * caller's judgement, not this function's — a caller that wants order-insensitivity sorts the
 * list itself, as the classification input does for changed paths.
 */
export function contentDigest(fields: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(fields).sort()) normalized[key] = fields[key];
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
