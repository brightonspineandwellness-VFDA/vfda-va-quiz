import "server-only";

// Re-grade finished calls with the current grading rules (GRADING_VERSION),
// from their saved transcripts. Used by "Re-grade calls with new rules" on
// Admin → Call practice. A few calls per batch, so each request stays well
// inside the time limit; the admin screen keeps asking until none are left.
//
// Keeps VFDA overrides, never re-sends anything (no emails, no Slack, no new
// Call practice reports), and never touches quiz tables.

import { aiErrorMessage } from "@/lib/ai";
import { createAdminClient } from "@/lib/supabase/server";
import { gradeAndSave, type CallRow } from "./calls";
import { loadCallContext, type CallContext } from "./rules";
import { GRADING_VERSION } from "./types";

type Db = ReturnType<typeof createAdminClient>;

const BATCH = 4;
const COLUMNS = "id, va_id, office_id, call_type, roleplay, persona, transcript, usage";

type Row = Pick<CallRow, "id" | "va_id" | "office_id" | "call_type" | "roleplay" | "persona" | "transcript" | "usage">;

// Finished calls (of one VA, or everyone) not yet graded with the current
// rules, oldest first. (A finished call always has something the VA said.)
async function pendingIds(db: Db, vaId: string | null): Promise<string[]> {
  const out: string[] = [];
  for (let from = 0; ; from += 1000) {
    let q = db.from("practice_calls").select("id, feedback").eq("status", "finished").order("started_at").range(from, from + 999);
    if (vaId) q = q.eq("va_id", vaId);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as { id: string; feedback: { grading_version?: number } | null }[];
    out.push(...rows.filter((r) => (r.feedback?.grading_version ?? 1) < GRADING_VERSION).map((r) => r.id));
    if (rows.length < 1000) return out;
  }
}

// failedIds: calls that failed in this run; skipped so the run moves on.
export type RegradeBatch = { done: number; failedIds: string[]; left: number };

export async function regradeBatch(vaId: string | null, skip: string[] = [], db: Db = createAdminClient()): Promise<RegradeBatch> {
  const ids = (await pendingIds(db, vaId)).filter((id) => !skip.includes(id));
  const { data, error } = ids.length
    ? await db.from("practice_calls").select(COLUMNS).in("id", ids.slice(0, BATCH))
    : { data: [], error: null };
  if (error) throw new Error(error.message);
  const batch = (data ?? []) as unknown as Row[];
  const contexts = new Map<string, Promise<CallContext>>();
  const ctxFor = (officeId: string) => {
    if (!contexts.has(officeId)) contexts.set(officeId, loadCallContext(officeId, db));
    return contexts.get(officeId)!;
  };
  const results = await Promise.allSettled(
    batch.map(async (r) => gradeAndSave(db, r, { onlyIfUngraded: false, ctx: await ctxFor(r.office_id) })),
  );
  const failedIds: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      failedIds.push(batch[i].id);
      console.error(`Re-grading call ${batch[i].id} failed:`, aiErrorMessage(r.reason));
    }
  });
  return { done: batch.length - failedIds.length, failedIds, left: ids.length - batch.length };
}

// How many finished calls still use the old rules (shown next to the button).
export async function regradeCount(vaId: string | null, db: Db = createAdminClient()): Promise<number> {
  return (await pendingIds(db, vaId)).length;
}
