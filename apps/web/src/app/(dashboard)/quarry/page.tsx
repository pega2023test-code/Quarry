"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, Search } from "lucide-react";
import { useWorkspace } from "@/components/WorkspaceProvider";
import { PageTitle } from "@/components/PageTitle";
import { apiFetch, rawApiFetch } from "@/lib/apiClient";
import { JobList, type JobListItem } from "@/components/quarry/JobList";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";

const EXAMPLES = [
  "I run a company that makes stainless steel milk chilling tanks in Gujarat. I want regional dairy cooperatives and private dairies in western India that are expanding their chilling capacity, so I can offer them our tanks.",
  "We supply compostable food packaging. Find restaurant chains and cloud kitchens in Bengaluru and Hyderabad with 5 or more outlets that we could pitch to.",
  "I'm a freelance structural engineer. Find open tenders and buy requests for small bridge and culvert repair work in Tamil Nadu posted in the last 60 days.",
];

export default function QuarryHomePage() {
  const { pid, project } = useWorkspace();
  const router = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [jobs, setJobs] = useState<JobListItem[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    if (!pid) return;
    try {
      const r = await rawApiFetch<{ jobs: JobListItem[] }>(`/v1/projects/${pid}/quarry/jobs?limit=5`, {});
      setJobs(r.jobs);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [pid]);

  useEffect(() => {
    void load();
  }, [load]);

  async function start() {
    if (!pid) return;
    setBusy(true);
    try {
      const r = await apiFetch<{ jobId: string }>(`/v1/projects/${pid}/quarry/briefs`, { method: "POST", body: JSON.stringify({ text }), notify: false });
      router.push(`/quarry/${r.jobId}`);
    } catch {
      // apiFetch already showed the reason.
      setBusy(false);
    }
  }

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <div className="page-head flex flex-col gap-1">
        <PageTitle>New search</PageTitle>
        <p className="text-sm text-muted-foreground">
          Describe who you are, what you sell or need, and what you want found{project ? ` in ${project.name}` : ""}. Quarry works out the rest and shows you a plan before anything is searched.
        </p>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-3 p-5">
          <label htmlFor="brief" className="text-sm font-medium text-foreground">
            Your brief
          </label>
          <Textarea id="brief" rows={7} maxLength={8000} value={text} onChange={(e) => setText(e.target.value)} placeholder="Who you are, what you offer or need, who you want to reach (or what you want to know), and why." className="text-base" />
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={start} disabled={busy || !pid || text.trim().length < 10}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />} Start
            </Button>
            <span className="text-xs text-muted-foreground">Nothing is charged until you approve the plan.</span>
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-foreground">Not sure how to start? Try one of these</h2>
        <div className="flex flex-col gap-2">
          {EXAMPLES.map((e) => (
            <button key={e} type="button" onClick={() => setText(e)} className="rounded-lg border border-border bg-card p-3 text-left text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
              {e}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">Recent searches</h2>
          <Link href="/quarry/jobs" className="text-sm text-primary-ink underline underline-offset-4">
            See all
          </Link>
        </div>
        {failed ? (
          <p className="text-sm text-destructive-ink" role="alert">
            We couldn&apos;t load your searches.{" "}
            <button type="button" className="underline" onClick={() => void load()}>
              Try again
            </button>
          </p>
        ) : jobs === null ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : jobs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No searches yet.</p>
        ) : (
          <JobList jobs={jobs} />
        )}
      </div>
    </div>
  );
}
