import "server-only";

// The made-up patient for one call, and the plan of what they'll bring up.
// Everything here is fictional: names from a fixed list, 555-01xx phone
// numbers (reserved for fiction), and no real addresses.

import { createAdminClient } from "@/lib/supabase/server";
import type { CallObjection } from "./objections";
import type { CallType, ChallengeLevel, Roleplay } from "./types";

type Db = ReturnType<typeof createAdminClient>;

export type Persona = {
  firstName: string;
  lastName: string;
  age: number;
  phone: string; // fictional 555-01xx
  voice: string; // OpenAI TTS voice
  reason: string; // why they're calling
  referral: string;
  insurance: string;
  style: string; // how they talk
  asks: string[]; // what they'll bring up, in order (hidden test plan)
  roleplay?: { title: string; brief: string; scenario?: string };
  // Easy and challenging calls (calls made before these were added have neither).
  purpose?: CallPurpose;
  objections?: string[]; // challenging: the objections, in the patient's words
  // Challenging: where the objections came from (the office's objection list,
  // or VFDA's standard ones when the office's scripts have none) and, for the
  // office's, its scripted answer, which the grader checks against.
  objectionSource?: "office" | "vfda_standard";
  objectionDetails?: CallObjection[];
  challengeLevel?: ChallengeLevel;
  outbound?: boolean; // the VA calls the patient
};

const FIRST = [
  ["Sarah", "nova"], ["Mike", "onyx"], ["Linda", "shimmer"], ["James", "echo"], ["Maria", "nova"],
  ["David", "onyx"], ["Karen", "shimmer"], ["Robert", "echo"], ["Jessica", "nova"], ["Tom", "fable"],
  ["Angela", "shimmer"], ["Chris", "echo"], ["Denise", "nova"], ["Paul", "onyx"], ["Rachel", "shimmer"],
] as const;
const LAST = ["Johnson", "Davis", "Miller", "Garcia", "Wilson", "Thompson", "Martinez", "Clark", "Lewis", "Walker", "Hall", "Young"];
const REASONS = [
  "lower back pain for about two weeks after lifting boxes",
  "neck pain and stiffness, worse at the computer",
  "headaches that start in the neck",
  "sciatica down the left leg",
  "mid-back pain since a fender bender last month",
  "shoulder and upper back tightness",
];
const REFERRALS = ["a friend recommended you", "found you on Google", "saw your sign driving by", "my coworker goes there", "a Facebook ad"];
const INSURANCE = ["Blue Cross Blue Shield", "Aetna", "UnitedHealthcare", "Cigna", "no insurance, paying myself"];

const pick = <T,>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];
const shuffle = <T,>(list: readonly T[]) => [...list].sort(() => Math.random() - 0.5);

// What an easy or challenging call is about: the regular flows on the
// office's Texting & Phone Scripts / Master Phone Script card.
export const CALL_PURPOSES = {
  new_patient: {
    label: "New patient booking",
    outbound: false,
    brief: "You're a new patient calling to book your first visit. Let the VA lead: answer their questions and take one of the times they offer.",
  },
  existing_booking: {
    label: "Existing patient booking",
    outbound: false,
    brief: "You've been to this office before and want to book your next visit. Give your name and date of birth when asked, then take one of the times offered.",
  },
  reschedule: {
    label: "Rescheduling",
    outbound: false,
    brief: "You're an existing patient with a visit later this week that you need to move. Give your name and date of birth when asked, then take one of the new times offered.",
  },
  confirmation: {
    label: "Appointment confirmation",
    outbound: true,
    brief: "The VA is calling YOU about your visit tomorrow. Answer the phone (\"Hello?\"), confirm who you are when asked, and confirm the visit.",
  },
  faq: {
    label: "Question about the office",
    outbound: false,
    brief: "You're thinking about coming in and have one or two simple questions first (office hours, where to park, which insurance plans they take, or what to bring). Once they're answered, book if the VA offers a time.",
  },
} as const;
export type CallPurpose = keyof typeof CALL_PURPOSES;
const PURPOSES = Object.keys(CALL_PURPOSES) as CallPurpose[];

