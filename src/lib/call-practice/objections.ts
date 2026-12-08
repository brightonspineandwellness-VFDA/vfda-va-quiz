import "server-only";

// The office's objection list for challenging practice calls: every objection
// or patient question in the office's phone scripts ("How much does it
// cost?", "Do you take my insurance?"), with the office's scripted answer and
// the card quote. Read with Claude from the cards' stored text
// (office_documents.extracted_text), so no PDF is sent again.
//
//   - Challenging calls use only these, rotating per VA: the ones this VA has
//     practiced least come first, so every one comes up before any repeats.
//   - Re-reading (new card upload, or VFDA's button) replaces only items
//     nobody touched. VFDA's edits, additions and removals stay.
//   - Scripts read with no objections at all: VFDA's standard objections are
//     used, the calls are labelled "VFDA standard objection", and the gap
//     report says "No objection handling in phone scripts."
//
// Tables: supabase/migrations/20261208130000_call_objections.sql. Until that
// has run, every read here returns "not read yet".

import { z } from "zod";
import { aiErrorMessage, aiMode, askStructured } from "@/lib/ai";
import { squashText } from "@/lib/card-map";
import { createAdminClient } from "@/lib/supabase/server";

type Db = ReturnType<typeof createAdminClient>;

export type OfficeObjection = {
  id: string;
  office_id: string;
  objection: string;
  answer: string;
  source_card: string | null;
  source_quote: string | null;
  source_document_id: string | null;
  origin: "card" | "vfda";
  edited_at: string | null;
  removed_at: string | null;
  position: number;
};

export type ObjectionStatus = { readAt: string | null; cards: string[]; found: number; error: string | null };

const COLUMNS = "id, office_id, objection, answer, source_card, source_quote, source_document_id, origin, edited_at, removed_at, position";

// The objection a call uses, saved with the call (so later edits don't change
// how a finished call is graded).
export type CallObjection = { id: string | null; objection: string; answer: string; card: string | null };

// Every item, removed ones included (null: the tables don't exist yet).
export async function loadObjections(db: Db, officeId: string): Promise<OfficeObjection[] | null> {
  const { data, error } = await db.from("office_call_objections").select(COLUMNS).eq("office_id", officeId).order("position").order("created_at");
  if (error) return null;
  return (data ?? []) as OfficeObjection[];
}

export async function loadObjectionStatus(db: Db, officeId: string): Promise<ObjectionStatus | null> {
  const { data, error } = await db
    .from("office_call_objection_status")
    .select("read_at, cards, found, error")
    .eq("office_id", officeId)
    .maybeSingle();
  if (error || !data) return null;
  const r = data as { read_at: string | null; cards: string[] | null; found: number; error: string | null };
  return { readAt: r.read_at, cards: r.cards ?? [], found: r.found, error: r.error };
}

// True when the office's scripts were read and had no objections at all.
export const scriptsHaveNoObjections = (s: ObjectionStatus | null) => !!s?.readAt && s.found === 0 && !s.error;

// ---------------------------------------------------------------------------
// Which cards hold call scripts
// ---------------------------------------------------------------------------

const PHONE_TITLE = /phone|script|call/i;
const PHONE_DAYS = ["W1D3", "W2D1", "W2D2"];
const OBJECTION_WORDS = /objection|rebuttal|how much|afford|expensive|think about it|talk to my (wife|husband|spouse|partner)|do you take|insurance cover|feeling better/i;
// Stay well inside one request.
const MAX_CHARS = 300_000;

type Card = { id: string; title: string; text: string };

export async function phoneScriptCards(db: Db, officeId: string): Promise<Card[]> {
  const { data, error } = await db
    .from("office_documents")
    .select("id, card_title, file_name, extracted_text, schedule_days, skip")
    .eq("office_id", officeId)
    .eq("kind", "card")
    .eq("skip", false)
    .order("created_at");
  if (error) throw new Error(error.message);
  const docs = (data ?? []) as { id: string; card_title: string | null; file_name: string; extracted_text: string | null; schedule_days: string[] | null }[];
  const cards: Card[] = [];
  let total = 0;
  for (const d of docs) {
    const text = d.extracted_text?.trim() ?? "";
    if (!text || text.startsWith("(AI_MODE=mock")) continue;
    const title = d.card_title?.trim() || d.file_name;
    const phone = PHONE_TITLE.test(title) || (d.schedule_days ?? []).some((x) => PHONE_DAYS.includes(x)) || OBJECTION_WORDS.test(text);
    if (!phone || total + text.length > MAX_CHARS) continue;
    total += text.length;
    cards.push({ id: d.id, title, text });
  }
  return cards;
}

// ---------------------------------------------------------------------------
// Reading the scripts
// ---------------------------------------------------------------------------

const ExtractSchema = z.object({
  objections: z.array(
    z.object({
      objection: z.string().describe("What the patient says or asks, in a patient's words (\"How much does the first visit cost?\")"),
      answer: z.string().describe("The office's scripted answer or rebuttal, copied from the card as closely as possible. Empty if the card has none."),
      card: z.string().describe("The card title it's on, exactly as given"),
      quote: z.string().describe("Exact words copied from that card covering the objection and its answer (at most about 60 words)"),
      same_as: z.string().nullable().describe("The id of the item already on the list that this is the same objection as, or null"),
    }),
  ),
});

const SYSTEM = `You read a chiropractic office's phone script cards and list every patient objection or question that the scripts prepare the VA for, with the office's scripted answer.

Include: objections (price, insurance, needing to talk to a spouse, feeling better, time doesn't work, "I'll think about it", cancelling, "can I just come in when I'm in pain?") and patient questions that come with a scripted answer ("How much does it cost?", "Do you take my insurance?", "How long is the first visit?").
Don't include: questions the VA asks the patient, intake steps, internal instructions, or anything that isn't on the cards. Never invent an answer: copy the office's words. One item per distinct objection; merge duplicates across cards.`;

