"use client";
import Link from "next/link";
import { STATUS_LABEL, type JobStatus } from "@/lib/quarry";
import { Badge } from "@/components/ui/badge";

export interface JobListItem {
  id: string;
  status: JobStatus;
  created_at: string;
  leads_qualified: number;
  leads_found: number;
  quarry_briefs: { text: string } | null;
}

export function JobList({ jobs }: { jobs: JobListItem[] }) {
  return (
    <ul className="flex flex-col gap-2">
      {jobs.map((j) => (
        <li key={j.id}>
          <Link href={`/quarry/${j.id}`} className="flex flex-col gap-1 rounded-lg border border-border bg-card p-4 transition-colors hover:bg-accent sm:flex-row sm:items-center sm:gap-4">
            <span className="line-clamp-2 min-w-0 flex-1 text-sm text-foreground">{j.quarry_briefs?.text ?? "Search"}</span>
            <span className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
              {j.leads_found > 0 && <span>{j.leads_qualified} of {j.leads_found} fit</span>}
              <span>{new Date(j.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</span>
              <Badge variant={j.status === "completed" ? "success" : j.status === "failed" ? "destructive" : "secondary"}>{STATUS_LABEL[j.status]}</Badge>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
