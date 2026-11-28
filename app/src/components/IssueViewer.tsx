"use client";

import { useMemo, useState } from "react";
import { browserApi, type ConfirmResult, type SavedDecision, type ViewerApi } from "@/lib/api-client";
import { CATEGORIES, CATEGORY_LABELS, type Category } from "@/lib/categories";

export interface ViewerIssue {
  id: string;
  title: string;
  /** Allowlist-sanitised HTML produced at publish time. */
  html: string;
  card?: string;
  screenshots: { alt: string; url: string }[];
}

export type ViewerDecisions = Record<string, SavedDecision>;

interface Props {
  slug: string;
  title: string;
  issues: ViewerIssue[];
  initialDecisions: ViewerDecisions;
  initialIndex?: number;
  api?: ViewerApi;
}

interface Draft {
  category?: Category;
  phase?: string;
  note?: string;
}

export default function IssueViewer({ slug, title, issues, initialDecisions, initialIndex = 0, api = browserApi }: Props) {
  const total = issues.length;
  const [index, setIndex] = useState(() => Math.min(Math.max(initialIndex, 0), Math.max(total - 1, 0)));
  const [decisions, setDecisions] = useState<ViewerDecisions>(initialDecisions);
  // Drafts are per issue so moving back and forth never loses typing.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<ConfirmResult | null>(null);

  const decidedCount = useMemo(() => issues.filter((i) => Object.hasOwn(decisions, i.id)).length, [issues, decisions]);
  const remaining = total - decidedCount;

  if (total === 0) return <p role="status">This document has no issues.</p>;

  const issue = issues[index];
  const saved = Object.hasOwn(decisions, issue.id) ? decisions[issue.id] : undefined;
  const draft: Draft = Object.hasOwn(drafts, issue.id) ? drafts[issue.id] : {};
  const selected: Category | undefined = draft.category ?? saved?.category;
  const phase = draft.phase ?? saved?.phase ?? "";
  const note = draft.note ?? saved?.note ?? "";
  const dirty =
    saved !== undefined &&
    selected !== undefined &&
    (selected !== saved.category || (selected === "phase" && phase.trim() !== (saved.phase ?? "")) || note.trim() !== (saved.note ?? ""));

  function patchDraft(p: Draft) {
    const id = issue.id;
    setDrafts((d) => ({ ...d, [id]: { ...(Object.hasOwn(d, id) ? d[id] : {}), ...p } }));
  }

  function go(to: number) {
    setError(null);
    setIndex(Math.min(Math.max(to, 0), total - 1));
  }

  async function save(category: Category) {
    const id = issue.id;
    const cleanPhase = phase.trim();
    const cleanNote = note.trim();
    setBusy(true);
    setError(null);
    try {
      const body = {
        category,
        ...(category === "phase" ? { phase: cleanPhase } : {}),
        ...(cleanNote ? { note: cleanNote } : {}),
      };
      const result = await api.saveDecision(slug, id, body);
      setDecisions((d) => ({ ...d, [id]: result }));
      setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== id)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not save the decision");
    } finally {
      setBusy(false);
    }
  }

  function onCategory(category: Category) {
    patchDraft({ category });
    // A phase needs a name first: show the phase input instead of saving.
    if (category === "phase" && phase.trim() === "") {
      setError(null);
      return;
    }
    void save(category);
  }

  async function onConfirm() {
    setBusy(true);
    setError(null);
    try {
      setConfirmed(await api.confirm(slug));
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not confirm");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="viewer">
      <header className="viewer-head">
        <h1>{title}</h1>
        <p className="progress" role="status" aria-live="polite" data-testid="progress">
          {decidedCount} of {total} decided
        </p>
        <progress max={total} value={decidedCount} aria-label="decision progress" />
      </header>

      <nav className="issue-nav" aria-label="Issues">
        <ol>
          {issues.map((it, n) => {
            const done = Object.hasOwn(decisions, it.id);
            return (
              <li key={it.id}>
                <button
                  type="button"
                  className={`chip${n === index ? " current" : ""}${done ? " done" : ""}`}
                  aria-current={n === index ? "step" : undefined}
                  aria-label={`Issue ${n + 1}: ${it.title}${done ? " (decided)" : ""}`}
                  onClick={() => go(n)}
                >
                  {n + 1}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <article className="issue" aria-labelledby="issue-title">
        <p className="issue-counter" data-testid="issue-counter">
          Issue {index + 1} of {total}
        </p>
        <h2 id="issue-title">{issue.title}</h2>
        {issue.card ? (
          <p className="card-ref">
            Linked card: <code>{issue.card}</code>
          </p>
        ) : (
          <p className="card-ref muted">No linked card: confirming creates a new one.</p>
        )}
        {/* html is sanitised at publish time (allowlist AST sanitiser), never the raw document. */}
        <div className="issue-body" dangerouslySetInnerHTML={{ __html: issue.html }} />
        {issue.screenshots.length > 0 && (
          <div className="shots">
            {issue.screenshots.map((s) => (
              <figure key={s.url}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={s.url} alt={s.alt || `Screenshot for ${issue.title}`} loading="lazy" referrerPolicy="no-referrer" />
                {s.alt ? <figcaption>{s.alt}</figcaption> : null}
              </figure>
            ))}
          </div>
        )}
      </article>

      <section className="decide" aria-label="Decision">
        <div className="cats" role="group" aria-label="Category">
          {CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              className={`cat cat-${c}${selected === c ? " active" : ""}`}
              aria-pressed={selected === c}
              disabled={busy}
              onClick={() => onCategory(c)}
            >
              {CATEGORY_LABELS[c]}
            </button>
          ))}
        </div>

        {selected === "phase" && (
          <div className="field">
            <label htmlFor="phase">Phase name</label>
            <div className="row">
              <input
                id="phase"
                value={phase}
                maxLength={80}
                placeholder="e.g. Phase 2"
                onChange={(e) => patchDraft({ phase: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && phase.trim() !== "" && !busy) void save("phase");
                }}
              />
              <button type="button" disabled={busy || phase.trim() === ""} onClick={() => void save("phase")}>
                Save phase
              </button>
            </div>
          </div>
        )}

        <div className="field">
          <label htmlFor="note">Note (optional)</label>
          <textarea id="note" rows={3} maxLength={2000} value={note} onChange={(e) => patchDraft({ note: e.target.value })} />
          {dirty && selected && (
            <button
              type="button"
              disabled={busy || (selected === "phase" && phase.trim() === "")}
              onClick={() => void save(selected)}
            >
              Save changes
            </button>
          )}
        </div>

        <p className="status" data-testid="issue-status">
          {saved ? `Decided: ${CATEGORY_LABELS[saved.category]}${saved.phase ? ` (${saved.phase})` : ""}` : "Not decided yet"}
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>

      <div className="pager">
        <button type="button" onClick={() => go(index - 1)} disabled={index === 0}>
          Previous
        </button>
        <button type="button" onClick={() => go(index + 1)} disabled={index === total - 1}>
          Next
        </button>
      </div>

      <section className="confirm" aria-label="Confirm">
        <button type="button" className="primary" disabled={busy || decidedCount === 0} onClick={() => void onConfirm()}>
          {`Confirm ${decidedCount} decided`}
          {remaining > 0 ? ` (${remaining} remaining stay open)` : " (none remaining)"}
        </button>
        <p className="muted" data-testid="remaining">
          {remaining} remaining
        </p>
        {confirmed && (
          <p className="ok" role="status" data-testid="confirmed">
            Plan {confirmed.planId} saved: {confirmed.applied} decided, {confirmed.remaining} remaining (pending apply).
          </p>
        )}
      </section>
    </div>
  );
}
