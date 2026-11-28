/**
 * SPEC F2 categories. Kept free of imports so client components can use it
 * without pulling the Markdown parser into the browser bundle.
 */
export const CATEGORIES = ["phase", "urgent", "not-urgent", "ignored"] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
  phase: "Phase",
  urgent: "Urgent",
  "not-urgent": "Not urgent",
  ignored: "Ignored",
};
