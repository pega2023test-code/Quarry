"use client";
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Download, Loader2, RefreshCw, Search } from "lucide-react";
import { apiFetch, errorMessage, rawApiFetch } from "@/lib/apiClient";
import { toast } from "@/lib/toast";
import { confidenceLabel, fitTone, formatCell, safeHref, STOP_REASON_LABEL, type JobView, type QuarryColumn, type QuarryLead } from "@/lib/quarry";
import { downloadExport } from "@/lib/quarryExport";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { EventFeed } from "./RunningView";
import { Popover } from "./Popover";

const PAGE = 25;

function SourceNote({ lead, col }: { lead: QuarryLead; col: QuarryColumn }) {
  const text = formatCell(lead.fields[col.key], col.type);
  const sources = lead.sources[col.key] ?? [];
  if (!text) return <span className="text-muted-foreground">-</span>;
  if (!sources.length) return <span title="No source was recorded for this value">{text}</span>;
  return (
    <Popover label={`Where "${text.slice(0, 40)}" came from`} trigger={<span className="line-clamp-2 break-words">{text}</span>}>
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Source</p>
      <ul className="flex flex-col gap-3">
        {sources.map((s, i) => {
          const href = safeHref(s.url);
          return (
            <li key={i} className="flex flex-col gap-1">
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-primary-ink underline underline-offset-2">
                  {s.url}
                </a>
              ) : (
                <span className="break-all">{s.url}</span>
              )}
              {s.evidence && <blockquote className="border-l-2 border-border pl-2 text-xs text-muted-foreground">&ldquo;{s.evidence}&rdquo;</blockquote>}
              <span className="text-xs text-muted-foreground">Confidence: {confidenceLabel(s.confidence)}</span>
            </li>
          );
        })}
      </ul>
    </Popover>
  );
}