function extractPrompt(cards: Card[], existing: Pick<OfficeObjection, "id" | "objection" | "removed_at">[]) {
  const list = existing.length
    ? existing.map((e) => `- id ${e.id}: ${e.objection}${e.removed_at ? " (removed by VFDA)" : ""}`).join("\n")
    : "(empty)";
  return `Cards:
${cards.map((c) => `=== Card: ${c.title} ===\n${c.text}`).join("\n\n")}

Already on the office's objection list (set same_as to the id when you find the same objection again):
${list}

List every objection or patient question with a scripted answer in these cards.`;
}

export type ReadObjection = z.infer<typeof ExtractSchema>["objections"][number];

// Claude reads the cards' text (no database writes).
export async function readScripts(cards: Card[], existing: Pick<OfficeObjection, "id" | "objection" | "removed_at">[]): Promise<ReadObjection[]> {
  const out = await askStructured(ExtractSchema, {
    system: SYSTEM,
    effort: "medium",
    maxTokens: 32000,
    content: [{ type: "text", text: extractPrompt(cards, existing) }],
  });
  return out.objections;
}

const normal = (s: string) => squashText(s).replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

// Read the office's phone scripts and merge the result into the list.
export async function extractObjections(officeId: string, db: Db = createAdminClient()): Promise<{ found: number } | { error: string }> {
  const existing = await loadObjections(db, officeId);
  if (!existing) return { error: "Run supabase/call-objections.sql in the Supabase SQL Editor first." };
  const cards = await phoneScriptCards(db, officeId);
  const now = new Date().toISOString();
  const saveStatus = (found: number, error: string | null) =>
    db.from("office_call_objection_status").upsert({ office_id: officeId, read_at: now, cards: cards.map((c) => c.title), found, error });

  let items: ReadObjection[] = [];
  if (cards.length && aiMode() !== "mock") {
    try {
      items = await readScripts(cards, existing);
    } catch (e) {
      const message = aiErrorMessage(e).slice(0, 300);
      await saveStatus(0, message);
      return { error: `The phone scripts couldn't be read: ${message}` };
    }
  }

  const byId = new Map(existing.map((e) => [e.id, e]));
  const touched = (e: OfficeObjection) => e.origin === "vfda" || !!e.edited_at || !!e.removed_at;
  const matched = new Set<string>();
  const inserts: Record<string, unknown>[] = [];
  const updates: { id: string; fields: Record<string, unknown> }[] = [];

  items.forEach((item, i) => {
    const objection = item.objection.trim();
    if (!objection) return;
    const card = cards.find((c) => c.title === item.card.trim()) ?? cards.find((c) => squashText(c.title) === squashText(item.card));
    // Only quotes really on the card are kept.
    const quote = card && item.quote.trim() && squashText(card.text).includes(squashText(item.quote)) ? item.quote.trim() : null;
    const fields = {
      objection,
      answer: item.answer.trim(),
      source_card: card?.title ?? (item.card.trim() || null),
      source_quote: quote,
      source_document_id: card?.id ?? null,
      position: i,
    };
    const same =
      (item.same_as && byId.get(item.same_as)) ||
      existing.find((e) => !matched.has(e.id) && normal(e.objection) === normal(objection));
    if (same && !matched.has(same.id)) {
      matched.add(same.id);
      // VFDA's version wins: edited, added or removed items are left as they are.
      if (!touched(same)) updates.push({ id: same.id, fields });
      return;
    }
    if (same) return; // a second item for the same objection
    inserts.push({ office_id: officeId, origin: "card", ...fields });
  });

  const stale = existing.filter((e) => !touched(e) && !matched.has(e.id)).map((e) => e.id);
  for (const u of updates) {
    const { error } = await db.from("office_call_objections").update(u.fields).eq("id", u.id).is("edited_at", null).is("removed_at", null);
    if (error) return { error: error.message };
  }
  if (inserts.length) {
    const { error } = await db.from("office_call_objections").insert(inserts);
    if (error) return { error: error.message };
  }
  if (stale.length) {
    const { error } = await db.from("office_call_objections").delete().in("id", stale);
    if (error) return { error: error.message };
  }
  const found = items.filter((i) => i.objection.trim()).length;
  await saveStatus(found, null);
  return { found };
}

// ---------------------------------------------------------------------------
// Picking objections for a call
// ---------------------------------------------------------------------------

// The office's objections this VA has practiced least (finished challenging
// calls), in a fresh random order among equals.
export async function objectionsForCall(db: Db, officeId: string, vaId: string, count: number): Promise<CallObjection[]> {
  const items = ((await loadObjections(db, officeId)) ?? []).filter((o) => !o.removed_at);
  if (!items.length) return [];
  const { data } = await db
    .from("practice_calls")
    .select("persona")
    .eq("va_id", vaId)
    .eq("office_id", officeId)
    .eq("call_type", "challenging")
    .eq("status", "finished");
  const uses = new Map<string, number>();
  for (const r of (data ?? []) as { persona: { objectionDetails?: CallObjection[] } | null }[]) {
    for (const o of r.persona?.objectionDetails ?? []) if (o.id) uses.set(o.id, (uses.get(o.id) ?? 0) + 1);
  }
  return items
    .map((o) => ({ o, n: uses.get(o.id) ?? 0, r: Math.random() }))
    .sort((a, b) => a.n - b.n || a.r - b.r)
    .slice(0, count)
    .map(({ o }) => ({ id: o.id, objection: o.objection, answer: o.answer, card: o.source_card }));
}
