import Link from "next/link";
import { CATEGORIES, CATEGORY_LABELS } from "@/lib/categories";
import { listDecisionRows, listDocRows } from "@/lib/dashboard";
import { DOC_STATUSES, parseFilters, type DocRow } from "@/lib/filters";
import { PLAN_STATUSES } from "@/lib/plan";
import { ValidationError } from "@/lib/validation";

export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;

function first(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

function day(iso: string): string {
  return iso.slice(0, 10);
}

function categorySummary(row: DocRow): string {
  const parts = CATEGORIES.filter((c) => row.categories[c] > 0).map((c) => `${CATEGORY_LABELS[c]} ${row.categories[c]}`);
  return parts.length ? parts.join(", ") : "none yet";
}

export default async function Dashboard({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const values = {
    slug: first(sp.slug),
    category: first(sp.category),
    status: first(sp.status),
    from: first(sp.from),
    to: first(sp.to),
    q: first(sp.q),
  };

  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(values)) if (v) params.set(k, v);

  let error: string | null = null;
  let rows: DocRow[] = [];
  let decisions: Awaited<ReturnType<typeof listDecisionRows>> = [];
  try {
    const filters = parseFilters(params);
    rows = await listDocRows(filters);
    decisions = await listDecisionRows(rows, filters);
  } catch (e) {
    if (e instanceof ValidationError) error = e.message;
    else throw e;
  }

  return (
    <main>
      <h1>Design approvals</h1>

      <form method="get" action="/" className="filters" aria-label="Filters">
        <label>
          Slug
          <input name="slug" defaultValue={values.slug} placeholder="exact slug" />
        </label>
        <label>
          Category
          <select name="category" defaultValue={values.category}>
            <option value="">any</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABELS[c]}
              </option>
            ))}
            <option value="remaining">Remaining</option>
          </select>
        </label>
        <label>
          Status
          <select name="status" defaultValue={values.status}>
            <option value="">any</option>
            {[...DOC_STATUSES, ...PLAN_STATUSES].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label>
          From
          <input name="from" type="date" defaultValue={values.from} />
        </label>
        <label>
          To
          <input name="to" type="date" defaultValue={values.to} />
        </label>
        <label>
          Text
          <input name="q" type="search" defaultValue={values.q} placeholder="title, issue, note" />
        </label>
        <div className="filter-actions">
          <button type="submit" className="primary">
            Apply filters
          </button>
          <Link href="/" className="button">
            Reset
          </Link>
        </div>
      </form>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <h2>Documents ({rows.length})</h2>
      {rows.length === 0 && !error ? (
        <p className="muted">No documents match.</p>
      ) : (
        <div className="table-wrap">
          <table className="grid" aria-label="Documents">
            <thead>
              <tr>
                <th>Document</th>
                <th>Board</th>
                <th>Published</th>
                <th>Progress</th>
                <th>Categories</th>
                <th>Status</th>
                <th>Plan</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.slug}>
                  <td data-label="Document">
                    <Link href={`/docs/${r.slug}`}>{r.title}</Link>
                    <br />
                    <code>{r.slug}</code>
                  </td>
                  <td data-label="Board">
                    <code>{r.board}</code>
                  </td>
                  <td data-label="Published">{day(r.publishedAt)}</td>
                  <td data-label="Progress">
                    {r.decided} of {r.issues} decided ({r.remaining} remaining)
                  </td>
                  <td data-label="Categories">{categorySummary(r)}</td>
                  <td data-label="Status">
                    <span className={`badge badge-${r.status}`}>{r.status}</span>
                  </td>
                  <td data-label="Plan">{r.planStatus ? <span className={`badge badge-${r.planStatus}`}>{r.planStatus}</span> : "not confirmed"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Decisions ({decisions.length})</h2>
      {decisions.length === 0 && !error ? (
        <p className="muted">No decisions yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="grid" aria-label="Decisions">
            <thead>
              <tr>
                <th>Issue</th>
                <th>Category</th>
                <th>Phase</th>
                <th>Note</th>
                <th>Decided</th>
              </tr>
            </thead>
            <tbody>
              {decisions.map((d) => (
                <tr key={`${d.slug}/${d.issueId}`}>
                  <td data-label="Issue">
                    <Link href={`/docs/${d.slug}`}>{d.issueTitle}</Link>
                    <br />
                    <code>{d.slug}</code>
                  </td>
                  <td data-label="Category">
                    <span className={`badge badge-${d.category}`}>{CATEGORY_LABELS[d.category]}</span>
                  </td>
                  <td data-label="Phase">{d.phase ?? ""}</td>
                  <td data-label="Note">{d.note ?? ""}</td>
                  <td data-label="Decided">{day(d.decidedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