/** The table of leads: dynamic columns from the plan, a source note on every value, a fit score with its reason. */
export function ResultsView({ view }: { view: JobView }) {
  const router = useRouter();
  const { job, plan } = view;
  const columns = plan?.plan.columns ?? [];
  const [leads, setLeads] = useState<QuarryLead[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [qualifiedOnly, setQualifiedOnly] = useState(true);
  const [sort, setSort] = useState<"fit" | "newest">("fit");
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [refining, setRefining] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setTerm(search.trim());
      setOffset(0);
    }, 300);
    return () => window.clearTimeout(t);
  }, [search]);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    const q = new URLSearchParams({ limit: String(PAGE), offset: String(offset), sort });
    if (qualifiedOnly) q.set("qualified", "true");
    if (term) q.set("q", term);
    try {
      const r = await rawApiFetch<{ leads: QuarryLead[]; total: number }>(`/v1/quarry/jobs/${job.id}/leads?${q}`, {});
      setLeads(r.leads);
      setTotal(r.total);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [job.id, offset, sort, qualifiedOnly, term]);

  useEffect(() => {
    void load();
  }, [load]);

  async function doExport(kind: "csv" | "xlsx") {
    setExporting(kind);
    try {
      await downloadExport(job.id, kind);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setExporting(null);
    }
  }

  async function refine() {
    setBusy(true);
    try {
      const r = await apiFetch<{ jobId: string }>(`/v1/quarry/jobs/${job.id}/refine`, { method: "POST", body: JSON.stringify({ instruction }), notify: "Started a refined search" });
      router.push(`/quarry/${r.jobId}`);
    } catch {
      // apiFetch already showed the reason.
    } finally {
      setBusy(false);
    }
  }

  const stop = job.stop_reason ? STOP_REASON_LABEL[job.stop_reason] : null;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-1 p-5 text-sm">
          <p className="text-foreground">
            <span className="font-semibold">{job.leads_qualified.toLocaleString("en-IN")}</span> leads fit your profile, out of {job.leads_found.toLocaleString("en-IN")} found from {job.pages_fetched.toLocaleString("en-IN")} pages.
            {stop ? ` The search ${stop}.` : ""}
          </p>
          <p className="text-muted-foreground">
            {job.credits_used.toLocaleString("en-IN")} credits used{job.credits_reserved > job.credits_used ? `, ${(job.credits_reserved - job.credits_used).toLocaleString("en-IN")} given back` : ""}.
          </p>
          {job.status === "failed" && job.error_message && <p className="text-destructive-ink">{job.error_message}</p>}
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input aria-label="Search results" className="pl-9" placeholder="Search by company" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <label className="flex items-center gap-2 text-sm text-foreground [@media(pointer:coarse)]:min-h-11">
          <input type="checkbox" checked={qualifiedOnly} onChange={(e) => { setQualifiedOnly(e.target.checked); setOffset(0); }} className="h-4 w-4 accent-[var(--brand)]" />
          Fits my profile only
        </label>
        <select aria-label="Sort by" value={sort} onChange={(e) => { setSort(e.target.value as "fit" | "newest"); setOffset(0); }} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
          <option value="fit">Best fit first</option>
          <option value="newest">Newest first</option>
        </select>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => doExport("csv")} disabled={exporting !== null || total === 0}>
            {exporting === "csv" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} CSV
          </Button>
          <Button variant="outline" size="sm" onClick={() => doExport("xlsx")} disabled={exporting !== null || total === 0}>
            {exporting === "xlsx" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Excel
          </Button>
          <Button variant="outline" size="sm" onClick={() => setRefining((r) => !r)}>
            <RefreshCw className="h-4 w-4" /> Refine
          </Button>
        </div>
      </div>

      {refining && (
        <Card>
          <CardContent className="flex flex-col gap-3 p-5">
            <label htmlFor="refine" className="text-sm font-medium text-foreground">
              What should change? We will run a new search with your instruction added.
            </label>
            <Textarea id="refine" rows={3} maxLength={2000} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder="For example: only companies with more than 50 employees, skip trading companies" />
            <div>
              <Button onClick={refine} disabled={busy || instruction.trim().length < 3}>
                {busy && <Loader2 className="h-4 w-4 animate-spin" />} Start refined search
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {failed ? (
        <div role="alert" className="flex items-center gap-3 text-sm text-destructive-ink">
          We couldn&apos;t load the results.
          <Button variant="outline" size="sm" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : !loading && leads.length === 0 ? (
        <EmptyState
          icon={Search}
          title={qualifiedOnly || term ? "No results match" : "No leads were found"}
          description={qualifiedOnly || term ? "Try turning off the filter, or searching for something else." : "Try rewording your brief, or widening the places to look."}
        />
      ) : (
        <Table aria-label="Leads">
          <TableHeader>
            <TableRow>
              <TableHead>Fit</TableHead>
              {columns.map((c) => (
                <TableHead key={c.key}>{c.label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {leads.map((l) => (
              <TableRow key={l.id}>
                <TableCell className="whitespace-nowrap">
                  {l.fit_score === null ? (
                    <span className="text-muted-foreground">-</span>
                  ) : (
                    <Popover label={`Why this fit score: ${l.fit_score}`} trigger={<Badge variant={fitTone(l.fit_score)}>{l.fit_score}</Badge>}>
                      <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Why this score</p>
                      <p>{l.fit_reason || "No reason was recorded."}</p>
                      {!l.qualified && <p className="mt-2 text-xs text-muted-foreground">Below the bar for a good fit.</p>}
                    </Popover>
                  )}
                </TableCell>
                {columns.map((c) => (
                  <TableCell key={c.key} className="max-w-64 align-top">
                    <SourceNote lead={l} col={c} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {total > PAGE && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            {offset + 1}-{Math.min(offset + PAGE, total)} of {total.toLocaleString("en-IN")}
          </span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              Previous
            </Button>
            <Button variant="outline" size="sm" disabled={offset + PAGE >= total || loading} onClick={() => setOffset(offset + PAGE)}>
              Next
            </Button>
          </div>
        </div>
      )}

      <details className="rounded-lg border border-border bg-card p-4 text-sm">
        <summary className="cursor-pointer font-medium text-foreground">What happened during the search</summary>
        <div className="mt-3">
          <EventFeed jobId={job.id} active={false} />
        </div>
      </details>
    </div>
  );
}
