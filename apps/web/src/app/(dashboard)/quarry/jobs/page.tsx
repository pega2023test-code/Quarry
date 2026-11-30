"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import { useWorkspace } from "@/components/WorkspaceProvider";
import { PageTitle } from "@/components/PageTitle";
import { JobList, type JobListItem } from "@/components/quarry/JobList";
import { rawApiFetch } from "@/lib/apiClient";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";

const PAGE = 20;

export default function QuarryJobsPage() {
  const { pid } = useWorkspace();
  const [jobs, setJobs] = useState<JobListItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    if (!pid) return;
    try {
      const r = await rawApiFetch<{ jobs: JobListItem[]; total: number }>(`/v1/projects/${pid}/quarry/jobs?limit=${PAGE}&offset=${offset}`, {});
      setJobs(r.jobs);
      setTotal(r.total);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [pid, offset]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <div className="page-head flex flex-wrap items-center justify-between gap-3">
        <PageTitle icon={Search}>All searches</PageTitle>
        <Button asChild>
          <Link href="/quarry">New search</Link>
        </Button>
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
        <EmptyState icon={Search} title="No searches yet" description="Describe what you are looking for and Quarry will plan the search with you." action={<Button asChild><Link href="/quarry">Start a search</Link></Button>} />
      ) : (
        <>
          <JobList jobs={jobs} />
          {total > PAGE && (
            <div className="flex items-center justify-between text-sm text-muted-foreground">
              <span>
                {offset + 1}-{Math.min(offset + PAGE, total)} of {total}
              </span>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                  Previous
                </Button>
                <Button variant="outline" size="sm" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
                  Next
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
