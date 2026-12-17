import { loadReportsFor } from "@/lib/call-practice/report";
import { cardBuilderAuthorized, emailsOf, officeOfEmails } from "@/lib/card-builder-access";
import { QUIZ_REPORT_BUCKET } from "@/lib/quiz-reports";
import { loadProgram } from "@/lib/training-program";
import { createAdminClient } from "@/lib/supabase/server";

// Read-only quiz results for the VFDA Card Builder (vfda-card-builder.vercel.app), which shows them
// on the doctor's dashboard under Field training.
//   GET /api/card-builder/reports?emails=dr@office.com,dr2@office.com
//   Authorization: Bearer <CARD_BUILDER_API_KEY>   (same value in both Vercel projects)
// The office is found by its doctors' emails. For each VA of the office and each quiz slot
// (week 1-2, day 1-5): the best score, whether it was retaken, and a 1-hour link to the
// doctor report PDF of the best attempt. Also per VA: their call practice reports (one per 10 calls)
// and their training program (8 sessions over 4 weeks: focus area, strength, status). The Card Builder
// gets those PDFs from /api/card-builder/pdf. Nothing is written.

const LINK_SECONDS = 60 * 60;

type AttemptRow = {
  id: string;
  va_id: string;
  schedule_day: string;
  first_try_points: number | string | null;
  max_points: number | null;
  submitted_at: string | null;
};

export async function GET(request: Request) {
  if (!cardBuilderAuthorized(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const emails = emailsOf(new URL(request.url).searchParams.get("emails"));
  if (!emails.length) return Response.json({ office: null, vas: [] });

  const db = createAdminClient();
  const found = await officeOfEmails(db, emails);
  if ("error" in found) return Response.json({ error: found.error }, { status: 500 });
  if (!found.officeId) return Response.json({ office: null, vas: [] });
  const officeId = found.officeId;

  const [office, vas, days, attempts] = await Promise.all([
    db.from("offices").select("name").eq("id", officeId).maybeSingle(),
    db.from("profiles").select("id, full_name, email").eq("role", "va").eq("office_id", officeId),
    db.from("schedule_days").select("code, week, day, title"),
    db
      .from("attempts")
      .select("id, va_id, schedule_day, first_try_points, max_points, submitted_at")
      .eq("office_id", officeId)
      .not("submitted_at", "is", null),
  ]);
  for (const r of [vas, days, attempts]) if (r.error) return Response.json({ error: r.error.message }, { status: 500 });

  const dayOf = new Map((days.data ?? []).map((d: { code: string; week: number; day: number; title: string }) => [d.code, d]));
  const rows = (attempts.data ?? []) as AttemptRow[];
  const reports = rows.length
    ? await db.from("attempt_reports").select("attempt_id, pdf_path").in("attempt_id", rows.map((a) => a.id))
    : { data: [], error: null };
  const pathOf = new Map((reports.data ?? []).map((r: { attempt_id: string; pdf_path: string }) => [r.attempt_id, r.pdf_path]));
  const storage = db.storage.from(QUIZ_REPORT_BUCKET);

  const pct = (a: AttemptRow) => (a.max_points ? Math.round((Number(a.first_try_points ?? 0) / a.max_points) * 100) : 0);

  const calls = await loadReportsFor(db, { officeIds: [officeId] });

  const out = [];
  for (const va of (vas.data ?? []) as { id: string; full_name: string; email: string }[]) {
    // Several quiz days can share one slot (e.g. W2D3 / W2P3 / W2W3): group by week and day.
    const slots = new Map<string, AttemptRow[]>();
    for (const a of rows.filter((r) => r.va_id === va.id)) {
      const d = dayOf.get(a.schedule_day);
      if (!d || d.week < 1 || d.week > 2 || d.day < 1 || d.day > 5) continue;
      const k = `${d.week}-${d.day}`;
      slots.set(k, [...(slots.get(k) ?? []), a]);
    }
    const quizzes = [];
    for (const [k, list] of [...slots.entries()].sort()) {
      const [week, day] = k.split("-").map(Number);
      const best = [...list].sort((x, y) => pct(y) - pct(x) || (y.submitted_at ?? "").localeCompare(x.submitted_at ?? ""))[0];
      const path = pathOf.get(best.id);
      const link = path ? (await storage.createSignedUrl(path, LINK_SECONDS)).data?.signedUrl ?? null : null;
      quizzes.push({
        week,
        day,
        title: dayOf.get(best.schedule_day)?.title ?? best.schedule_day,
        best: pct(best),
        attempts: list.length,
        retaken: list.length > 1,
        taken_at: best.submitted_at,
        report_pdf: link,
      });
    }
    const { program, sessions } = await loadProgram(db, va.id, officeId).catch(() => ({ program: null, sessions: [] }));
    out.push({
      id: va.id,
      name: va.full_name || va.email,
      quizzes,
      calls: calls
        .filter((c) => c.va_id === va.id)
        .sort((x, y) => x.sequence - y.sequence)
        .map((c) => ({ id: c.id, sequence: c.sequence, first: c.content.firstCall, last: c.content.lastCall, label: c.content.label, created_at: c.created_at })),
      program:
        program && program.bank
          ? {
              status: program.status,
              test: program.trigger === "test",
              start_sunday: program.start_sunday,
              sessions: sessions.map((x) => ({
                number: x.number,
                week: x.week,
                focus: { title: x.focus.title, text: x.focus.text, why: x.focus.why },
                strength: x.strength.text,
                status: x.status,
                sheet: !!x.sheet,
              })),
            }
          : null,
    });
  }
  return Response.json({ office: { name: (office.data as { name?: string } | null)?.name ?? "" }, vas: out });
}
