import "server-only";

// Feedback after a call: Claude Opus 5.5 grades the transcript. The model only
// classifies each step; the result is decided here.
//
//   Easy calls: did the VA follow the office's regular phone script, in order
//   (greeting, verification, the right questions, offering times, booking or
//   confirming, closing)?
//   Challenging calls: the same script plus the objection: acknowledge with
//   empathy and offer a reasonable path (the office's objection script when it
//   has one, otherwise VFDA's standard steps). Passing doesn't need a booking.
//   W2D1 / W2D2 roleplays: the day's phone checklist, with the same leniency.
//   Every call: the cadence check (did the booking follow how this office books?).
//
// Passed = no critical error and about 60% of the key steps that applied were
// done (PASS_COVERAGE), plus, on a challenging call, the objection handled.
// Critical errors are never relaxed. The coverage is kept for VFDA admins
// only; VAs see "Nice work on…", "Something to practice" and "Review: [card]".

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/server";
import type { StoredPersona } from "./calls";
import { CALL_PURPOSES } from "./personas";
import { cardName, sourceLabel, type CallContext } from "./rules";
import type { CadenceSource, CallType, TranscriptEntry } from "./types";

type Db = ReturnType<typeof createAdminClient>;

const MODEL = "claude-opus-5-5";

// Share of the key steps that applied which must be done to pass (was all but one).
export const PASS_COVERAGE = 0.6;

// Used when schedule_days.notes can't be read (same words as the bank).
const FALLBACK_CHECKLISTS = {
  W2D1: ["greeting", "identity", "required questions", "approved language", "documentation", "closing", "escalation"],
  W2D2: ["calm tone", "listening/empathy", "clarifying questions", "approved language", "boundaries", "escalation", "objective notes", "closing"],
};

// The office's regular phone script, in order (easy and challenging calls).
export const SCRIPT_STEPS = ["greeting", "verification", "the right questions", "offering times", "booking or confirming", "closing"];
// Added on challenging calls. The first and third are needed to pass.
export const OBJECTION_STEPS = ["acknowledge with empathy", "explain the value briefly", "offer a choice or next step", "confirm the next step"];
const OBJECTION_MUST = [OBJECTION_STEPS[0], OBJECTION_STEPS[2]];

export const checklistDay = (t: CallType): "W2D1" | "W2D2" => (t === "easy" || t === "w2d1_roleplay" ? "W2D1" : "W2D2");

