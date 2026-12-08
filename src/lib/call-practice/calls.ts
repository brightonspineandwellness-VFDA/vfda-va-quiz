import "server-only";

// Starting a call, each VA turn, and abandoning a call. Every write uses the
// service role after checking the signed-in VA owns the call; the browser
// never writes practice_calls directly (no RLS insert/update for VAs).

import { after } from "next/server";
import { aiErrorMessage } from "@/lib/ai";
import type { CurrentUser } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/server";
import { ACCESS_MESSAGES, callAccess, callsStartedToday } from "./access";
import { gradeCall, type GradedCall } from "./grade";
import { syncRoleplayProof } from "./proof";
import { speechChars } from "./tts";
import { extractObjections, loadObjectionStatus, objectionsForCall } from "./objections";
import { makePersona, objectionCount, roleplayScenario, targetTurns, turnLimit, vaClosed, WRAP_UP_SECONDS, type Persona } from "./personas";
import { foldSummary, needsFold, patientReply, patientSystemPrompt, windowStart, WRAP_UP_NOTE, type TurnUsage } from "./patient";
import { cadenceSources, loadCallContext, type CallContext } from "./rules";
import { CALL_TYPES, GRADING_VERSION, isRoleplayFor, type CadenceSource, type CallType, type PublicPersona, type Roleplay, type TranscriptEntry } from "./types";

type Db = ReturnType<typeof createAdminClient>;

// A call left open this long is abandoned when the VA starts another.
const STALE_MINUTES = 30;
const MAX_VA_CHARS = 1000;

export type StoredPersona = Persona & { prompt: string; scenarioCode?: string };

export type CallRow = {
  id: string;
  va_id: string;
  office_id: string;
  call_type: CallType;
  roleplay: Roleplay | null;
  persona: StoredPersona;
  persona_summary: string | null;
  summarized_count: number;
  transcript: TranscriptEntry[];
  patient_turns: number;
  status: "in_progress" | "finished" | "abandoned";
  usage: Usage;
  started_at: string;
};

export type Usage = {
  haikuInput?: number;
  haikuOutput?: number;
  haikuCacheRead?: number;
  haikuCacheWrite?: number;
  opusInput?: number;
  opusOutput?: number;
  ttsChars?: number;
};

export type Fail = { error: string; status: number };
const fail = (error: string, status = 400): Fail => ({ error, status });

const CALL_COLUMNS =
  "id, va_id, office_id, call_type, roleplay, persona, persona_summary, summarized_count, transcript, patient_turns, status, usage, started_at";

function addUsage(u: Usage, t: TurnUsage): Usage {
  return {
    ...u,
    haikuInput: (u.haikuInput ?? 0) + t.input,
    haikuOutput: (u.haikuOutput ?? 0) + t.output,
    haikuCacheRead: (u.haikuCacheRead ?? 0) + t.cacheRead,
    haikuCacheWrite: (u.haikuCacheWrite ?? 0) + t.cacheWrite,
  };
}

const now = () => new Date().toISOString();
export const publicPersona = (p: Persona): PublicPersona => ({
  firstName: p.firstName,
  voice: p.voice,
  ...(p.outbound ? { task: `You're calling ${p.firstName} ${p.lastName} to confirm their visit tomorrow.` } : {}),
});

export async function loadOwnCall(user: Pick<CurrentUser, "id">, id: string, db: Db = createAdminClient()): Promise<CallRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { data } = await db.from("practice_calls").select(CALL_COLUMNS).eq("id", id).maybeSingle();
  const row = data as CallRow | null;
  return row && row.va_id === user.id ? row : null;
}