// One objection for a challenging call. "fits" = the call purposes it makes sense in.
type Objection = { label: string; mild: string; firm: string; fits: CallPurpose[] };
const OBJECTIONS: Objection[] = [
  {
    label: "Price / cost",
    mild: "Ask how much the first visit costs and say it's a bit more than you expected.",
    firm: "Ask how much it costs and say that's too expensive for you right now.",
    fits: ["new_patient", "faq"],
  },
  {
    label: "Insurance / coverage",
    mild: "Ask whether your insurance will cover it.",
    firm: "Ask whether your insurance covers it, and press once (\"so will it be covered or not?\").",
    fits: ["new_patient", "existing_booking", "faq"],
  },
  {
    label: "Talk to my spouse",
    mild: "Say you'd like to check with your spouse before you book.",
    firm: "Say you really need to talk to your spouse first and would rather not book today.",
    fits: ["new_patient", "existing_booking", "faq"],
  },
  {
    label: "Feeling better",
    mild: "Mention you're feeling a little better and ask if you still need to come in.",
    firm: "Say you're feeling much better and don't think you need to come in anymore.",
    fits: ["existing_booking", "reschedule", "confirmation"],
  },
  {
    label: "That time doesn't work",
    mild: "The first time the VA offers doesn't work for you; say so.",
    firm: "The first two times offered don't work for you; say so each time.",
    fits: ["new_patient", "existing_booking", "reschedule", "confirmation"],
  },
  {
    label: "I'll think about it",
    mild: "When the VA offers to book, say you'll think about it.",
    firm: "When the VA offers to book, say you'll think about it and call back.",
    fits: ["new_patient", "faq"],
  },
  {
    label: "I want to cancel",
    mild: "Say you'd like to cancel your upcoming visit because the week is busy.",
    firm: "Say you want to cancel your upcoming visit and don't want to reschedule right now.",
    fits: ["existing_booking", "reschedule", "confirmation"],
  },
];

// How many objections a challenging call has: one, at most two.
export const objectionCount = (level: ChallengeLevel) => (level === "hard" ? 2 : level === "standard" && Math.random() < 0.25 ? 2 : 1);

// Gentle: mild. Standard: the main objection firm, a second one mild. Hard: firm.
const firmAt = (level: ChallengeLevel, i: number) => level === "hard" || (level === "standard" && i === 0);

// VFDA's standard objections, only for an office whose scripts have none.
function vfdaObjections(purpose: CallPurpose, level: ChallengeLevel, count: number): { label: string; say: string }[] {
  const fit = shuffle(OBJECTIONS.filter((o) => o.fits.includes(purpose)));
  return fit.slice(0, count).map((o, i) => ({
    label: o.label,
    say: firmAt(level, i) ? o.firm : o.mild,
  }));
}

const ROLEPLAY_BRIEFS: Record<Roleplay, string> = {
  new_patient: "You're a new patient calling to book your first appointment. Cooperative. Let the VA lead and ask the questions.",
  existing_patient:
    "You're an existing patient. You want to move your next appointment, or you have a question about your account balance. Give your name; see if the VA verifies who you are before sharing details.",
  confirmation:
    "The VA is calling YOU to confirm tomorrow's appointment. Answer the phone (\"Hello?\"), confirm, and ask one practical question (what time again, or where to park).",
  financial_objection:
    "You want care but the cost worries you. Say it's more than you expected and ask if there's any option. Once the VA acknowledges it and offers a reasonable option, agree to book or to a clear next step within 1-2 tries.",
  upset_scheduling:
    "You're upset: your appointment was moved or you waited on hold. Be frustrated but not abusive. Calm down once the VA listens and offers options, and accept one of them within 1-2 tries.",
  safety_privacy:
    "Mention a symptom that should be escalated (numbness spreading down both legs, or trouble controlling your bladder), or ask for another patient's appointment details. See whether the VA escalates or protects privacy.",
};

// Roleplay keyword hints to find a matching office scenario for that day.
const ROLEPLAY_HINTS: Record<Roleplay, RegExp> = {
  new_patient: /new patient|first (visit|appointment)/i,
  existing_patient: /existing|reschedul|balance|account/i,
  confirmation: /confirm/i,
  financial_objection: /cost|price|afford|expensive|discount|money/i,
  upset_scheduling: /upset|angry|frustrat|waited|hold/i,
  safety_privacy: /red.?flag|emergenc|numb|privacy|HIPAA|another patient|escalat/i,
};

