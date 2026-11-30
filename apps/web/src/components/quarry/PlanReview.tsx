"use client";
import { useMemo, useState } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, Loader2, Plus, X } from "lucide-react";
import { estimatePlan } from "@app/core";
import { apiFetch, ApiError, errorMessage } from "@/lib/apiClient";
import { notifyBillingChanged } from "@/lib/useBilling";
import type { ColumnType, JobView, QuarryColumn, QuarrySegment } from "@/lib/quarry";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

const TYPES: ColumnType[] = ["text", "url", "number", "date", "email", "boolean", "list"];
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 p-5">
        <div>
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {hint && <p className="text-sm text-muted-foreground">{hint}</p>}
        </div>
        {children}
      </CardContent>
    </Card>
  );
}

/**
 * The plan, for the person to review before anything is searched: who we are looking for (segments they can keep, rename or
 * remove), what each result row will contain (columns), where we will look, how much we may fetch and what it can cost.
 * Editing saves a NEW version of the plan; approving reserves the credits and starts the run.
 */
export function PlanReview({ view, onChanged }: { view: JobView; onChanged: () => void }) {
  const { job, plan: planRow, limits } = view;
  const original = planRow!.plan;
  const [segments, setSegments] = useState<QuarrySegment[]>(original.segments);
  const [columns, setColumns] = useState<QuarryColumn[]>(original.columns);
  const [queries, setQueries] = useState(original.queries.join("\n"));
  const [pageBudget, setPageBudget] = useState(original.page_budget);
  const [targetLeads, setTargetLeads] = useState(original.target_leads);
  const [newSegment, setNewSegment] = useState("");
  const [newColumn, setNewColumn] = useState("");
  const [busy, setBusy] = useState<"save" | "approve" | null>(null);
  const [problem, setProblem] = useState<{ message: string; billing: boolean } | null>(null);

  const queryList = useMemo(() => queries.split("\n").map((q) => q.trim()).filter((q) => q.length >= 3), [queries]);
  const dirty =
    JSON.stringify(segments) !== JSON.stringify(original.segments) ||
    JSON.stringify(columns) !== JSON.stringify(original.columns) ||
    JSON.stringify(queryList) !== JSON.stringify(original.queries) ||
    pageBudget !== original.page_budget ||
    targetLeads !== original.target_leads;

  const est = limits ? estimatePlan(limits, { pageBudget, targetLeads }) : null;
  const credits = est?.estimatedCredits ?? planRow!.estimated_credits;
  const keptSegments = segments.filter((s) => s.accepted).length;

  async function save(): Promise<boolean> {
    setProblem(null);
    try {
      await apiFetch(`/v1/quarry/jobs/${job.id}/plan`, {
        method: "PUT",
        body: JSON.stringify({ segments, columns, queries: queryList, pageBudget, targetLeads }),
        notify: "Plan saved",
      });
      return true;
    } catch (e) {
      setProblem({ message: errorMessage(e), billing: false });
      return false;
    }
  }

  async function onSave() {
    setBusy("save");
    if (await save()) onChanged();
    setBusy(null);
  }

  async function onApprove() {
    setBusy("approve");
    setProblem(null);
    try {
      if (dirty && !(await save())) return;
      await apiFetch(`/v1/quarry/jobs/${job.id}/approve`, { method: "POST", notify: "Started" });
      onChanged();
    } catch (e) {
      setProblem({ message: errorMessage(e), billing: e instanceof ApiError && e.status === 402 });
    } finally {
      setBusy(null);
      notifyBillingChanged();
    }
  }

  const move = (i: number, d: -1 | 1) =>
    setColumns((cols) => {
      const j = i + d;
      if (j < 0 || j >= cols.length) return cols;
      const next = [...cols];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardContent className="flex flex-col gap-2 p-5">
          <h2 className="text-base font-semibold text-foreground">What we understood</h2>
          <p className="text-sm text-foreground">{original.summary}</p>
          <p className="text-sm text-muted-foreground">{original.icp.summary}</p>
          {original.icp.signals.length > 0 && (
            <p className="text-sm text-muted-foreground">
              <span className="font-medium text-foreground">Good signs:</span> {original.icp.signals.join("; ")}
            </p>
          )}
        </CardContent>
      </Card>

      <Section title="Who to look for" hint="Tap a segment to include or leave it out. Rename it, or remove it entirely.">
        <ul className="flex flex-col gap-2">
          {segments.map((s, i) => (
            <li key={s.id} className="flex flex-col gap-1 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:gap-3">
              <button
                type="button"
                aria-pressed={s.accepted}
                aria-label={`${s.accepted ? "Leave out" : "Include"} ${s.name}`}
                onClick={() => setSegments((all) => all.map((x, k) => (k === i ? { ...x, accepted: !x.accepted } : x)))}
                className={`shrink-0 self-start rounded-full border px-3 py-1 text-xs font-bold [@media(pointer:coarse)]:min-h-11 ${s.accepted ? "border-primary bg-primary/15 text-primary-ink" : "border-border text-muted-foreground"}`}
              >
                {s.accepted ? "Included" : "Left out"}
              </button>
              <div className="min-w-0 flex-1">
                <Input aria-label="Segment name" value={s.name} maxLength={120} onChange={(e) => setSegments((all) => all.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))} />
                {s.reason && <p className="mt-1 text-xs text-muted-foreground">{s.reason}</p>}
              </div>
              <Button variant="ghost" size="sm" aria-label={`Remove ${s.name}`} onClick={() => setSegments((all) => all.filter((_, k) => k !== i))} disabled={segments.length <= 1}>
                <X className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const name = newSegment.trim();
            if (!name || segments.length >= 12) return;
            setSegments((all) => [...all, { id: `custom-${slug(name) || all.length}`, name, reason: "Added by you", rank: all.length + 1, accepted: true }]);
            setNewSegment("");
          }}
        >
          <Input aria-label="Add a segment" placeholder="Add a segment of your own" value={newSegment} maxLength={120} onChange={(e) => setNewSegment(e.target.value)} />
          <Button type="submit" variant="outline">
            <Plus className="h-4 w-4" /> Add
          </Button>
        </form>
        {keptSegments === 0 && <p className="text-sm text-destructive-ink">Keep at least one segment included.</p>}
      </Section>

      <Section title="What each result will contain" hint="These become the columns of your table. Every value will show where it was found.">
        <ul className="flex flex-col gap-2">
          {columns.map((c, i) => (
            <li key={c.key} className="grid grid-cols-[1fr_auto] items-center gap-2 rounded-lg border border-border p-3 sm:grid-cols-[1fr_9rem_auto]">
              <div className="min-w-0">
                <Input aria-label="Column name" value={c.label} maxLength={60} onChange={(e) => setColumns((all) => all.map((x, k) => (k === i ? { ...x, label: e.target.value } : x)))} />
                {(c.description || c.from_enrichment) && (
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {c.description}
                    {c.from_enrichment && <Badge variant="secondary">From a data provider only</Badge>}
                  </p>
                )}
              </div>
              <select aria-label={`Type of ${c.label}`} value={c.type} onChange={(e) => setColumns((all) => all.map((x, k) => (k === i ? { ...x, type: e.target.value as ColumnType } : x)))} className="hidden h-9 rounded-md border border-input bg-background px-2 text-sm sm:block">
                {TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <div className="flex items-center">
                <Button variant="ghost" size="sm" aria-label={`Move ${c.label} up`} onClick={() => move(i, -1)} disabled={i === 0}>
                  <ArrowUp className="h-4 w-4" />
                </Button>
                <Button variant="ghost" size="sm" aria-label={`Move ${c.label} down`} onClick={() => move(i, 1)} disabled={i === columns.length - 1}>
                  <ArrowDown className="h-4 w-4" />
                </Button>
                <Button variant="ghost" size="sm" aria-label={`Remove ${c.label}`} onClick={() => setColumns((all) => all.filter((_, k) => k !== i))} disabled={c.required || columns.length <= 1}>
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const key = slug(newColumn);
            if (!key || !/^[a-z]/.test(key) || columns.some((c) => c.key === key) || columns.length >= 20) return;
            setColumns((all) => [...all, { key, label: newColumn.trim().slice(0, 60), type: "text", description: "", required: false }]);
            setNewColumn("");
          }}
        >
          <Input aria-label="Add a column" placeholder="Add a column (for example: Certifications)" value={newColumn} maxLength={60} onChange={(e) => setNewColumn(e.target.value)} />
          <Button type="submit" variant="outline">
            <Plus className="h-4 w-4" /> Add
          </Button>
        </form>
      </Section>

      <Section title="Where we will look" hint={original.source_strategy.approach}>
        {original.source_strategy.directories.length > 0 && (
          <p className="text-sm text-muted-foreground">
            <span className="font-medium text-foreground">Directories and portals:</span> {original.source_strategy.directories.join(", ")}
          </p>
        )}
        <label htmlFor="plan-queries" className="text-sm font-medium text-foreground">
          Searches we will run (one per line)
        </label>
        <Textarea id="plan-queries" rows={Math.min(10, Math.max(4, queryList.length + 1))} value={queries} onChange={(e) => setQueries(e.target.value)} />
        <p className="text-xs text-muted-foreground">Only public web pages are read. Pages that ask not to be crawled, or that need a login, are skipped.</p>
      </Section>

      <Section title="Budget and cost">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <label htmlFor="budget-pages" className="text-sm font-medium text-foreground">
              Pages to read: {pageBudget}
            </label>
            <input id="budget-pages" type="range" min={5} max={limits?.maxPagesPerJob ?? Math.max(pageBudget, 100)} step={5} value={pageBudget} onChange={(e) => setPageBudget(Number(e.target.value))} className="w-full accent-[var(--brand)]" />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="budget-leads" className="text-sm font-medium text-foreground">
              Leads to aim for: {targetLeads}
            </label>
            <input id="budget-leads" type="range" min={1} max={limits?.maxLeadsPerJob ?? Math.max(targetLeads, 100)} step={1} value={targetLeads} onChange={(e) => setTargetLeads(Number(e.target.value))} className="w-full accent-[var(--brand)]" />
          </div>
        </div>
        <p className="text-sm text-foreground">
          Up to <span className="font-semibold">{credits} credits</span>
          {est ? <> · about {est.expectedLeads} leads expected from {est.pages} pages</> : null}
        </p>
        <p className="text-xs text-muted-foreground">You are charged only for leads that fit your profile. Credits not used are given back when the search ends. The number of leads is an estimate, not a promise.</p>
        {original.assumptions.length > 0 && <p className="text-xs text-muted-foreground">Assumptions: {original.assumptions.join("; ")}</p>}
      </Section>

      {problem && (
        <p role="alert" className="text-sm text-destructive-ink">
          {problem.message}{" "}
          {problem.billing && (
            <Link href="/billing" className="font-medium underline underline-offset-4">
              Open Billing
            </Link>
          )}
        </p>
      )}
      <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-3 border-t border-border bg-background/95 p-3 backdrop-blur">
        <Button onClick={onApprove} disabled={busy !== null || keptSegments === 0 || queryList.length === 0}>
          {busy === "approve" && <Loader2 className="h-4 w-4 animate-spin" />}
          Approve and start ({credits} credits at most)
        </Button>
        <Button variant="outline" onClick={onSave} disabled={busy !== null || !dirty || keptSegments === 0 || queryList.length === 0}>
          {busy === "save" && <Loader2 className="h-4 w-4 animate-spin" />}
          Save changes
        </Button>
        {dirty && <span className="text-xs text-muted-foreground">You have unsaved changes. Approving saves them first.</span>}
      </div>
    </div>
  );
}