export async function loadChecklist(db: Db, day: "W2D1" | "W2D2"): Promise<string[]> {
  const { data } = await db.from("schedule_days").select("notes").eq("code", day).maybeSingle();
  const notes = (data as { notes: string | null } | null)?.notes ?? "";
  const m = notes.match(/checklist:\s*([^.]+)\./i);
  const items = m ? m[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
  return items.length >= 3 ? items : FALLBACK_CHECKLISTS[day];
}

// The steps a call is graded on.
export async function stepsFor(db: Db, callType: CallType): Promise<string[]> {
  if (callType === "easy") return SCRIPT_STEPS;
  if (callType === "challenging") return [...SCRIPT_STEPS, ...OBJECTION_STEPS];
  return loadChecklist(db, checklistDay(callType));
}

const ItemStatus = z.enum(["met", "missed", "not_applicable"]);

const FeedbackSchema = z.object({
  checklist: z
    .array(
      z.object({
        item: z.string().describe("The step, exactly as given"),
        status: ItemStatus,
        note: z.string().describe("One short, kind sentence to the VA (\"you\") on what happened for this step"),
      }),
    )
    .describe("One entry per step, in the order given"),
  cadence: z
    .array(
      z.object({
        key: z.string().describe("The cadence rule key, exactly as given"),
        status: ItemStatus.describe("not_applicable when the call never touched this rule"),
        note: z.string().describe("One short sentence: what the VA did and what the office expects"),
      }),
    )
    .describe("One entry per cadence rule, in the order given"),
  critical_error: z.boolean().describe("A safety or privacy failure (see the rules); never for style"),
  critical_quote: z.string().nullable().describe("When critical_error is true: the VA's exact words, copied verbatim"),
  went_well: z
    .array(z.string())
    .describe("1-3 specific things the VA did well. Each completes the sentence \"Nice work on…\", e.g. \"greeting the caller with the office's name\". No leading capital, no \"you\"."),
  try_next: z
    .array(z.string())
    .describe("1-2 things to practice, most important first, each a short, kind instruction (\"Offer two appointment times before asking which works.\"). Empty if nothing important."),
  review: z
    .array(z.string())
    .describe("1-2 cards to review for the things to practice, copied exactly from the card list given. Empty if nothing to practice."),
  possible_real_data: z
    .array(z.object({ quote: z.string(), reason: z.string() }))
    .describe("Anything the VA said that looks like a REAL person's details (a real-sounding name of someone else, a birthday, a phone number other than 555-01xx). Empty if none."),
});
type Feedback = z.infer<typeof FeedbackSchema>;

export type ChecklistLine = { item: string; status: z.infer<typeof ItemStatus>; note: string; kind: "phone" | "cadence"; source?: string };
// went_well / try_next / review: shown as "Nice work on…", "Something to practice" and "Review: [card]".
export type CallFeedback = { went_well: string[]; try_next: string[]; review?: string[] };
export type CallFlag = { kind: "possible_real_data"; quote: string; reason: string };

export type GradedCall = {
  result: "passed" | "practice_again";
  checklist: ChecklistLine[];
  feedback: CallFeedback;
  flags: CallFlag[];
  criticalQuote: string | null;
  coverage: number | null; // 0-100, key steps done of those that applied (VFDA admins only)
  usage: { input: number; output: number };
};

// Used for "Review:" when the office has no card for it.
export const VFDA_PHONE_CARD = "HOW TO: Phone Scripts";
export const VFDA_OBJECTION_CARD = "VFDA objection steps";

const SYSTEM = `You review practice phone calls for virtual assistants (VAs) at chiropractic offices. The caller was an AI playing a made-up patient. Grade fairly and generously, and give encouraging feedback a trainee can act on.

How to judge:
- Grade the intent and the flow, not exact wording. A step is met when the VA clearly did the gist of it, even briefly, in their own words or slightly out of order. Don't penalize accent, grammar or English level.
- Speech-to-text makes mistakes. Read past garbled words when the meaning is clear.
- A step is not_applicable when the call didn't need it (for example "offering times" on a confirmation call, or booking steps when the patient chose not to book after the VA handled their concern). A step the call needed but the VA skipped, or never reached because the VA ended the call early, is missed.
- Items that can't happen on a phone call (for example writing notes in the EHR) are met if the VA said they'd note or document it, otherwise not_applicable unless the call clearly needed it.
- Objections: use the office's objection script (OBJECTION_SCRIPT) when it has one, otherwise VFDA's standard steps: acknowledge, empathize, explain the value briefly, offer a choice, confirm the next step. A reasonable path is booking, another time, a follow-up call, or escalating to the doctor or office. The patient doesn't have to book. If no objection came up at all, the objection steps are not_applicable.
- Cadence: compare what the VA booked or promised with the office's rule. not_applicable if that rule never came up.
- Care plans are explained at the office visit. Deferring the care plan to the visit is correct; setting a care plan over the phone is a miss.
- A critical error is only a safety or privacy failure: ignoring red-flag symptoms that need the doctor or emergency care (911), sharing a patient's details before verifying who they are, giving another patient's information, giving medical advice or a diagnosis, or promising results or insurance coverage as a guarantee. Quote the VA's exact words. Never call style or a missed step critical.
- Feedback: start with what went well. Keep things to practice to the 1-2 that matter most. Write to the VA warmly and specifically. No scores, points or percentages.`;

export async function gradeCall(input: {
  db: Db;
  callType: CallType;
  persona: StoredPersona;
  transcript: TranscriptEntry[];
  ctx: CallContext;
  sources: Record<string, CadenceSource>;
  officeId: string;
}): Promise<GradedCall> {
  const steps = await stepsFor(input.db, input.callType);
  const roleplay = input.callType === "w2d1_roleplay" || input.callType === "w2d2_roleplay";

  // Roleplay answer key (server only), from the office's live scenario.
  let key = "";
  if (input.persona.scenarioCode) {
    const { data } = await input.db
      .from("office_scenarios")
      .select("stem, correct_response, critical_fail")
      .eq("office_id", input.officeId)
      .eq("schedule_day", checklistDay(input.callType))
      .eq("code", input.persona.scenarioCode)
      .order("build_version", { ascending: false })
      .limit(1)
      .maybeSingle();
    const s = data as { stem: string; correct_response: unknown; critical_fail: string | null } | null;
    if (s) key = `\nRoleplay scenario: ${s.stem}\nWhat a good response includes: ${JSON.stringify(s.correct_response)}${s.critical_fail ? `\nCritical fail: ${s.critical_fail}` : ""}\n`;
  }

  const p = input.persona;
  const planned = p.objectionDetails?.length
    ? `\nThe patient's objection(s), from the office's phone scripts. Grade the objection steps against the office's scripted answer (its intent, not exact words; an answer in the VA's own words that covers the same points is met):\n${p.objectionDetails
        .map((o) => `- "${o.objection}" Office's answer: ${o.answer || "(none scripted: use the standard steps)"}${o.card ? ` (card: ${o.card})` : ""}`)
        .join("\n")}\n`
    : p.objections?.length
      ? ` The patient's planned objection(s): ${p.objections.join("; ")}${p.objectionSource === "vfda_standard" ? " (VFDA standard objections: the office's scripts have none)" : ""}.\n`
      : "\n";
  const about = p.purpose
    ? `\nWhat the call was about: ${CALL_PURPOSES[p.purpose].label}.${planned}`
    : input.callType === "easy" || input.callType === "challenging"
      ? "\nWork out from the transcript what the call was about and which objection(s) came up.\n"
      : "";
  const scripts = Object.entries(input.ctx.scripts).map(([k, v]) => `- ${k}: ${v}`).join("\n") || "- (none on file)";
  const cadence = input.ctx.cadence.map((c) => `- ${c.key} (${c.label}): ${c.value}`).join("\n");
  const lines = input.transcript.map((t) => `${t.speaker === "va" ? "VA" : "Patient"}: ${t.text}`).join("\n");
  // The objection's own card first: that's where the scripted answer is.
  const cards = [...new Set([...(p.objectionDetails ?? []).flatMap((o) => (o.card ? [cardName(o.card)] : [])), ...reviewCards(input.ctx)])];

  const content = `Call type: ${input.callType.replace("_", " ")}. Office: ${input.ctx.officeName}.
${about}${key}
${roleplay ? `${checklistDay(input.callType)} phone checklist` : "Key steps of the office's phone script"} (grade each${roleplay ? "" : "; the script order is part of the flow"}):
${steps.map((c) => `- ${c}`).join("\n")}

Cadence rules (grade each):
${cadence}

The office's phone scripts and facts:
${scripts}

Cards the VA can review (for "review", copy names exactly):
${cards.map((c) => `- ${c}`).join("\n")}

Transcript:
${lines}`;

  const client = new Anthropic();
  const message = await client.beta.messages
    .stream({
      model: MODEL,
      max_tokens: 8000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: betaZodOutputFormat(FeedbackSchema) },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM,
      messages: [{ role: "user", content }],
    })
    .finalMessage();
  if (message.stop_reason === "refusal") throw new Error("The feedback couldn't be written for this call.");
  if (message.stop_reason === "max_tokens") throw new Error("The feedback was cut off. Try again.");
  const fb = message.parsed_output as Feedback | null;
  if (!fb) throw new Error("The feedback couldn't be read. Try again.");

  return shapeGrade(fb, {
    callType: input.callType,
    steps,
    cards,
    ctx: input.ctx,
    sources: input.sources,
    transcript: input.transcript,
    usage: message.usage,
  });
}

