// Combines supabase/migrations/*.sql into one file per phase, to paste into the
// Supabase SQL Editor. Each migration belongs to the latest phase that starts at
// or before its timestamp.
// Usage: npm run db:bundle
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = "supabase/migrations";

const PHASES = [
  { name: "phase1", starts: "20261029130000", title: "Phase 1 database (tables + row-level security)" },
  { name: "phase2", starts: "20261029140000", title: "Phase 2 database changes (quiz bank import)" },
  { name: "phase3", starts: "20261029150000", title: "Phase 3 database changes (interview, gray cards, uploads)" },
  {
    name: "phase2b",
    starts: "20261029160000",
    title: "Phase 2b database changes (SPEC v2 certification engine)",
    after: "phase2.sql (with or without phase3.sql)",
  },
  {
    name: "phase2c",
    starts: "20261029170000",
    title: "Phase 2c database changes (rule tiers, doctor setup flow)",
    after: "phase2b.sql",
  },
  {
    name: "phase2d",
    starts: "20261030120000",
    title: "Phase 2d database changes (suggested answers, bank v2.1)",
    after: "phase2c.sql",
  },
  {
    name: "phase3b",
    starts: "20261030130000",
    title: "Phase 3b database changes (card upload, rule extraction, gap questions)",
    after: "phase2d.sql",
  },
  {
    name: "phase5",
    starts: "20261030140000",
    title: "Phase 5 database changes (VA training: unlocks, timing, proof of work)",
    after: "phase3b.sql",
  },
  {
    name: "phase4",
    starts: "20261030150000",
    title: "Phase 4 database changes (office scenarios, VFDA day approval)",
    after: "phase5.sql",
  },
  {
    name: "phase6",
    starts: "20261030160000",
    title: "Phase 6 database changes (results reports by email and Slack)",
    after: "phase4.sql",
  },
  {
    name: "phase6b",
    starts: "20261102120000",
    title: "Phase 6b database changes (grading and reports: report status)",
    after: "phase6.sql",
  },
  {
    name: "phase7",
    starts: "20261102130000",
    title: "Phase 7 database changes (SOP on Trello, certifications, retrains and rechecks)",
    after: "phase6b.sql",
  },
  {
    name: "invite-va",
    starts: "20261102140000",
    title: "Invite VA database changes (VA invites, progress per office, deactivation)",
    after: "phase7.sql",
  },
  {
    name: "card-first",
    starts: "20261102150000",
    title: "Card-first database changes (card mapping, scenario sources, must-ask questions only)",
    after: "invite-va.sql",
  },
  {
    name: "results-labels",
    starts: "20261103120000",
    title: "Results labels database changes (one attempt per day, Strong / Needs coaching / At risk, never blocking)",
    after: "card-first.sql",
  },
  {
    name: "scenario-checks",
    starts: "20261103130000",
    title: "Scenario checks database changes (items needing review, System log)",
    after: "results-labels.sql",
  },
  {
    name: "day-rules",
    starts: "20261103140000",
    title: "Day rules database changes (per-day topics and item types, describe items)",
    after: "scenario-checks.sql",
  },
  {
    name: "build-versions",
    starts: "20261103150000",
    title: "Build versions database changes (rebuild after VAs started, reset day for testing)",
    after: "day-rules.sql",
  },
  {
    name: "reports-retakes",
    starts: "20261106120000",
    title: "Office rules card, SOP gap reports and day retakes database changes",
    after: "build-versions.sql",
  },
  {
    name: "multiple-doctors",
    starts: "20261106150000",
    title: "Multiple doctors per office database changes (primary doctor)",
    after: "reports-retakes.sql",
  },
  {
    name: "card-gaps-va-scope",
    starts: "20261106160000",
    title: "Missing cards and VA scope database changes",
    after: "multiple-doctors.sql",
  },
  {
    name: "extra-card-workflows",
    starts: "20261106170000",
    title: "Extra card workflows database changes (WF-G workflows from extra cards, W2D5 situational)",
    after: "card-gaps-va-scope.sql",
  },
  {
    name: "simple-setup-bank",
    starts: "20261106180000",
    title: "Simpler setup (no doctor questions, no rule review) and scenario bank database changes",
    after: "extra-card-workflows.sql",
  },
  {
    name: "quiz-reports-reminders",
    starts: "20261110120000",
    title: "Quiz report PDFs, Leads4Life delivery and reminders database changes",
    after: "simple-setup-bank.sql",
  },
  {
    name: "quiz-report-alerts",
    starts: "20261110130000",
    title: "Quiz report alerts database changes (answer time vs. typical time)",
    after: "quiz-reports-reminders.sql",
  },
  {
    name: "va-reports",
    starts: "20261111120000",
    title: "VA reports database changes (My results, coaching tips for the VA)",
    after: "quiz-report-alerts.sql",
  },
  {
    name: "rule-sources",
    starts: "20261112120000",
    title: "Rule sources database changes (VFDA standards notice on the quiz reports)",
    after: "va-reports.sql",
  },
  {
    name: "skills-reports",
    starts: "20261118120000",
    title: "Skills reports database changes (no scores for VAs and doctors: skills shown)",
    after: "rule-sources.sql",
  },
  {
    name: "weekly-summary",
    starts: "20261118130000",
    title: "Weekly summary database changes (office time zone for Sunday-night emails)",
    after: "skills-reports.sql",
  },
  {
    name: "training-program",
    starts: "20261118140000",
    title: "Training program database changes (training bank, 4-week doctor training program, sessions)",
    after: "weekly-summary.sql",
  },
  {
    name: "release-schedule",
    starts: "20261124120000",
    title: "Daily release schedule database changes (pause and release-now per VA)",
    after: "training-program.sql",
  },
  {
    name: "practice-days",
    starts: "20261124130000",
    title: "Practice days database changes (phone practice days for skipped week 2 days, 10 days for every VA)",
    after: "release-schedule.sql",
  },
  {
    name: "call-practice",
    starts: "20261126120000",
    title: "Call practice database changes (new tables only: practice calls, cadence standards, settings, pilot offices)",
    after: "practice-days.sql",
  },
  {
    name: "call-reports",
    starts: "20261126130000",
    title: "Call practice reports (new table only: one report per 10 practice calls)",
    after: "call-practice.sql",
  },
  {
    name: "call-leniency",
    starts: "20261208120000",
    title: "Call practice challenge level (one new settings column)",
    after: "call-reports.sql",
  },
  {
    name: "call-objections",
    starts: "20261208130000",
    title: "Call practice objection list (new tables only: each office's objections from its phone scripts)",
    after: "call-leniency.sql",
  },
];

const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

for (const [i, phase] of PHASES.entries()) {
  const next = PHASES[i + 1]?.starts ?? "99999999999999";
  const mine = files.filter((f) => f >= phase.starts && f < next);
  if (mine.length === 0) continue;

  const header = `-- VFDA VA Quiz App - ${phase.title}.
-- GENERATED by \`npm run db:bundle\` from supabase/migrations/. Edit those files, not this one.
-- Paste into the Supabase SQL Editor and run${i > 0 ? ` after ${phase.after ?? `${PHASES[i - 1].name}.sql`}` : " once on an empty project"}.
-- Runs in one transaction: if anything fails, nothing is changed.

begin;
`;
  const body = mine
    .map((f) => `\n-- ===== ${f} =====\n\n${readFileSync(join(dir, f), "utf8").trim()}\n`)
    .join("");

  const out = `supabase/${phase.name}.sql`;
  writeFileSync(out, `${header}${body}\ncommit;\n`);
  console.log(`Wrote ${out} from ${mine.length} migration(s): ${mine.join(", ")}`);
}
