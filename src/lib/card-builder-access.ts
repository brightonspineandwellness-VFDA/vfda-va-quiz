import "server-only";

import type { createAdminClient } from "@/lib/supabase/server";

// The VFDA Card Builder's read-only access (src/app/api/card-builder/*): it sends a shared key and the
// emails of a clinic's doctors; the office is the one a doctor with one of those emails belongs to.

export function cardBuilderAuthorized(request: Request): boolean {
  const key = process.env.CARD_BUILDER_API_KEY;
  return !!key && request.headers.get("authorization") === `Bearer ${key}`;
}

export function emailsOf(value: string | null): string[] {
  return (value ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^@\s]+@[^@\s]+$/.test(e))
    .slice(0, 20);
}

export async function officeOfEmails(db: ReturnType<typeof createAdminClient>, emails: string[]): Promise<{ officeId: string | null } | { error: string }> {
  if (!emails.length) return { officeId: null };
  const { data, error } = await db.from("profiles").select("email, office_id").eq("role", "doctor").not("office_id", "is", null);
  if (error) return { error: error.message };
  const match = (data ?? []).find((d: { email: string; office_id: string | null }) => emails.includes(d.email.trim().toLowerCase()));
  return { officeId: (match?.office_id as string | undefined) ?? null };
}