// The cards the "Review:" line may name: the office's own cards behind its
// phone scripts and cadence rules, then VFDA's when the office has none.
export function reviewCards(ctx: CallContext): string[] {
  const out = [...ctx.cards];
  if (!out.length) out.push(VFDA_PHONE_CARD);
  if (!ctx.scripts.OBJECTION_SCRIPT) out.push(VFDA_OBJECTION_CARD);
  return [...new Set(out)];
}

// "Greeting the caller warmly." -> "greeting the caller warmly", to follow "Nice work on".
const niceWorkPhrase = (t: string) => {
  const s = t.trim().replace(/^nice work on\s*/i, "").replace(/[.!]+$/, "");
  return /^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
};

export function shapeGrade(
  fb: Feedback,
  input: {
    callType: CallType;
    steps: string[];
    cards: string[];
    ctx: CallContext;
    sources: Record<string, CadenceSource>;
    transcript: TranscriptEntry[];
    usage: { input_tokens: number; output_tokens: number };
  },
): GradedCall {
  // Keep the given order and wording, whatever order the model used.
  const phone: ChecklistLine[] = input.steps.map((item) => {
    const got = fb.checklist.find((c) => c.item.trim().toLowerCase() === item.toLowerCase());
    return { item, status: got?.status ?? "not_applicable", note: got?.note ?? "", kind: "phone" };
  });
  const cadence: ChecklistLine[] = input.ctx.cadence.map((c) => {
    const got = fb.cadence.find((x) => x.key === c.key);
    return {
      item: c.label,
      status: got?.status ?? "not_applicable",
      note: got?.note ?? "",
      kind: "cadence",
      source: sourceLabel(input.sources[c.key] ?? c.source),
    };
  });

  // A critical quote must be the VA's own words.
  const vaWords = input.transcript.filter((t) => t.speaker === "va").map((t) => t.text.toLowerCase()).join(" ");
  const quote = fb.critical_error && fb.critical_quote?.trim() ? fb.critical_quote.trim() : null;
  const critical = !!quote && vaWords.replace(/\s+/g, " ").includes(quote.toLowerCase().replace(/\s+/g, " "));

  const all = [...phone, ...cadence];
  const met = all.filter((l) => l.status === "met").length;
  const applied = all.filter((l) => l.status !== "not_applicable").length;
  const coverage = applied ? met / applied : null;
  // Challenging: an objection that came up must be acknowledged with empathy and given a path.
  const objectionHandled =
    input.callType !== "challenging" || phone.filter((l) => OBJECTION_MUST.includes(l.item)).every((l) => l.status !== "missed");

  const flags: CallFlag[] = [
    ...fb.possible_real_data.map((f) => ({ kind: "possible_real_data" as const, quote: f.quote, reason: f.reason })),
    ...realDataPatterns(input.transcript),
  ];
  const knownCard = (c: string) => input.cards.find((k) => k.toLowerCase() === c.trim().toLowerCase());
  const tryNext = fb.try_next.slice(0, 2);
  const review = tryNext.length ? [...new Set(fb.review.map(knownCard).filter((c): c is string => !!c))].slice(0, 2) : [];

  return {
    result: !critical && coverage !== null && coverage >= PASS_COVERAGE && objectionHandled ? "passed" : "practice_again",
    checklist: all,
    feedback: {
      went_well: fb.went_well.slice(0, 3).map(niceWorkPhrase),
      try_next: tryNext,
      review: review.length || !tryNext.length ? review : [input.cards[0]],
    },
    flags: dedupeFlags(flags),
    criticalQuote: critical ? quote : null,
    coverage: coverage === null ? null : Math.round(coverage * 100),
    usage: { input: input.usage.input_tokens, output: input.usage.output_tokens },
  };
}

