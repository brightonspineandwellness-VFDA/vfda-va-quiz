import { callReportPdf } from "@/lib/call-practice/report-pdf";
import { REPORT_COLUMNS, type CallReportRow } from "@/lib/call-practice/report";
import { cardBuilderAuthorized, emailsOf, officeOfEmails } from "@/lib/card-builder-access";
import { createAdminClient } from "@/lib/supabase/server";
import { loadProgram } from "@/lib/training-program";
import { sessionPdf } from "@/lib/training-send";

// PDFs for the VFDA Card Builder (it streams them to the clinic's doctor; the doctor never gets a link here).
//   GET /api/card-builder/pdf?kind=call&id=<call report id>&emails=dr@office.com
//   GET /api/card-builder/pdf?kind=session&va=<va id>&n=<1-8>&emails=dr@office.com
//   Authorization: Bearer <CARD_BUILDER_API_KEY>
// Only for the office of the doctor emails given. Call reports are the doctor's (staff) version.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => Response.json({ error: "Not found." }, { status: 404 });

export async function GET(request: Request) {
  if (!cardBuilderAuthorized(request)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const url = new URL(request.url);
  const db = createAdminClient();
  const found = await officeOfEmails(db, emailsOf(url.searchParams.get("emails")));
  if ("error" in found) return Response.json({ error: found.error }, { status: 500 });
  if (!found.officeId) return notFound();

  let filename: string;
  let bytes: Uint8Array;
  if (url.searchParams.get("kind") === "call") {
    const id = url.searchParams.get("id") ?? "";
    if (!UUID.test(id)) return notFound();
    const { data } = await db.from("call_reports").select(REPORT_COLUMNS).eq("id", id).maybeSingle();
    const r = data as CallReportRow | null;
    if (!r || r.office_id !== found.officeId) return notFound();
    bytes = await callReportPdf(r.content, "staff");
    filename = `Call practice report - calls ${r.content.firstCall}-${r.content.lastCall}.pdf`;
  } else if (url.searchParams.get("kind") === "session") {
    const va = url.searchParams.get("va") ?? "";
    const n = Number(url.searchParams.get("n"));
    if (!UUID.test(va) || !Number.isInteger(n) || n < 1 || n > 8) return notFound();
    const { program, sessions } = await loadProgram(db, va, found.officeId);
    const s = sessions.find((x) => x.number === n);
    if (!program?.bank || !s?.sheet) return notFound();
    ({ filename, bytes } = await sessionPdf(db, program, s));
  } else {
    return notFound();
  }
  return new Response(Buffer.from(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${filename.replace(/[^\w .()-]+/g, "-")}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
