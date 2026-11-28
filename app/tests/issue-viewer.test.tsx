// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import IssueViewer, { type ViewerIssue } from "@/components/IssueViewer";
import type { ConfirmResult, SavedDecision, ViewerApi } from "@/lib/api-client";

afterEach(cleanup);

const ISSUES: ViewerIssue[] = [
  { id: "slow-login", title: "Slow login", html: "<p>Login takes <strong>9 s</strong>.</p>", card: "t_abc123", screenshots: [] },
  {
    id: "broken-nav",
    title: "Broken nav",
    html: "<p>Nav overflows.</p>",
    screenshots: [{ alt: "Nav on a phone", url: "/uploads/nav.png" }],
  },
  { id: "dark-mode", title: "Dark mode", html: "<p>Add it.</p>", screenshots: [] },
];

function makeApi(overrides: Partial<ViewerApi> = {}): ViewerApi & { saveDecision: ReturnType<typeof vi.fn>; confirm: ReturnType<typeof vi.fn> } {
  const saveDecision = vi.fn(async (_slug: string, _id: string, body: { category: SavedDecision["category"]; phase?: string; note?: string }): Promise<SavedDecision> => ({
    ...body,
    decidedAt: "2026-11-28T10:00:00.000Z",
  }));
  const confirm = vi.fn(async (): Promise<ConfirmResult> => ({ planId: "plan-abc12345-0123456789abcdef", applied: 1, remaining: 2 }));
  return { saveDecision, confirm, ...overrides } as never;
}

function setup(props: Partial<React.ComponentProps<typeof IssueViewer>> = {}, api = makeApi()) {
  const user = userEvent.setup();
  render(<IssueViewer slug="demo" title="Demo review" issues={ISSUES} initialDecisions={{}} api={api} {...props} />);
  return { user, api };
}

const counter = () => screen.getByTestId("issue-counter").textContent;

describe("issue navigation", () => {
  it("shows one issue at a time, starting with the first", () => {
    setup();
    expect(counter()).toBe("Issue 1 of 3");
    expect(screen.getByRole("heading", { level: 2, name: "Slow login" })).toBeTruthy();
    expect(screen.queryByText("Broken nav", { selector: "h2" })).toBeNull();
    expect(screen.getByText(/t_abc123/)).toBeTruthy();
  });

  it("Next and Previous walk through the issues and stop at the ends", async () => {
    const { user } = setup();
    const prev = screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement;
    const next = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);

    await user.click(next);
    expect(counter()).toBe("Issue 2 of 3");
    expect(screen.getByRole("heading", { level: 2, name: "Broken nav" })).toBeTruthy();

    await user.click(next);
    expect(counter()).toBe("Issue 3 of 3");
    expect(next.disabled).toBe(true);

    await user.click(prev);
    expect(counter()).toBe("Issue 2 of 3");
  });

  it("the numbered chips jump to an issue and mark the current one", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("button", { name: /^Issue 3:/ }));
    expect(counter()).toBe("Issue 3 of 3");
    expect(screen.getByRole("button", { name: /^Issue 3:/ }).getAttribute("aria-current")).toBe("step");
    expect(screen.getByRole("button", { name: /^Issue 1:/ }).getAttribute("aria-current")).toBeNull();
  });

  it("opens on initialIndex and clamps out-of-range values", () => {
    setup({ initialIndex: 2 });
    expect(counter()).toBe("Issue 3 of 3");
    cleanup();
    setup({ initialIndex: 99 });
    expect(counter()).toBe("Issue 3 of 3");
  });

  it("renders the screenshots of the current issue only", async () => {
    const { user } = setup();
    expect(screen.queryByRole("img")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Next" }));
    const img = screen.getByRole("img", { name: "Nav on a phone" }) as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/uploads/nav.png");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("keeps an unsaved note when moving away and back", async () => {
    const { user } = setup();
    await user.type(screen.getByLabelText(/Note/), "check later");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect((screen.getByLabelText(/Note/) as HTMLTextAreaElement).value).toBe("");
    await user.click(screen.getByRole("button", { name: "Previous" }));
    expect((screen.getByLabelText(/Note/) as HTMLTextAreaElement).value).toBe("check later");
  });
});