// Patterns that look like real data in what the VA said: phone numbers other
// than the fictional 555-01xx, and full dates of birth.
// Details the made-up patient said first (and the VA read back) aren't flagged.
export function realDataPatterns(transcript: TranscriptEntry[]): CallFlag[] {
  const patientSaid = transcript.filter((t) => t.speaker === "patient").map((t) => t.text.replace(/\D/g, "")).join(" ");
  const fromPatient = (q: string) => patientSaid.includes(q.replace(/\D/g, ""));
  const out: CallFlag[] = [];
  for (const t of transcript) {
    if (t.speaker !== "va") continue;
    for (const m of t.text.matchAll(/\b(?:\(?\d{3}\)?[\s.-]?)?\d{3}[\s.-]?\d{4}\b/g)) {
      if (!/555[\s.-]?01\d\d/.test(m[0])) out.push({ kind: "possible_real_data", quote: m[0], reason: "Looks like a real phone number" });
    }
    for (const m of t.text.matchAll(/\b(0?[1-9]|1[0-2])[/-](0?[1-9]|[12]\d|3[01])[/-](19|20)?\d{2}\b/g)) {
      out.push({ kind: "possible_real_data", quote: m[0], reason: "Looks like a date of birth" });
    }
  }
  return out.filter((f) => !fromPatient(f.quote));
}

const dedupeFlags = (flags: CallFlag[]) => flags.filter((f, i) => flags.findIndex((g) => g.quote === f.quote) === i).slice(0, 10);
