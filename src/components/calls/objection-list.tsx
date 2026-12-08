"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Badge, Button, Card, Notice } from "@/components/ui";
import { rereadObjections, saveObjection, setObjectionRemoved } from "@/lib/call-practice/admin-actions";

export type ObjectionItem = {
  id: string;
  objection: string;
  answer: string;
  source_card: string | null;
  source_quote: string | null;
  origin: "card" | "vfda";
  edited_at: string | null;
  removed_at: string | null;
};

export type ObjectionListStatus = { readAt: string | null; cards: string[]; found: number; error: string | null } | null;

function Editor({
  initial,
  saving,
  onSave,
  onCancel,
  label,
}: {
  initial: { objection: string; answer: string };
  saving: boolean;
  onSave: (v: { objection: string; answer: string }) => void;
  onCancel: () => void;
  label: string;
}) {
  const [v, setV] = useState(initial);
  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1">
        <span className="font-medium">What the patient says</span>
        <input value={v.objection} onChange={(e) => setV({ ...v, objection: e.target.value })} maxLength={500} />
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-medium">The office&apos;s answer</span>
        <textarea rows={3} value={v.answer} onChange={(e) => setV({ ...v, answer: e.target.value })} maxLength={2000} />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" size="sm" disabled={saving || !v.objection.trim()} onClick={() => onSave(v)}>
          {saving ? "Saving…" : label}
        </Button>
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

// VFDA: the objections challenging practice calls use at this office, read
// from its phone scripts. Edits, additions and removals are kept when the
// scripts are re-read.
export function ObjectionList({
  officeId,
  officeName,
  items,
  status,
  ready,
  timeZone,
}: {
  officeId: string;
  officeName: string;
  items: ObjectionItem[];
  status: ObjectionListStatus;
  ready: boolean; // false: the database update hasn't been run
  timeZone: string;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const active = items.filter((i) => !i.removed_at);
  const removed = items.filter((i) => i.removed_at);

  const run = (work: () => Promise<{ ok: true } | { ok: false; error: string }>, after?: () => void) =>
    start(async () => {
      setError(null);
      setNote(null);
      const r = await work();
      if (!r.ok) setError(r.error);
      else {
        after?.();
        router.refresh();
      }
    });

  const reread = () =>
    start(async () => {
      setError(null);
      setNote(null);
      const r = await rereadObjections(officeId);
      if (!r.ok) setError(r.error);
      else setNote(r.data.found ? `Read the phone scripts: ${r.data.found} objection${r.data.found === 1 ? "" : "s"} found. Your edits were kept.` : "Read the phone scripts: no objections found.");
      router.refresh();
    });

  const readText = status?.readAt
    ? `Phone scripts last read ${new Date(status.readAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone })}${status.cards.length ? ` from ${status.cards.join(", ")}` : ""}.`
    : "The phone scripts haven't been read yet.";

  return (
    <Card
      title={`Objection list: ${officeName}`}
      description="Challenging practice calls use only these, rotating so each VA practices every one before any repeats. The VA's answer is checked against the office's answer (intent, not exact words)."
      actions={
        ready ? (
          <Button size="sm" onClick={reread} disabled={pending}>
            {pending ? "Working…" : "Re-read phone scripts"}
          </Button>
        ) : undefined
      }
    >
      {!ready ? (
        <Notice tone="warning">The objection list needs a database update first: run supabase/call-objections.sql in the Supabase SQL Editor.</Notice>
      ) : (
        <>
          <p className="text-[0.9375rem] text-muted">{readText} Re-reading keeps your edits, additions and removals.</p>
          {status?.error && <Notice tone="danger">The last read failed: {status.error}</Notice>}
          {!active.length && status?.readAt && !status.error && (
            <Notice tone="info" title="No objection handling in the phone scripts">
              Challenging calls use VFDA&apos;s standard objections (labelled &ldquo;VFDA standard objection&rdquo;) until objections are added here or to a card. This is on the office&apos;s gap report.
            </Notice>
          )}
          {!!active.length && (
            <ol className="flex flex-col divide-y divide-line">
              {active.map((o, n) => (
                <li key={o.id} className="flex flex-col gap-1.5 py-3">
                  {editing === o.id ? (
                    <Editor
                      initial={o}
                      label="Save"
                      saving={pending}
                      onCancel={() => setEditing(null)}
                      onSave={(v) => run(() => saveObjection({ id: o.id, officeId, ...v }), () => setEditing(null))}
                    />
                  ) : (
                    <>
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="text-muted tabular-nums">{n + 1}.</span>
                        <span className="font-medium">&ldquo;{o.objection}&rdquo;</span>
                        {o.origin === "vfda" ? (
                          <Badge tone="info">Added by VFDA</Badge>
                        ) : o.edited_at ? (
                          <Badge tone="info">Edited by VFDA</Badge>
                        ) : null}
                      </div>
                      <p className="text-[0.9375rem]">
                        <span className="text-muted">Office&apos;s answer:</span> {o.answer || <em className="text-muted">none scripted (VFDA&apos;s standard steps are used)</em>}
                      </p>
                      {o.source_card && (
                        <details className="text-sm text-muted">
                          <summary className="cursor-pointer">Source: {o.source_card}</summary>
                          {o.source_quote ? <blockquote className="mt-1 border-l-2 border-line pl-2">&ldquo;{o.source_quote}&rdquo;</blockquote> : <p className="mt-1">No exact quote.</p>}
                        </details>
                      )}
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" variant="ghost" onClick={() => setEditing(o.id)} disabled={pending}>
                          Edit
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => run(() => setObjectionRemoved(o.id, true))} disabled={pending}>
                          Remove
                        </Button>
                      </div>
                    </>
                  )}
                </li>
              ))}
            </ol>
          )}
          <div className="border-t border-line pt-3">
            {editing === "new" ? (
              <Editor
                initial={{ objection: "", answer: "" }}
                label="Add objection"
                saving={pending}
                onCancel={() => setEditing(null)}
                onSave={(v) => run(() => saveObjection({ id: null, officeId, ...v }), () => setEditing(null))}
              />
            ) : (
              <Button size="sm" onClick={() => setEditing("new")} disabled={pending}>
                Add an objection
              </Button>
            )}
          </div>
          {!!removed.length && (
            <details className="text-[0.9375rem]">
              <summary className="cursor-pointer text-muted">Removed ({removed.length})</summary>
              <ul className="mt-2 flex flex-col gap-1.5">
                {removed.map((o) => (
                  <li key={o.id} className="flex flex-wrap items-center gap-2">
                    <span className="text-muted line-through">&ldquo;{o.objection}&rdquo;</span>
                    <Button size="sm" variant="ghost" onClick={() => run(() => setObjectionRemoved(o.id, false))} disabled={pending}>
                      Restore
                    </Button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {note && <p role="status" className="text-success">{note}</p>}
      {error && (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      )}
    </Card>
  );
}
