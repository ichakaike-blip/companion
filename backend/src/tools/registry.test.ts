import { describe, expect, it } from "vitest";
import { NOW, seededRepo, TZ, UID } from "../test/fixtures.js";
import { applyProposal, dismissProposal, runTool, TOOL_SPECS, type ToolContext } from "./registry.js";

function ctx(repo = seededRepo()): ToolContext & { repo: ReturnType<typeof seededRepo> } {
  return { uid: UID, repo, timeZone: TZ, source: "chat", now: NOW };
}

describe("tool specs", () => {
  it("exposes JSON schemas the models can read", () => {
    const meals = TOOL_SPECS.find((t) => t.name === "get_meals")!;
    expect(meals.inputSchema).toMatchObject({ type: "object", required: ["date"] });
    expect(TOOL_SPECS.filter((t) => t.kind === "write").map((t) => t.name)).toEqual(["update_goal", "move_block", "log_meal", "tag_transaction", "log_transaction", "explain_balance_change", "edit_transaction", "delete_transaction", "exclude_transaction", "undo_balance_explanation", "add_task", "cancel_task", "add_goal", "save_draft"]);
  });
});

describe("read tools", () => {
  it("returns meals with a day total", async () => {
    const r = (await runTool("get_meals", { date: "2026-11-10" }, ctx())) as { total_kcal: number; meals: unknown[] };
    expect(r.total_kcal).toBe(2041);
    expect(r.meals).toHaveLength(2);
  });

  it("returns an error object for bad input instead of throwing", async () => {
    expect(await runTool("get_meals", { date: "10 Nov" }, ctx())).toMatchObject({ error: expect.stringContaining("YYYY-MM-DD") });
    expect(await runTool("nope", {}, ctx())).toEqual({ error: "unknown tool nope" });
  });
});

describe("write tools only propose", () => {
  it("move_block creates a pending proposal and leaves the timetable alone", async () => {
    const c = ctx();
    const seen: string[] = [];
    c.onProposal = (p) => seen.push(p.summary);
    const r = (await runTool("move_block", { day: "wednesday", block: "gym", new_start: "18:00" }, c)) as Record<string, string>;
    expect(r.status).toBe("proposed");
    expect(r.summary).toBe("Move Wed Gym from 07:00–08:00 to 18:00–19:00");
    expect(seen).toEqual([r.summary]);
    expect((await c.repo.getTimetable(UID)).Wed![0]).toMatchObject({ title: "Gym", start: "07:00" });
    expect(await c.repo.listProposals(UID, "pending")).toHaveLength(1);
  });

  it("rejects ambiguous or unknown targets with a helpful message", async () => {
    expect(await runTool("update_goal", { goal_name: "piano", weekly_hours: 3 }, ctx()))
      .toMatchObject({ error: expect.stringContaining("Goals: Lose fat, Data science course, Gym") });
    expect(await runTool("move_block", { day: "Fri", block: "gym", new_start: "18:00" }, ctx()))
      .toMatchObject({ error: expect.stringContaining("Fri has: nothing") });
    expect(await runTool("update_goal", { goal_name: "Gym" }, ctx()))
      .toMatchObject({ error: expect.stringContaining("weekly_hours or sessions_per_week") });
  });

  it("log_meal defaults to today in the user's timezone", async () => {
    const r = (await runTool("log_meal", { slot: "lunch", food: "2 wraps of eba with egusi", kcal: 900 }, ctx())) as Record<string, string>;
    expect(r.summary).toBe("Log lunch on 2026-11-15: 2 wraps of eba with egusi, 900 kcal");
  });
});

describe("apply and dismiss", () => {
  it("applies once, then refuses a second tap", async () => {
    const c = ctx();
    const r = (await runTool("move_block", { day: "Wed", block: "Gym", new_start: "18:00" }, c)) as Record<string, string>;
    const first = await applyProposal(r.proposal_id!, c);
    expect(first.ok).toBe(true);
    const wed = (await c.repo.getTimetable(UID)).Wed!;
    expect(wed.map((b) => `${b.title} ${b.start}`)).toEqual(["Work 09:00", "Gym 18:00", "Course block 19:00"]);
    expect(await applyProposal(r.proposal_id!, c)).toMatchObject({ ok: false, status: 409 });
  });

  it("updates a goal on apply", async () => {
    const c = ctx();
    const r = (await runTool("update_goal", { goal_name: "data science", weekly_hours: 7 }, c)) as Record<string, string>;
    expect(r.summary).toBe("Data science course: 5 → 7 hours a week");
    await applyProposal(r.proposal_id!, c);
    expect((await c.repo.listGoals(UID)).find((g) => g.id === "g-ds")?.weeklyHours).toBe(7);
  });

  it("dismiss leaves data unchanged and blocks a later apply", async () => {
    const c = ctx();
    const r = (await runTool("log_meal", { slot: "snack", food: "chin chin", kcal: 250 }, c)) as Record<string, string>;
    expect(await dismissProposal(r.proposal_id!, c)).toBe(true);
    expect(await applyProposal(r.proposal_id!, c)).toMatchObject({ ok: false, status: 409 });
    expect(await c.repo.listMeals(UID, "2026-11-15")).toHaveLength(0);
  });

  it("marks the proposal failed if the target disappeared before apply", async () => {
    const c = ctx();
    const r = (await runTool("move_block", { day: "Mon", block: "Gym", new_start: "18:00" }, c)) as Record<string, string>;
    await c.repo.setDayBlocks(UID, "Mon", []);
    expect(await applyProposal(r.proposal_id!, c)).toMatchObject({ ok: false, status: 422 });
    expect((await c.repo.getProposal(UID, r.proposal_id!))?.status).toBe("failed");
  });

  it("returns 404 for another user's proposal id", async () => {
    const c = ctx();
    const r = (await runTool("log_meal", { slot: "snack", food: "puff puff", kcal: 300 }, c)) as Record<string, string>;
    expect(await applyProposal(r.proposal_id!, { ...c, uid: "someone-else" })).toMatchObject({ ok: false, status: 404 });
  });
});