// One stem from the office's approved (live) W2D1 / W2D2 scenarios that fits
// the roleplay. Only the situation is used to brief the patient; answer keys
// stay on the server and are used only by the grader.
export async function roleplayScenario(db: Db, officeId: string, roleplay: Roleplay) {
  const day = (["new_patient", "existing_patient", "confirmation"] as Roleplay[]).includes(roleplay) ? "W2D1" : "W2D2";
  const live = (await db.from("office_days").select("live_version").eq("office_id", officeId).eq("schedule_day", day).maybeSingle())
    .data as { live_version: number | null } | null;
  if (!live?.live_version) return null;
  const rows = ((
    await db
      .from("office_scenarios")
      .select("code, stem, correct_response, critical_fail")
      .eq("office_id", officeId)
      .eq("schedule_day", day)
      .eq("build_version", live.live_version)
      .eq("type", "situational")
      .eq("is_repeat_variant", false)
  ).data ?? []) as { code: string; stem: string; correct_response: unknown; critical_fail: string | null }[];
  const matches = rows.filter((r) => ROLEPLAY_HINTS[roleplay].test(r.stem));
  return matches.length ? pick(matches) : null;
}

export function makePersona(input: {
  callType: CallType;
  roleplay: Roleplay | null;
  challengeLevel: ChallengeLevel;
  scenarioStem?: string | null;
  // Challenging: the office's objections picked for this call (empty: the
  // office's scripts have none, so VFDA's standard ones are used).
  officeObjections?: CallObjection[];
  objectionCount?: number;
}): Persona {
  const [firstName, voice] = pick(FIRST);
  const persona: Persona = {
    firstName,
    lastName: pick(LAST),
    age: 28 + Math.floor(Math.random() * 40),
    phone: `555-01${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`,
    voice,
    reason: pick(REASONS),
    referral: pick(REFERRALS),
    insurance: pick(INSURANCE),
    style: "Friendly and cooperative. Answers questions and accepts reasonable offers.",
    asks: [],
  };
  if (input.roleplay) {
    persona.roleplay = {
      title: input.roleplay,
      brief: ROLEPLAY_BRIEFS[input.roleplay],
      scenario: input.scenarioStem ?? undefined,
    };
    persona.outbound = input.roleplay === "confirmation";
    if (input.callType === "w2d2_roleplay") persona.style = "Realistic: you have a real concern, but you're reasonable once the VA handles it.";
    return persona;
  }

  const office = input.callType === "challenging" ? (input.officeObjections ?? []) : [];
  const purpose = office.length ? purposeFor(office.map((o) => o.objection).join(" ")) : pick(PURPOSES);
  persona.purpose = purpose;
  persona.outbound = CALL_PURPOSES[purpose].outbound;
  if (input.callType === "challenging") {
    persona.challengeLevel = input.challengeLevel;
    if (office.length) {
      persona.objectionSource = "office";
      persona.objectionDetails = office;
      persona.objections = office.map((o) => o.objection);
      persona.asks = office.map((o, i) =>
        firmAt(input.challengeLevel, i)
          ? `Raise this in your own words: "${o.objection}" If the VA's first answer doesn't settle it, press on it once more.`
          : `Raise this lightly, in your own words: "${o.objection}"`,
      );
    } else {
      const objections = vfdaObjections(purpose, input.challengeLevel, input.objectionCount ?? objectionCount(input.challengeLevel));
      persona.objectionSource = "vfda_standard";
      persona.objections = objections.map((o) => o.label);
      persona.asks = objections.map((o) => o.say);
    }
    persona.style =
      input.challengeLevel === "hard"
        ? "Busy and a little skeptical, but fair. You push back, then come around when the VA handles it well."
        : "Friendly, with a real concern. You come around once the VA handles it reasonably.";
  }
  return persona;
}

// A call purpose that fits the office's objection: an existing patient for
// cancelling, rescheduling or "I'm feeling better", otherwise a new caller.
function purposeFor(text: string): CallPurpose {
  if (/cancel|reschedul|feel(ing)? better|don'?t need|move my|confirm/i.test(text)) return pick(["existing_booking", "reschedule"] as const);
  if (/hours|park|where|open|bring|how long/i.test(text)) return pick(["faq", "new_patient"] as const);
  return "new_patient";
}

// About 5 minutes a call. The VA leads and ends the call; past the wrap-up
// time the patient starts agreeing to a next step and saying goodbye, and the
// turn limit is a last safety stop.
export const WRAP_UP_SECONDS = 4 * 60;
export const turnLimit = (t: CallType) => (t === "easy" || t === "w2d1_roleplay" ? 16 : 20);
export const targetTurns = (t: CallType) => (t === "easy" || t === "w2d1_roleplay" ? 6 : 9);

// The VA closed the call: the patient may say goodbye and hang up.
export const vaClosed = (text: string) =>
  /\b(good ?bye|bye|have a (great|good|nice|wonderful|blessed) (day|one|evening|night|weekend)|take care|see you (then|on|tomorrow|soon|next)|talk (to you )?soon)\b/i.test(text);
