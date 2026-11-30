"use client";
import Link from "next/link";
import { ArrowLeft, Loader2 } from "lucide-react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { PageTitle } from "@/components/PageTitle";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { PlanReview } from "@/components/quarry/PlanReview";
import { QuestionCards } from "@/components/quarry/QuestionCards";
import { ResultsView } from "@/components/quarry/ResultsView";
import { EventFeed, RunningView } from "@/components/quarry/RunningView";
import { hasResults, isWorking, STATUS_LABEL, useQuarryJob, type JobStatus } from "@/lib/quarry";

const tone = (s: JobStatus): "success" | "destructive" | "default" | "secondary" =>
  s === "completed" ? "success" : s === "failed" ? "destructive" : s === "cancelled" || s === "partial" ? "secondary" : "default";

/** One page for a search from start to finish: what it shows depends on where the search is. */
export default function QuarryJobPage({ params }: { params: { id: string } }) {
  const { id } = params;
  const { view, error, reload } = useQuarryJob(id);

  if (!view) {
    return (
      <div className="flex max-w-4xl flex-col gap-4">
        <Link href="/quarry" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" /> All searches
        </Link>
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role={error ? "alert" : undefined}>
          {error ?? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading...
            </>
          )}
        </p>
      </div>
    );
  }

  const { job } = view;
  const title = (job.instruction ?? "").split("\n")[0] || "Search";

  return (
    <div className="flex max-w-5xl flex-col gap-5">
      <div className="page-head flex flex-col gap-2">
        <Link href="/quarry" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" /> All searches
        </Link>
        <PageTitle>Search</PageTitle>
        <p className="line-clamp-3 text-sm text-muted-foreground">{title}</p>
        <div>
          <Badge variant={tone(job.status)}>{STATUS_LABEL[job.status]}</Badge>
        </div>
      </div>

      <ErrorBoundary name="Search">
        {(job.status === "understanding" || job.status === "planning") && (
          <Card>
            <CardContent className="flex flex-col gap-3 p-5">
              <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> {job.status === "planning" ? "Planning your search" : "Reading your brief"}
              </h2>
              <p className="text-sm text-muted-foreground">Nothing is searched yet. You will review the plan first.</p>
              <EventFeed jobId={job.id} active />
            </CardContent>
          </Card>
        )}
        {job.status === "awaiting_input" && <QuestionCards jobId={job.id} questions={view.questions} onDone={reload} />}
        {job.status === "awaiting_approval" && view.plan && <PlanReview key={view.plan.id} view={view} onChanged={reload} />}
        {(job.status === "queued" || job.status === "running") && <RunningView view={view} onChanged={reload} />}
        {hasResults(job.status) && <ResultsView view={view} />}
        {!isWorking(job.status) && job.status === "draft" && <p className="text-sm text-muted-foreground">This search has not started.</p>}
      </ErrorBoundary>
    </div>
  );
}