describe("input errors", () => {
  it("include today's date so the model can resolve relative dates", async () => {
    const r = (await runTool("get_meals", {}, ctx())) as { error: string };
    expect(r.error).toMatch(/date: .*Today is Sunday 2026-11-15/);
  });
});

describe("relative dates in tools", () => {
  it("log_meal accepts tomorrow and get_meals accepts yesterday", async () => {
    const r = (await runTool("log_meal", { date: "tomorrow", slot: "breakfast", food: "2 boiled eggs and bread", kcal: 350 }, ctx())) as Record<string, string>;
    expect(r.summary).toBe("Log breakfast on 2026-11-16: 2 boiled eggs and bread, 350 kcal");
    expect(await runTool("get_meals", { date: "yesterday" }, ctx())).toMatchObject({ date: "2026-11-14", total_kcal: 0 });
  });
});

describe("no-op changes", () => {
  it("are rejected so no empty Apply card is made", async () => {
    expect(await runTool("update_goal", { goal_name: "data science", weekly_hours: 5 }, ctx())).toMatchObject({ error: expect.stringContaining("already at 5 hours") });
    expect(await runTool("move_block", { day: "Wed", block: "Gym", new_start: "07:00" }, ctx())).toMatchObject({ error: expect.stringContaining("already starts at 07:00") });
  });
});

describe("cancel_task", () => {
  it("proposes cancelling several tasks in one card and deletes them on apply", async () => {
    const c = ctx();
    const a = await c.repo.addTask(UID, { date: "2026-11-15", title: "LiveKit setup check-in", createdAt: NOW.toISOString() });
    const b = await c.repo.addTask(UID, { date: "2026-11-22", title: "LiveKit setup check-in", createdAt: NOW.toISOString() });
    const keep = await c.repo.addTask(UID, { date: "2026-11-22", title: "Review Bent call features", createdAt: NOW.toISOString() });
    const r = (await runTool("cancel_task", { task_ids: [a, b, a] }, c)) as Record<string, string>;
    expect(r.status).toBe("proposed");
    expect(r.summary).toBe("Cancel 2 tasks: LiveKit setup check-in (2026-11-15); LiveKit setup check-in (2026-11-22)");
    expect(await c.repo.listTasks(UID, "2026-11-01", "2026-11-30")).toHaveLength(3);
    expect((await applyProposal(r.proposal_id!, c)).ok).toBe(true);
    expect((await c.repo.listTasks(UID, "2026-11-01", "2026-11-30")).map((t) => t.id)).toEqual([keep]);
  });

  it("rejects unknown task ids", async () => {
    expect(await runTool("cancel_task", { task_ids: ["nope"] }, ctx())).toMatchObject({ error: expect.stringContaining("No task with id nope") });
  });
});

describe("add_goal", () => {
  it("proposes a new goal and creates it on apply", async () => {
    const c = ctx();
    const r = (await runTool("add_goal", { name: "Piano", kind: "times_per_week", sessions_per_week: 3 }, c)) as Record<string, string>;
    expect(r.summary).toBe("New goal: Piano, 3 sessions a week");
    expect((await c.repo.listGoals(UID)).some((g) => g.name === "Piano")).toBe(false);
    expect((await applyProposal(r.proposal_id!, c)).ok).toBe(true);
    expect((await c.repo.listGoals(UID)).find((g) => g.name === "Piano")).toMatchObject({ kind: "times_per_week", sessionsPerWeek: 3 });
  });

  it("needs a target for its kind and refuses duplicates", async () => {
    expect(await runTool("add_goal", { name: "Reading", kind: "weekly_hours" }, ctx())).toMatchObject({ error: expect.stringContaining("weekly_hours goals need weekly_hours") });
    expect(await runTool("add_goal", { name: "gym", kind: "daily" }, ctx())).toMatchObject({ error: expect.stringContaining("already a goal called Gym") });
  });
});