export async function startCall(
  user: CurrentUser,
  input: { callType: unknown; roleplay: unknown },
): Promise<{ id: string; persona: PublicPersona; opening: TranscriptEntry | null; left: number } | Fail> {
  const callType = CALL_TYPES.find((t) => t === input.callType);
  if (!callType) return fail("Pick a call type.");
  const roleplay = isRoleplayFor(callType, input.roleplay as string) ? (input.roleplay as Roleplay) : null;
  if ((callType === "w2d1_roleplay" || callType === "w2d2_roleplay") && !roleplay) return fail("Pick which roleplay.");

  const db = createAdminClient();
  const access = await callAccess(user, db);
  if (!access.allowed) return fail(ACCESS_MESSAGES[access.reason], 403);

  const used = await callsStartedToday(user.id, access.timeZone, db);
  if (used >= access.settings.dailyCap) {
    return fail(`You've used all ${access.settings.dailyCap} practice calls for today. You can practice again tomorrow.`, 429);
  }

  // One call at a time: close anything this VA left open.
  await db
    .from("practice_calls")
    .update({ status: "abandoned", finished_at: now() })
    .eq("va_id", user.id)
    .eq("status", "in_progress");

  const ctx = await loadCallContext(access.officeId, db);
  const scenario = roleplay ? await roleplayScenario(db, access.officeId, roleplay) : null;
  // Challenging: the office's own objections, the ones this VA has practiced least.
  const level = access.settings.challengeLevel;
  const count = objectionCount(level);
  const officeObjections = callType === "challenging" ? await objectionsForCall(db, access.officeId, user.id, count) : [];
  if (callType === "challenging" && !officeObjections.length) {
    // Scripts never read (an office set up before the objection list): read
    // them after this call starts, so the next call can use them.
    const status = await loadObjectionStatus(db, access.officeId);
    if (!status?.readAt) {
      after(() => extractObjections(access.officeId).then((r) => "error" in r && console.error("Objection list not read:", r.error)));
    }
  }
  const persona = makePersona({ callType, roleplay, challengeLevel: level, scenarioStem: scenario?.stem, officeObjections, objectionCount: count });
  const prompt = patientSystemPrompt({ ctx, persona, callType, targetTurns: targetTurns(callType) });
  const stored: StoredPersona = { ...persona, prompt, scenarioCode: scenario?.code };

  // In a confirmation call the VA phones the patient, who answers first.
  const opening: TranscriptEntry | null = persona.outbound ? { speaker: "patient", text: "Hello?", at: now() } : null;

  const { data, error } = await db
    .from("practice_calls")
    .insert({
      va_id: user.id,
      office_id: access.officeId,
      call_type: callType,
      roleplay,
      persona: stored,
      transcript: opening ? [opening] : [],
      patient_turns: opening ? 1 : 0,
      cadence_sources: cadenceSources(ctx),
    })
    .select("id")
    .single();
  if (error || !data) return fail("The call couldn't be started. Try again.", 500);

  return { id: data.id as string, persona: publicPersona(persona), opening, left: access.settings.dailyCap - used - 1 };
}

export async function takeTurn(
  user: Pick<CurrentUser, "id">,
  id: string,
  rawText: unknown,
): Promise<
  | { say: string; endCall: boolean; index: number; voice: string; saved: Promise<Fail | null>; background: () => Promise<void> }
  | Fail
> {
  const text = typeof rawText === "string" ? rawText.replace(/\s+/g, " ").trim().slice(0, MAX_VA_CHARS) : "";
  if (!text) return fail("We didn't catch that. Hold the button and speak again.");

  const db = createAdminClient();
  const call = await loadOwnCall(user, id, db);
  if (!call) return fail("Call not found.", 404);
  if (call.status !== "in_progress") return fail("This call has ended.", 409);
  if (Date.now() - new Date(call.started_at).getTime() > STALE_MINUTES * 60 * 1000) {
    await db.from("practice_calls").update({ status: "abandoned", finished_at: now() }).eq("id", id).eq("status", "in_progress");
    return fail("This call timed out. Start a new one.", 409);
  }

  const transcript: TranscriptEntry[] = [...call.transcript, { speaker: "va", text, at: now() }];
  let usage = call.usage ?? {};
  const summary = call.persona_summary;
  const summarized = call.summarized_count;

  let say: string;
  // Only the VA ends the call: after the VA's goodbye the patient says
  // goodbye too and hangs up.
  let endCall = vaClosed(text);
  if (call.patient_turns >= turnLimit(call.call_type)) {
    // Past the safety limit: the patient wraps up politely.
    say = "Okay, I really have to go now. Thank you, bye!";
    endCall = true;
  } else {
    const elapsed = (Date.now() - new Date(call.started_at).getTime()) / 1000;
    const result = await patientReply({
      system: call.persona.prompt,
      summary,
      recent: transcript.slice(windowStart(transcript, summarized)),
      note: elapsed >= WRAP_UP_SECONDS && !endCall ? WRAP_UP_NOTE : undefined,
    });
    say = result.reply.say;
    usage = addUsage(usage, result.usage);
  }
  transcript.push({ speaker: "patient", text: say, at: now() });

  // Saved while the patient's voice is being made (the route waits for both).
  // Optimistic check: a second request for the same turn can't double-write.
  // The summary columns are only written by the background fold below.
  const saved = (async (): Promise<Fail | null> => {
    const { data, error } = await db
      .from("practice_calls")
      .update({ transcript, patient_turns: call.patient_turns + 1, usage })
      .eq("id", id)
      .eq("status", "in_progress")
      .eq("patient_turns", call.patient_turns)
      .select("id");
    if (error) return fail("The call couldn't be saved. Try again.", 500);
    if (!data?.length) return fail("That turn was already sent.", 409);
    return null;
  })();

  // After the response: fold older lines into the running summary, so later
  // turns stay small. Only applies if no other fold got there first.
  const background = async () => {
    if (endCall || !needsFold(transcript, summarized)) return;
    const start = windowStart(transcript, summarized);
    const folded = await foldSummary(summary, transcript.slice(summarized, start));
    await db
      .from("practice_calls")
      .update({ persona_summary: folded.summary, summarized_count: start })
      .eq("id", id)
      .eq("summarized_count", summarized);
  };

  return { say, endCall, index: transcript.length - 1, voice: call.persona.voice, saved, background };
}

