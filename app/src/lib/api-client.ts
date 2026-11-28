/**
 * Browser-side calls to the app's own API. Every state-changing request sends
 * Content-Type: application/json (required by guardStateChange, see lib/http.ts).
 */
import type { Category } from "./categories";

export interface DecisionPayload {
  category: Category;
  phase?: string;
  note?: string;
}

export interface SavedDecision {
  category: Category;
  phase?: string;
  note?: string;
  decidedAt: string;
}

export interface ConfirmResult {
  planId: string;
  applied: number;
  remaining: number;
}

export interface ViewerApi {
  saveDecision(slug: string, issueId: string, body: DecisionPayload): Promise<SavedDecision>;
  confirm(slug: string): Promise<ConfirmResult>;
}

async function readError(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { error?: unknown };
    if (typeof j.error === "string") return j.error;
  } catch {
    /* not JSON */
  }
  return `request failed (${res.status})`;
}

export const browserApi: ViewerApi = {
  async saveDecision(slug, issueId, body) {
    const res = await fetch(`/api/docs/${encodeURIComponent(slug)}/decisions/${encodeURIComponent(issueId)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await readError(res));
    return ((await res.json()) as { decision: SavedDecision }).decision;
  },
  async confirm(slug) {
    const res = await fetch(`/api/docs/${encodeURIComponent(slug)}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!res.ok) throw new Error(await readError(res));
    return (await res.json()) as ConfirmResult;
  },
};
