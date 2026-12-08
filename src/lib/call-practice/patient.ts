import "server-only";

// The AI patient's side of the call: Claude Haiku 5.5, thinking off and low
// effort for fast spoken replies. Cost guardrails:
//   - the system prompt (persona + office rules) is the same every turn and is
//     cached (cache_control), so later turns pay ~5% for it;
//   - only the last few turns are sent verbatim; older ones are folded into a
//     short rolling summary (practice_calls.persona_summary).

import Anthropic from "@anthropic-ai/sdk";
import { CALL_PURPOSES, type Persona } from "./personas";
import type { CallContext } from "./rules";
import { ROLEPLAY_TITLES, type CallType, type Roleplay, type TranscriptEntry } from "./types";

const MODEL = "claude-haiku-5-5";

// Verbatim window and when to fold older turns into the summary.
const KEEP_RECENT = 8;
const FOLD_AT = 14;

export type PatientReply = { say: string };

export type TurnUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

export function patientSystemPrompt(input: {
  ctx: CallContext;
  persona: Persona;
  callType: CallType;
  targetTurns: number;
}): string {
  const { ctx, persona, callType } = input;
  const outbound = persona.outbound ?? persona.roleplay?.title === "confirmation";
  const challenging = callType === "challenging" || callType === "w2d2_roleplay";
  const facts = Object.entries(ctx.scripts)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
  const cadence = ctx.cadence
    .map((c) => `- ${c.label}${c.callUse === "defer" ? " (do not push for this on the phone)" : ""}: ${c.value}`)
    .join("\n");
  const roleplay = persona.roleplay
    ? `\nThis is a required roleplay: ${ROLEPLAY_TITLES[persona.roleplay.title as Roleplay] ?? persona.roleplay.title}.\n${persona.roleplay.brief}${
        persona.roleplay.scenario ? `\nSituation to play: ${persona.roleplay.scenario}` : ""
      }\n`
    : "";
  const purpose = persona.purpose
    ? `\nWhat this call is about: ${CALL_PURPOSES[persona.purpose].label}. ${CALL_PURPOSES[persona.purpose].brief}\n`
    : "";
  const many = persona.asks.length > 1;
  const asks = persona.objections?.length
    ? `Your concern${many ? "s" : ""} on this call (bring ${many ? "them up one at a time, the second only after the first is settled" : "it up"} at a natural moment, not in your first reply):
${persona.asks.map((a) => `- ${a}`).join("\n")}
Be realistic, not impossible:
- Once the VA responds reasonably (acknowledges your concern, explains briefly, or offers you an option), accept within 1-2 tries: book, take the option, or agree on a clear next step such as a callback.
- Never add objections beyond the ones above, and never refuse forever.
- If the VA doesn't address your concern at all, repeat it once, then politely agree to a next step anyway (for example, "okay, call me back then").`
    : `Things to bring up, naturally and one at a time:
${persona.asks.length ? persona.asks.map((a) => `- ${a}`).join("\n") : "- Nothing special; let the VA lead. Don't push back."}`;

  return `You are role-playing a patient on a phone call with a chiropractic office, so a virtual assistant (VA) can practice. The VA is a trainee. Stay in character the whole call.

You are ${persona.firstName} ${persona.lastName}, ${persona.age}. Phone ${persona.phone}. ${outbound ? "The office is calling you." : `You're calling because of ${persona.reason}. You heard about the office because ${persona.referral}.`} Insurance: ${persona.insurance}.
How you talk: ${persona.style}
${roleplay}${purpose}
${asks}

Office: ${ctx.officeName}${ctx.doctorName ? `, ${ctx.doctorName}` : ""}.
The office's own rules and scripts are below so you know how a normal call goes. You are a patient: you DON'T know these rules, never quote them, and never coach the VA.
${facts || "- (no phone scripts on file)"}
Scheduling cadence:
${cadence}

Care plans are normally explained at the office visit, not on the phone. Don't push for a care plan; if the VA offers to go over it at the visit, accept that.

Rules for every reply:
- Speak like a real caller: 1-2 short sentences, plain spoken words, no lists, no stage directions, no emojis.
- React to what the VA actually said. If they ask for your details, give the fictional ones above.
- Never ask for or give real personal information. If the VA asks something you don't have (like a birthday), make one up that's clearly fictional.
- ${challenging ? "Raise only the concern(s) above, then come around once the VA handles them reasonably." : "Be cooperative, with no pushback: answer questions and accept the first reasonable time or offer."}
- The VA leads the call and decides when it ends. Never end it yourself: if the VA asks "anything else?", answer, but stay on the line.
- When the VA says goodbye, say a short goodbye.
- Reply with only the words you say out loud: no quotes, no name labels, no notes.
- A typical call is about ${input.targetTurns} of your replies and under 5 minutes. Don't drag it out: once things are settled, let the VA close.
- A line starting with "(Time check:" is a note for you, not something the VA said. Follow it quietly.`;
}

// Added to the VA's latest line (never shown or saved) once the call passes
// the wrap-up time, so it ends naturally within about 5 minutes.
export const WRAP_UP_NOTE =
  "(Time check: the call is nearly 5 minutes long. Settle any concern now: accept the VA's offer or agree on a next step, then let the VA close.)";

function toMessages(summary: string | null, recent: TranscriptEntry[], note?: string): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = recent.map((t) => ({
    role: t.speaker === "va" ? "user" : "assistant",
    content: t.text,
  }));
  const last = messages[messages.length - 1];
  if (note && last?.role === "user") last.content = `${note}\n\n${last.content as string}`;
  if (summary && messages[0]?.role === "user") {
    messages[0] = { role: "user", content: `(Earlier in this call: ${summary})\n\n${messages[0].content as string}` };
  }
  return messages;
}

// The verbatim window must start with the VA (a user turn).
export function windowStart(transcript: TranscriptEntry[], summarizedCount: number) {
  let start = Math.max(summarizedCount, transcript.length - KEEP_RECENT);
  while (start < transcript.length && transcript[start].speaker !== "va") start++;
  return start;
}

export const needsFold = (transcript: TranscriptEntry[], summarizedCount: number) =>
  transcript.length - summarizedCount > FOLD_AT;

const usageOf = (u: Anthropic.Usage): TurnUsage => ({
  input: u.input_tokens,
  output: u.output_tokens,
  cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
});

export async function patientReply(input: {
  system: string;
  summary: string | null;
  recent: TranscriptEntry[];
  note?: string;
}): Promise<{ reply: PatientReply; usage: TurnUsage }> {
  // Plain text (no JSON format) for the fastest reply. Whether the call ends
  // is decided by the server from the VA's goodbye (src/lib/call-practice/calls.ts).
  const client = new Anthropic();
  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 200,
    thinking: { type: "disabled" },
    output_config: { effort: "low" },
    system: [{ type: "text", text: input.system, cache_control: { type: "ephemeral" } }],
    messages: toMessages(input.summary, input.recent, input.note),
  });
  if (message.stop_reason === "refusal") {
    // Haiku has no server-side fallback: keep the call going with a neutral line.
    return { reply: { say: "Sorry, could you say that again?" }, usage: usageOf(message.usage) };
  }
  const raw = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
  const say =
    raw
      .replace(/^\s*(patient|[A-Z][a-z]+)\s*:\s*/, "") // a stray "Linda:" label
      .replace(/^["“]|["”]$/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 600) || "Sorry, could you repeat that?";
  return { reply: { say }, usage: usageOf(message.usage) };
}

// Fold older turns into the running summary (2-4 sentences).
export async function foldSummary(previous: string | null, turns: TranscriptEntry[]): Promise<{ summary: string; usage: TurnUsage }> {
  const client = new Anthropic();
  const lines = turns.map((t) => `${t.speaker === "va" ? "VA" : "Patient"}: ${t.text}`).join("\n");
  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 300,
    thinking: { type: "disabled" },
    output_config: { effort: "low" },
    system:
      "Summarize a practice phone call between a chiropractic office VA and a patient in 2-4 plain sentences: what the patient wants, what's been agreed or booked, details already given, and questions still open. No commentary.",
    messages: [{ role: "user", content: `${previous ? `Summary so far: ${previous}\n\n` : ""}Next part of the call:\n${lines}` }],
  });
  const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ").trim();
  return { summary: text.slice(0, 1500) || previous || "", usage: usageOf(message.usage) };
}
