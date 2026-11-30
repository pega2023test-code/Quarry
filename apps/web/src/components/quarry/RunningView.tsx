"use client";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/apiClient";
import { isWorking, useJobEvents, type JobView, type QuarryEvent } from "@/lib/quarry";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

function Counter({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <div className="text-2xl font-semibold tabular-nums text-foreground">{value.toLocaleString("en-IN")}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

export function EventFeed({ jobId, active }: { jobId: string; active: boolean }) {
  const events = useJobEvents(jobId, active);
  if (!events.length) return <p className="text-sm text-muted-foreground">Starting up...</p>;
  const shown = events.slice(-60).reverse();
  return (
    <ol className="flex max-h-80 flex-col gap-1.5 overflow-auto text-sm" aria-live="polite" aria-label="Progress">
      {shown.map((e: QuarryEvent) => (
        <li key={e.id} className={e.level === "error" ? "text-destructive-ink" : e.level === "warn" ? "text-foreground" : "text-muted-foreground"}>
          <span className="mr-2 text-xs tabular-nums opacity-70">{new Date(e.created_at).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
          {e.message}
        </li>
      ))}
    </ol>
  );
}

/** While a job works: live counters and the progress feed (Realtime, with a poll as the fallback), and a way to stop it. */
export function RunningView({ view, onChanged }: { view: JobView; onChanged: () => void }) {
  const { job } = view;
  const [busy, setBusy] = useState(false);
  const target = job.budgets.targetLeads ?? 0;
  const budget = job.budgets.pageBudget ?? 0;

  async function cancel() {
    setBusy(true);
    try {
      await apiFetch(`/v1/quarry/jobs/${job.id}/cancel`, { method: "POST", notify: "Stopping. What was found so far is kept." });
      onChanged();
    } catch {
      // apiFetch already showed the reason.
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Counter label={budget ? `Pages read (of ${budget})` : "Pages read"} value={job.pages_fetched} />
        <Counter label="Leads found" value={job.leads_found} />
        <Counter label={target ? `Fit your profile (aim: ${target})` : "Fit your profile"} value={job.leads_qualified} />
        <Counter label="Credits held" value={job.credits_reserved} />
      </div>
      <Card>
        <CardContent className="flex flex-col gap-3 p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
              {isWorking(job.status) && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {job.cancel_requested ? "Stopping..." : job.status === "queued" ? "Waiting to start" : "Working"}
            </h2>
            {(job.status === "running" || job.status === "queued") && (
              <Button variant="outline" onClick={cancel} disabled={busy || job.cancel_requested}>
                Cancel
              </Button>
            )}
          </div>
          <EventFeed jobId={job.id} active />
        </CardContent>
      </Card>
    </div>
  );
}
