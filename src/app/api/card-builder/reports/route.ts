import { QUIZ_REPORT_BUCKET } from "@/lib/quiz-reports";
import { createAdminClient } from "@/lib/supabase/server";

// Read-only quiz results for the VFDA Card Builder (vfda-card-builder.vercel.app), which shows them
// on the doctor's dashboard under Field training.
//   GET /api/card-builder/reports?emails=dr@office.com,dr2@office.com
//   Authorization: Bearer <CARD_BUILDER_API_KEY>   (same value in both Vercel projects)
// The office is found by its doctors' emails. For each VA of the office and each quiz slot
// (week 1-2, day 1-5): the best score, whether it was retaken, and a 1-hour link to the
// doctor report PDF of the best attempt. Nothing is written.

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
  const key = process.env.CARD_BUILDER_API_KEY;
  if (!key || request.headers.get("authorization") !== `Bearer ${key}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const emails = (new URL(request.url).searchParams.get("emails") ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^@\s]+@[^@\s]+$/.test(e))
    .slice(0, 20);
  if (!emails.length) return Response.json({ office: null, vas: [] });

  const db = createAdminClient();
  const { data: doctors, error: docError } = await db.from("profiles").select("email, office_id").eq("role", "doctor").not("office_id", "is", null);
  if (docError) return Response.json({ error: docError.message }, { status: 500 });
  const match = (doctors ?? []).find((d: { email: string; office_id: string | null }) => emails.includes(d.email.trim().toLowerCase()));
  if (!match?.office_id) return Response.json({ office: null, vas: [] });
  const officeId = match.office_id as string;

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
    out.push({ name: va.full_name || va.email, quizzes });
  }
  return Response.json({ office: { name: (office.data as { name?: string } | null)?.name ?? "" }, vas: out });
}