// End the call and write the feedback. A call whose grading failed stays
// finished with no result, and finishing again retries the grading.
export async function finishCall(user: CurrentUser, id: string): Promise<{ result: "passed" | "practice_again" } | Fail> {
  const db = createAdminClient();
  const call = await loadOwnCall(user, id, db);
  if (!call) return fail("Call not found.", 404);
  if (call.status === "abandoned") return fail("This call was closed without feedback. Start a new one.", 409);
  const { data: graded } = await db.from("practice_calls").select("result").eq("id", id).maybeSingle();
  const existing = (graded as { result: "passed" | "practice_again" | null } | null)?.result;
  if (existing) return { result: existing };
  if (!call.transcript.some((t) => t.speaker === "va")) {
    await db.from("practice_calls").update({ status: "abandoned", finished_at: now() }).eq("id", id).eq("status", "in_progress");
    return fail("You didn't say anything on this call, so there's no feedback. Start a new one.", 409);
  }

  if (call.status === "in_progress") {
    await db.from("practice_calls").update({ status: "finished", finished_at: now() }).eq("id", id).eq("status", "in_progress");
  }

  let grade: GradedCall;
  try {
    grade = await gradeAndSave(db, call, { onlyIfUngraded: true });
  } catch (e) {
    console.error("Call grading failed:", aiErrorMessage(e));
    return fail("The feedback couldn't be written just now. Try again in a moment.", 502);
  }
  return { result: grade.result };
}

// Grade a finished call from its transcript and save the result, checklist
// and feedback (never the VFDA override). Used when a call ends and when VFDA
// re-grades calls with new rules. Sends nothing: no emails, no Slack.
export async function gradeAndSave(
  db: Db,
  call: Pick<CallRow, "id" | "va_id" | "office_id" | "call_type" | "roleplay" | "persona" | "transcript" | "usage">,
  opts: { onlyIfUngraded: boolean; ctx?: CallContext },
): Promise<GradedCall> {
  const ctx = opts.ctx ?? (await loadCallContext(call.office_id, db));
  const { data: src } = await db.from("practice_calls").select("cadence_sources").eq("id", call.id).maybeSingle();
  const sources = ((src as { cadence_sources: Record<string, CadenceSource> } | null)?.cadence_sources ?? {}) as Record<string, CadenceSource>;

  const grade = await gradeCall({ db, callType: call.call_type, persona: call.persona, transcript: call.transcript, ctx, sources, officeId: call.office_id });

  const usage: Usage = {
    ...call.usage,
    opusInput: (opts.onlyIfUngraded ? 0 : (call.usage?.opusInput ?? 0)) + grade.usage.input,
    opusOutput: (opts.onlyIfUngraded ? 0 : (call.usage?.opusOutput ?? 0)) + grade.usage.output,
    ttsChars: call.transcript.filter((t) => t.speaker === "patient").reduce((n, t) => n + speechChars(t.text), 0),
  };
  let q = db
    .from("practice_calls")
    .update({
      result: grade.result,
      checklist: grade.checklist,
      feedback: { ...grade.feedback, critical_quote: grade.criticalQuote, coverage: grade.coverage, grading_version: GRADING_VERSION },
      flags: grade.flags,
      usage,
    })
    .eq("id", call.id)
    .eq("status", "finished");
  if (opts.onlyIfUngraded) q = q.is("result", null);
  const { error } = await q;
  if (error) throw new Error(`The feedback couldn't be saved: ${error.message}`);
  if (call.roleplay && grade.result === "passed") {
    await syncRoleplayProof(db, call.va_id, call.office_id).catch((e: unknown) => console.error("Roleplay proof sync failed:", e));
  }
  return grade;
}

export async function abandonCall(user: CurrentUser, id: string): Promise<{ ok: true } | Fail> {
  const db = createAdminClient();
  const call = await loadOwnCall(user, id, db);
  if (!call) return fail("Call not found.", 404);
  if (call.status === "in_progress") {
    await db.from("practice_calls").update({ status: "abandoned", finished_at: now() }).eq("id", id).eq("status", "in_progress");
  }
  return { ok: true };
}

// The patient line to speak: only text already in this VA's own transcript,
// so the voice route can't be used to read out arbitrary text.
export async function patientLine(user: Pick<CurrentUser, "id">, id: string, index: number): Promise<{ text: string; voice: string } | Fail> {
  const call = await loadOwnCall(user, id);
  if (!call) return fail("Call not found.", 404);
  const entry = Number.isInteger(index) ? call.transcript[index] : undefined;
  if (!entry || entry.speaker !== "patient") return fail("Nothing to say.", 404);
  return { text: entry.text, voice: call.persona.voice };
}
