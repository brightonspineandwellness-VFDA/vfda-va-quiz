"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Card, Notice } from "@/components/ui";
import { regradeCalls } from "@/lib/call-practice/admin-actions";

// VFDA: re-score finished calls from their transcripts with the current
// grading rules, for one VA or for everyone. Runs in small batches until none
// are left. VFDA overrides stay; no emails or Slack posts are sent.
export function RegradeCalls({ vas, pending }: { vas: { id: string; name: string; officeName: string }[]; pending: number }) {
  const router = useRouter();
  const [vaId, setVaId] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(0);
  const [left, setLeft] = useState<number | null>(null);
  const [failed, setFailed] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);

  async function run() {
    setRunning(true);
    setFinished(false);
    setError(null);
    setDone(0);
    setLeft(null);
    const skip: string[] = [];
    let total = 0;
    try {
      for (;;) {
        const r = await regradeCalls(vaId || null, skip);
        if (!r.ok) {
          setError(r.error);
          break;
        }
        total += r.data.done;
        skip.push(...r.data.failedIds);
        setDone(total);
        setFailed([...skip]);
        setLeft(r.data.left);
        if (r.data.left === 0 || (r.data.done === 0 && !r.data.failedIds.length)) break;
      }
      setFinished(true);
    } catch {
      setError("Re-grading stopped. Run it again to carry on where it left off.");
    } finally {
      setRunning(false);
      router.refresh();
    }
  }

  return (
    <Card
      title="Re-grade calls with new rules"
      description="Re-scores finished calls from their transcripts with the current, more lenient rules. VFDA overrides stay. No emails or Slack posts are sent."
    >
      <p className="text-[0.9375rem] text-muted">{pending === 0 ? "Every finished call already uses the current rules." : `${pending} finished call${pending === 1 ? "" : "s"} still graded with the old rules.`}</p>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex flex-wrap items-center gap-2" htmlFor="regrade-va">
          <span className="font-medium">Calls of</span>
          <select id="regrade-va" value={vaId} onChange={(e) => setVaId(e.target.value)} disabled={running}>
            <option value="">All VAs</option>
            {vas.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
                {v.officeName ? ` (${v.officeName})` : ""}
              </option>
            ))}
          </select>
        </label>
        <Button variant="primary" onClick={run} disabled={running}>
          {running ? "Re-grading…" : "Re-grade calls with new rules"}
        </Button>
      </div>
      {(running || finished) && (
        <p role="status">
          {running ? `Re-graded ${done} call${done === 1 ? "" : "s"}${left !== null ? `, ${left} to go` : ""}… (about 30 seconds per few calls; keep this page open)` : `Done: ${done} call${done === 1 ? "" : "s"} re-graded.`}
        </p>
      )}
      {!!failed.length && !running && (
        <Notice tone="warning">
          {failed.length} call{failed.length === 1 ? "" : "s"} couldn&apos;t be re-graded just now. Run it again to retry them.
        </Notice>
      )}
      {error && (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      )}
    </Card>
  );
}
