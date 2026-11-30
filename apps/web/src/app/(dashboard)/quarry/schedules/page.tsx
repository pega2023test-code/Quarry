"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CalendarClock } from "lucide-react";
import { useWorkspace } from "@/components/WorkspaceProvider";
import { PageTitle } from "@/components/PageTitle";
import { apiFetch, errorMessage, rawApiFetch } from "@/lib/apiClient";
import { describeTiming } from "@/lib/quarrySchedule";
import { toast } from "@/lib/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";

interface ScheduleItem {
  id: string;
  cron: string | null;
  interval_hours: number | null;
  timezone: string;
  active: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  quarry_briefs: { text: string } | null;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "-");

export default function QuarrySchedulesPage() {
  const { pid } = useWorkspace();
  const [items, setItems] = useState<ScheduleItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!pid) return;
    try {
      setItems((await rawApiFetch<{ schedules: ScheduleItem[] }>(`/v1/projects/${pid}/quarry/schedules`, {})).schedules);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [pid]);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggle(s: ScheduleItem) {
    setBusy(s.id);
    try {
      await apiFetch(`/v1/quarry/schedules/${s.id}`, { method: "PATCH", body: JSON.stringify({ active: !s.active }), notify: s.active ? "Paused" : "Resumed" });
      await load();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function remove(s: ScheduleItem) {
    if (!window.confirm("Stop repeating this search? Results you already have are kept.")) return;
    setBusy(s.id);
    try {
      await apiFetch(`/v1/quarry/schedules/${s.id}`, { method: "DELETE", notify: "Schedule removed" });
      await load();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <div className="page-head flex flex-col gap-1">
        <PageTitle icon={CalendarClock}>Scheduled searches</PageTitle>
        <p className="text-sm text-muted-foreground">Searches that repeat by themselves. Each run only brings leads you do not already have, and you get an alert when it finishes. To add one, open a finished search and choose Schedule.</p>
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-destructive-ink">
          We couldn&apos;t load your schedules.{" "}
          <button type="button" className="underline" onClick={() => void load()}>
            Try again
          </button>
        </p>
      ) : items === null ? (
        <p className="text-sm text-muted-foreground">Loading...</p>
      ) : items.length === 0 ? (
        <EmptyState icon={CalendarClock} title="Nothing scheduled" description="Run a search, then choose Schedule on its results to repeat it." action={<Button asChild><Link href="/quarry/jobs">See your searches</Link></Button>} />
      ) : (
        <ul className="flex flex-col gap-3">
          {items.map((s) => (
            <li key={s.id}>
              <Card>
                <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-sm text-foreground">{s.quarry_briefs?.text ?? "Search"}</p>
                    <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant={s.active ? "success" : "secondary"}>{s.active ? "Active" : "Paused"}</Badge>
                      {describeTiming(s)} · Next run {s.active ? when(s.next_run_at) : "-"} · Last run {when(s.last_run_at)}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" disabled={busy === s.id} onClick={() => toggle(s)}>
                      {s.active ? "Pause" : "Resume"}
                    </Button>
                    <Button variant="ghost" size="sm" disabled={busy === s.id} onClick={() => remove(s)}>
                      Remove
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
