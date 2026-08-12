/**
 * The two cells a pull request row gives its insight (design D9, D12, D15).
 *
 * They live here rather than inside `app/w/[workspaceId]/pulls/page.tsx` for one reason: a
 * component inside a page module cannot be rendered by anything else, so the only way to check what
 * a row actually shows was to read the page source and match a regular expression against it. The
 * rule these carry — *the control appears only where there is something to ask for, and rendering
 * it starts nothing* — is worth more than a `toContain` on a JSX string.
 *
 * Both take a {@link ComplexityDisplay} decided once per row, so the band and the description
 * cannot report different states for the same pull request. The server actions arrive as props,
 * already bound to their workspace: these components decide *whether* a control appears, never what
 * it is allowed to do. Authorization is re-checked inside the action itself (design D10).
 */
import type { ReactNode } from 'react';
import type { ComplexityDisplay } from '../surfaces/pull-request-row';
import { UNAVAILABLE } from './format';

/**
 * One row's insight description, in its own column and wrapped rather than truncated (design D15).
 *
 * It used to live inside the complexity cell on a single 22rem line with an ellipsis — right while
 * it was a hint attached to a band, and wrong once it became the part people read: a sentence in a
 * cell sized for a chip can only ever be a preview of itself. The row grows to fit it instead.
 *
 * The three non-insight states are the same facts the complexity cell reports, worded for a
 * description rather than a score.
 */
export function InsightCell({ display }: { display: ComplexityDisplay }): ReactNode {
  if (display.kind === 'pending') {
    return <span className="muted">{display.stage === 'requested' ? 'Queued' : 'Pending'}</span>;
  }
  if (display.kind === 'absent' || display.description === null) {
    return <span className="muted">{UNAVAILABLE}</span>;
  }
  return <p className="insight-description">{display.description}</p>;
}

/**
 * One row's complexity: the band chip, and the expansion that qualifies it — score, rationale,
 * partial-view note, owner override, analyze control.
 *
 * The description is not here; it is the column next door, which is the whole of design D15. One
 * row keeps one expansion, and it stays on the value it explains.
 *
 * A native `<details>`, so the expansion ships no client JavaScript, makes no request, and
 * certainly triggers no model call — the page rendering this is a server component and stays one
 * (design D1, D10). Everything shown is a stored value.
 */
export function ComplexityCell({
  display,
  pullRequestId,
  /**
   * Bound to its workspace by the page. Absent means no control: insights are off here, or no
   * provider is configured, and nothing rendered can enqueue anything on its own.
   */
  analyzeAction,
  /** Bound likewise, and passed only for an owner. The action re-checks that itself regardless. */
  overrideAction,
}: {
  display: ComplexityDisplay;
  pullRequestId: string;
  analyzeAction?: (formData: FormData) => void | Promise<void>;
  overrideAction?: (formData: FormData) => void | Promise<void>;
}): ReactNode {
  // Clicking this enqueues a job and returns — it never waits on a model (design D1, D12). On a row
  // that already has an insight it asks for a second look, and the existing one stays on screen
  // until the new result replaces it, so the label says which of the two it is.
  const analyze =
    display.canAnalyze && analyzeAction ? (
      <form className="analyze" action={analyzeAction}>
        <input type="hidden" name="pullRequestId" value={pullRequestId} />
        <button type="submit">{display.kind === 'insight' ? 'Re-analyze' : 'AI Analyze'}</button>
      </form>
    ) : null;

  const override = overrideAction ? (
    // A plain form posting a score to a server action, which re-checks owner access itself. The
    // control being rendered is not the authorization (design D10).
    <form className="complexity-override" action={overrideAction}>
      <input type="hidden" name="pullRequestId" value={pullRequestId} />
      <label>
        Set complexity
        <select
          name="score"
          defaultValue={String(display.kind === 'insight' ? (display.score ?? 3) : 3)}
        >
          {[1, 2, 3, 4, 5].map((score) => (
            <option key={score} value={score}>
              {score}
            </option>
          ))}
        </select>
      </label>
      <button type="submit">Save</button>
    </form>
  ) : null;

  /**
   * *Pending* and *unavailable* are different claims: one says an insight is coming, the other says
   * none is (spec: "An entry is awaiting its insight").
   *
   * A request that has not reached a worker yet says *Queued* rather than *Pending* — it is the
   * acknowledgement of the click, and it appears on the very next render because the queued job is
   * what the row is read against. Saying *Pending* for it would claim a model has the change when
   * the queue has only the request; the wait between the two is minutes, not milliseconds.
   */
  if (display.kind === 'pending') {
    return <span className="muted">{display.stage === 'requested' ? 'Queued' : 'Pending'}</span>;
  }

  if (display.kind === 'absent') {
    /**
     * Nobody has asked. The control *is* the state — an `AI Analyze` button says "no insight, and
     * you can have one" more directly than the words "Not available" sitting next to it, and the
     * two together wrapped the cell onto two cramped lines for no added meaning.
     *
     * The expandable disclosure survives only where it carries something: a reason the last attempt
     * failed, or an owner's manual override. With nothing to expand and no control to offer, the
     * cell is the plain unavailable text.
     */
    const detail = display.failureReason ? (
      <details className="complexity">
        <summary>{UNAVAILABLE}</summary>
        <div className="complexity-detail">
          <p className="muted">
            No insight is available for this pull request: {display.failureReason}
          </p>
          {override}
        </div>
      </details>
    ) : null;

    if (analyze) {
      return (
        <div className="complexity-absent">
          {analyze}
          {detail}
        </div>
      );
    }
    return (
      detail ?? (
        <div className="complexity-absent">
          <span className="muted">{UNAVAILABLE}</span>
          {override}
        </div>
      )
    );
  }

  return (
    <details className="complexity">
      {/*
        The band, and the score beside it. The description used to sit here on one truncated line
        and is now the Insights column (design D15); the score takes its place in the summary so the
        chip is not a lone unlabelled control with nothing to say it opens.
      */}
      <summary>
        <span className={`chip band-${display.band}`}>{display.band}</span>{' '}
        <span className="muted complexity-score">{display.score} of 5</span>
      </summary>
      <div className="complexity-detail">
        <p className="muted">
          Complexity {display.score} of 5
          {display.correctedByOwner ? ' — set by a workspace owner' : ''}
        </p>
        {display.rationale ? <p className="muted">{display.rationale}</p> : null}
        {display.truncated ? (
          <p className="muted">
            Formed from part of the change: some files or content were omitted by size limits or
            excluded paths.
          </p>
        ) : null}
        {/* Said here rather than in the summary: what the row shows is still the current answer,
            and the fact that a newer one is being computed is detail, not a change of state. */}
        {display.reanalyzing ? (
          <p className="muted">Being analyzed again. This is the previous result until it lands.</p>
        ) : null}
        <p className="muted">A generated summary of the change, not review feedback.</p>
        {analyze}
        {override}
      </div>
    </details>
  );
}