describe("category buttons", () => {
  it("offers exactly the four categories", () => {
    setup();
    const group = screen.getByRole("group", { name: "Category" });
    expect(within(group).getAllByRole("button").map((b) => b.textContent)).toEqual(["Phase", "Urgent", "Not urgent", "Ignored"]);
  });

  it("Urgent saves immediately, updates progress and marks the button pressed", async () => {
    const { user, api } = setup();
    expect(screen.getByTestId("progress").textContent).toBe("0 of 3 decided");
    await user.click(screen.getByRole("button", { name: "Urgent" }));
    await waitFor(() => expect(screen.getByTestId("progress").textContent).toBe("1 of 3 decided"));
    expect(api.saveDecision).toHaveBeenCalledWith("demo", "slow-login", { category: "urgent" });
    expect(screen.getByRole("button", { name: "Urgent" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Ignored" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("issue-status").textContent).toBe("Decided: Urgent");
  });

  it.each([
    ["Not urgent", "not-urgent"],
    ["Ignored", "ignored"],
  ])("%s sends category %s", async (label, category) => {
    const { user, api } = setup();
    await user.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(api.saveDecision).toHaveBeenCalledWith("demo", "slow-login", { category }));
  });

  it("sends the note together with the category, trimmed", async () => {
    const { user, api } = setup();
    await user.type(screen.getByLabelText(/Note/), "  after launch  ");
    await user.click(screen.getByRole("button", { name: "Not urgent" }));
    await waitFor(() => expect(api.saveDecision).toHaveBeenCalledWith("demo", "slow-login", { category: "not-urgent", note: "after launch" }));
  });

  it("Phase needs a name: no request until one is entered", async () => {
    const { user, api } = setup();
    await user.click(screen.getByRole("button", { name: "Phase" }));
    expect(api.saveDecision).not.toHaveBeenCalled();
    const save = screen.getByRole("button", { name: "Save phase" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    await user.type(screen.getByLabelText("Phase name"), "Phase 2");
    expect(save.disabled).toBe(false);
    await user.click(save);
    await waitFor(() => expect(api.saveDecision).toHaveBeenCalledWith("demo", "slow-login", { category: "phase", phase: "Phase 2" }));
    expect(screen.getByTestId("issue-status").textContent).toBe("Decided: Phase (Phase 2)");
    expect(screen.getByTestId("progress").textContent).toBe("1 of 3 decided");
  });

  it("Enter in the phase field saves", async () => {
    const { user, api } = setup();
    await user.click(screen.getByRole("button", { name: "Phase" }));
    await user.type(screen.getByLabelText("Phase name"), "Beta{Enter}");
    await waitFor(() => expect(api.saveDecision).toHaveBeenCalledWith("demo", "slow-login", { category: "phase", phase: "Beta" }));
  });

  it("changing a decision overwrites it and the count stays at 1", async () => {
    const { user, api } = setup();
    await user.click(screen.getByRole("button", { name: "Urgent" }));
    await waitFor(() => expect(screen.getByTestId("progress").textContent).toBe("1 of 3 decided"));
    await user.click(screen.getByRole("button", { name: "Ignored" }));
    await waitFor(() => expect(screen.getByTestId("issue-status").textContent).toBe("Decided: Ignored"));
    expect(api.saveDecision).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("progress").textContent).toBe("1 of 3 decided");
  });

  it("an edited note on a decided issue is saved with 'Save changes'", async () => {
    const { user, api } = setup({ initialDecisions: { "slow-login": { category: "urgent", decidedAt: "2026-11-27T10:00:00.000Z" } } });
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    await user.type(screen.getByLabelText(/Note/), "customer escalation");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.saveDecision).toHaveBeenCalledWith("demo", "slow-login", { category: "urgent", note: "customer escalation" }));
  });

  it("shows the server error and does not count the issue as decided", async () => {
    const api = makeApi({ saveDecision: vi.fn(async () => { throw new Error("phase is required when category is phase"); }) });
    const { user } = setup({}, api);
    await user.click(screen.getByRole("button", { name: "Urgent" }));
    expect((await screen.findByRole("alert")).textContent).toContain("phase is required");
    expect(screen.getByTestId("progress").textContent).toBe("0 of 3 decided");
  });
});

describe("confirm", () => {
  it("is disabled until something is decided and shows the remaining count", async () => {
    const { user } = setup();
    const confirm = () => screen.getByRole("button", { name: /^Confirm/ }) as HTMLButtonElement;
    expect(confirm().disabled).toBe(true);
    expect(confirm().textContent).toBe("Confirm 0 decided (3 remaining stay open)");

    await user.click(screen.getByRole("button", { name: "Urgent" }));
    await waitFor(() => expect(confirm().disabled).toBe(false));
    expect(confirm().textContent).toBe("Confirm 1 decided (2 remaining stay open)");
    expect(screen.getByTestId("remaining").textContent).toBe("2 remaining");
  });

  it("posts the confirm and reports the plan", async () => {
    const { user, api } = setup({ initialDecisions: { "slow-login": { category: "urgent", decidedAt: "2026-11-27T10:00:00.000Z" } } });
    await user.click(screen.getByRole("button", { name: /^Confirm 1 decided/ }));
    await waitFor(() => expect(api.confirm).toHaveBeenCalledWith("demo"));
    expect((await screen.findByTestId("confirmed")).textContent).toContain("plan-abc12345-0123456789abcdef");
  });

  it("says none remaining once every issue is decided", () => {
    const d = (category: SavedDecision["category"]): SavedDecision => ({ category, decidedAt: "2026-11-27T10:00:00.000Z" });
    setup({ initialDecisions: { "slow-login": d("urgent"), "broken-nav": d("ignored"), "dark-mode": d("not-urgent") } });
    expect(screen.getByRole("button", { name: /^Confirm/ }).textContent).toBe("Confirm 3 decided (none remaining)");
    expect(screen.getByTestId("progress").textContent).toBe("3 of 3 decided");
  });
});
