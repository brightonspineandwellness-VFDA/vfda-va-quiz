"use server";

// VFDA's controls for Call practice (/admin/calls): override a call's result
// with a note, the global settings (on/off, daily cap, all offices, Phones
// role only) and which offices have it. VFDA admins only; writes as the admin
// (row-level security applies). Never touches quiz tables.

import { getCurrentUser } from "@/lib/auth";
import type { ActionResult } from "@/lib/interview-actions";
import { createAdminClient, createSessionClient } from "@/lib/supabase/server";
import { syncRoleplayProof } from "./proof";
import { extractObjections } from "./objections";
import { regradeBatch, type RegradeBatch } from "./regrade";
import { CHALLENGE_LEVELS, type ChallengeLevel } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (error: string) => ({ ok: false, error }) as const;

async function admin() {
  const user = await getCurrentUser();
  return user?.role === "vfda_admin" ? user : null;
}

// result null = remove the override (the call's own result applies again).
export async function overrideCall(id: string, result: "passed" | "practice_again" | null, note: string): Promise<ActionResult> {
  const user = await admin();
  if (!user) return fail("VFDA admins only.");
  if (!UUID.test(id) || (result !== null && result !== "passed" && result !== "practice_again")) return fail("Invalid request.");
  const text = note.trim().slice(0, 1000);
  if (result && !text) return fail("Add a note saying why.");
  const supabase = await createSessionClient();
  const { data, error } = await supabase
    .from("practice_calls")
    .update(
      result
        ? { override_result: result, override_note: text, overridden_by: user.id, overridden_at: new Date().toISOString() }
        : { override_result: null, override_note: null, overridden_by: null, overridden_at: null },
    )
    .eq("id", id)
    .eq("status", "finished")
    .select("id, va_id, office_id, roleplay");
  if (error) return fail(error.message);
  if (!data?.length) return fail("Only finished calls can be overridden.");
  // An override to Passed can complete a day's three roleplays.
  const row = data[0] as { va_id: string; office_id: string; roleplay: string | null };
  if (row.roleplay && result === "passed") {
    await syncRoleplayProof(createAdminClient(), row.va_id, row.office_id).catch((e: unknown) => console.error("Roleplay proof sync failed:", e));
  }
  return { ok: true, data: null };
}

export async function saveCallSettings(input: {
  enabled: boolean;
  dailyCap: number;
  allOffices: boolean;
  requirePhonesRole: boolean;
  challengeLevel: ChallengeLevel;
}): Promise<ActionResult> {
  const user = await admin();
  if (!user) return fail("VFDA admins only.");
  const cap = Math.round(Number(input.dailyCap));
  if (!Number.isFinite(cap) || cap < 1 || cap > 100) return fail("The daily cap must be between 1 and 100.");
  if (!CHALLENGE_LEVELS.includes(input.challengeLevel)) return fail("Pick a challenge level.");
  const supabase = await createSessionClient();
  const { error } = await supabase
    .from("call_practice_settings")
    .upsert({
      id: true,
      enabled: !!input.enabled,
      daily_cap: cap,
      all_offices: !!input.allOffices,
      require_phones_role: !!input.requirePhonesRole,
      challenge_level: input.challengeLevel,
      updated_by: user.id,
    });
  if (error?.message.includes("challenge_level")) {
    return fail("The challenge level needs a database update first: run supabase/call-leniency.sql in the Supabase SQL Editor.");
  }
  return error ? fail(error.message) : { ok: true, data: null };
}

export async function setCallPracticeOffice(officeId: string, on: boolean): Promise<ActionResult> {
  const user = await admin();
  if (!user) return fail("VFDA admins only.");
  if (!UUID.test(officeId)) return fail("Invalid request.");
  const supabase = await createSessionClient();
  const { error } = on
    ? await supabase.from("call_practice_offices").upsert({ office_id: officeId, enabled_by: user.id })
    : await supabase.from("call_practice_offices").delete().eq("office_id", officeId);
  return error ? fail(error.message) : { ok: true, data: null };
}

// "Re-grade calls with new rules": one small batch of finished calls (one VA,
// or every VA when vaId is null) re-scored from their transcripts. The admin
// screen calls this again until nothing is left. Sends no emails.
export async function regradeCalls(vaId: string | null, skip: string[]): Promise<ActionResult<RegradeBatch>> {
  const user = await admin();
  if (!user) return fail("VFDA admins only.");
  if ((vaId !== null && !UUID.test(vaId)) || !Array.isArray(skip) || skip.some((id) => !UUID.test(id))) return fail("Invalid request.");
  try {
    return { ok: true, data: await regradeBatch(vaId, skip) };
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Re-grading failed. Try again.");
  }
}

// ---------------------------------------------------------------------------
// The office's objection list (src/lib/call-practice/objections.ts)
// ---------------------------------------------------------------------------

const clean = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "");

// Edit an item (it then stays as VFDA wrote it when the scripts are re-read),
// or add one (id null).
export async function saveObjection(input: { id: string | null; officeId: string; objection: string; answer: string }): Promise<ActionResult> {
  const user = await admin();
  if (!user) return fail("VFDA admins only.");
  if (!UUID.test(input.officeId) || (input.id !== null && !UUID.test(input.id))) return fail("Invalid request.");
  const objection = clean(input.objection, 500);
  const answer = clean(input.answer, 2000);
  if (!objection) return fail("Write what the patient says.");
  const supabase = await createSessionClient();
  const now = new Date().toISOString();
  const { error } = input.id
    ? await supabase
        .from("office_call_objections")
        .update({ objection, answer, edited_by: user.id, edited_at: now })
        .eq("id", input.id)
        .eq("office_id", input.officeId)
    : await supabase
        .from("office_call_objections")
        .insert({ office_id: input.officeId, objection, answer, origin: "vfda", edited_by: user.id, edited_at: now, position: 1000 });
  return error ? fail(error.message) : { ok: true, data: null };
}

// Remove (hidden, and not added back when the scripts are re-read) or restore.
export async function setObjectionRemoved(id: string, removed: boolean): Promise<ActionResult> {
  const user = await admin();
  if (!user) return fail("VFDA admins only.");
  if (!UUID.test(id)) return fail("Invalid request.");
  const supabase = await createSessionClient();
  const { error } = await supabase
    .from("office_call_objections")
    .update({ removed_at: removed ? new Date().toISOString() : null, edited_by: user.id })
    .eq("id", id);
  return error ? fail(error.message) : { ok: true, data: null };
}

// Read the office's phone scripts again now (keeps VFDA's edits).
export async function rereadObjections(officeId: string): Promise<ActionResult<{ found: number }>> {
  const user = await admin();
  if (!user) return fail("VFDA admins only.");
  if (!UUID.test(officeId)) return fail("Invalid request.");
  const r = await extractObjections(officeId);
  return "error" in r ? fail(r.error) : { ok: true, data: r };
}
