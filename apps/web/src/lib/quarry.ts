"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { rawApiFetch } from "@/lib/apiClient";
import { createClient } from "@/lib/supabase/client";

export type JobStatus =
  | "draft" | "understanding" | "awaiting_input" | "planning" | "awaiting_approval"
  | "queued" | "running" | "completed" | "partial" | "failed" | "cancelled";

export type ColumnType = "text" | "url" | "number" | "date" | "email" | "boolean" | "list";

export interface QuarryColumn {
  key: string;
  label: string;
  type: ColumnType;
  description: string;
  required: boolean;
  from_enrichment?: boolean;
}

export interface QuarrySegment {
  id: string;
  name: string;
  reason: string;
  rank: number;
  accepted: boolean;
}

export interface QuarryPlan {
  use_case: string;
  summary: string;
  icp: { summary: string; industries: string[]; company_size: string; geography: string[]; buyer_roles: string[]; signals: string[]; exclusions: string[] };
  segments: QuarrySegment[];
  columns: QuarryColumn[];
  queries: string[];
  source_strategy: { approach: string; source_types: string[]; directories: string[]; include_domains: string[]; exclude_domains: string[]; notes: string };
  page_budget: number;
  target_leads: number;
  expected_leads: number;
  estimated_credits: number;
  geography: string[];
  assumptions: string[];
}

export interface QuarryQuestion {
  id: string;
  round: number;
  question: string;
  options: string[] | null;
  answer: string | null;
}

export interface QuarryJob {
  id: string;
  brief_id: string;
  status: JobStatus;
  use_case: string | null;
  instruction: string | null;
  credits_reserved: number;
  credits_used: number;
  pages_fetched: number;
  leads_found: number;
  leads_qualified: number;
  stop_reason: string | null;
  error_message: string | null;
  cancel_requested: boolean;
  created_at: string;
  finished_at: string | null;
  budgets: { pageBudget?: number; targetLeads?: number };
  parent_job_id: string | null;
  /** A research search's written answer; null for lead searches. */
  result: QuarryAnswer | null;
}

export interface QuarryAnswer {
  answer: string;
  citations: { n: number; url: string; quote: string }[];
  caveats: string[];
  error?: boolean;
}

export interface JobView {
  job: QuarryJob;
  plan: { id: string; version: number; plan: QuarryPlan; estimated_credits: number } | null;
  questions: QuarryQuestion[];
  limits: { maxPagesPerJob: number; maxLeadsPerJob: number; creditsPerQualifiedLead: number; minCreditsPerJob: number } | null;
}

export interface QuarryEvent {
  id: number;
  stage: string;
  level: "info" | "warn" | "error";
  message: string;
  data: Record<string, unknown> | null;
  created_at: string;
}

export interface LeadSource {
  url: string;
  evidence: string | null;
  confidence: number | null;
}

export interface QuarryLead {
  id: string;
  fields: Record<string, unknown>;
  fit_score: number | null;
  fit_reason: string | null;
  qualified: boolean;
  sources: Record<string, LeadSource[]>;
}

export const STATUS_LABEL: Record<JobStatus, string> = {
  draft: "Draft",
  understanding: "Reading your brief",
  awaiting_input: "Needs your input",
  planning: "Planning",
  awaiting_approval: "Ready for your approval",
  queued: "Waiting to start",
  running: "Running",
  completed: "Completed",
  partial: "Finished with partial results",
  failed: "Stopped",
  cancelled: "Cancelled",
};

/** The job is moving by itself: keep looking for changes. */
export const isWorking = (s: JobStatus) => s === "understanding" || s === "planning" || s === "queued" || s === "running";
export const isFinished = (s: JobStatus) => s === "completed" || s === "partial" || s === "failed" || s === "cancelled";
export const hasResults = (s: JobStatus) => s === "completed" || s === "partial" || s === "failed" || s === "cancelled";

export const STOP_REASON_LABEL: Record<string, string> = {
  page_budget: "reached the page budget",
  credit_limit: "reached the credit limit",
  time_limit: "reached the time limit",
  target_reached: "found the number of leads you asked for",
  sources_exhausted: "ran out of new places to look",
  cancelled: "was cancelled",
  error: "hit a problem",
};

/** Merges new events into the list: no duplicates, oldest first. */
export function mergeEvents(current: QuarryEvent[], incoming: QuarryEvent[]): QuarryEvent[] {
  const byId = new Map<number, QuarryEvent>();
  for (const e of [...current, ...incoming]) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** A cell's value as text a person reads. */
export function formatCell(value: unknown, type: ColumnType): string {
  if (value === null || value === undefined || value === "") return "";
  if (type === "boolean") return value === true || value === "true" ? "Yes" : "No";
  if (type === "list" && Array.isArray(value)) return value.join(", ");
  if (type === "number" && typeof value === "number") return value.toLocaleString("en-IN");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function confidenceLabel(c: number | null | undefined): string {
  if (c === null || c === undefined) return "Unknown";
  return c >= 0.8 ? "High" : c >= 0.5 ? "Medium" : "Low";
}

/** An answer split into plain text and its [n] citation markers, so each marker can link to its source. */
export function answerParts(answer: string): ({ text: string } | { cite: number })[] {
  const parts: ({ text: string } | { cite: number })[] = [];
  let last = 0;
  for (const m of answer.matchAll(/\[(\d{1,3})\]/g)) {
    if (m.index! > last) parts.push({ text: answer.slice(last, m.index) });
    parts.push({ cite: Number(m[1]) });
    last = m.index! + m[0].length;
  }
  if (last < answer.length) parts.push({ text: answer.slice(last) });
  return parts;
}

/** Only ever link to web addresses: a scraped value must not become a `javascript:` link. */
export function safeHref(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

export function fitTone(score: number | null): "success" | "default" | "secondary" {
  if (score === null) return "secondary";
  return score >= 75 ? "success" : score >= 50 ? "default" : "secondary";
}

/**
 * The job, kept fresh. Supabase Realtime pushes a change at once; a poll every few seconds (while the job is moving) is the
 * fallback for when the socket is blocked or drops, so the page never sits on stale news.
 */
export function useQuarryJob(id: string): { view: JobView | null; error: string | null; reload: () => Promise<void> } {
  const [view, setView] = useState<JobView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const statusRef = useRef<JobStatus | null>(null);

  const reload = useCallback(async () => {
    try {
      const v = await rawApiFetch<JobView>(`/v1/quarry/jobs/${id}`, {});
      statusRef.current = v.job.status;
      setView(v);
      setError(null);
    } catch {
      // apiFetch already logged it; show a calm message and keep trying on the next tick.
      setError("We couldn't load this search. Retrying...");
    }
  }, [id]);

  useEffect(() => {
    void reload();
    const supabase = createClient();
    const channel = supabase
      .channel(`quarry-job-${id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "quarry_jobs", filter: `id=eq.${id}` }, () => void reload())
      .subscribe();
    const timer = window.setInterval(() => {
      const s = statusRef.current;
      if (s === null || isWorking(s)) void reload();
    }, 3000);
    return () => {
      window.clearInterval(timer);
      void supabase.removeChannel(channel);
    };
  }, [id, reload]);

  return { view, error, reload };
}

/** The progress feed for a job: Realtime inserts, with a poll as the fallback. */
export function useJobEvents(id: string, active: boolean): QuarryEvent[] {
  const [events, setEvents] = useState<QuarryEvent[]>([]);
  const lastId = useRef(0);

  const load = useCallback(async () => {
    try {
      const r = await rawApiFetch<{ events: QuarryEvent[] }>(`/v1/quarry/jobs/${id}/events?after=${lastId.current}&limit=200`, {});
      if (r.events.length) {
        lastId.current = Math.max(lastId.current, ...r.events.map((e) => e.id));
        setEvents((cur) => mergeEvents(cur, r.events));
      }
    } catch {
      // The next tick tries again.
    }
  }, [id]);

  useEffect(() => {
    void load();
    const supabase = createClient();
    const channel = supabase
      .channel(`quarry-events-${id}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "quarry_job_events", filter: `job_id=eq.${id}` }, (payload) => {
        const e = payload.new as QuarryEvent;
        lastId.current = Math.max(lastId.current, e.id);
        setEvents((cur) => mergeEvents(cur, [e]));
      })
      .subscribe();
    const timer = window.setInterval(() => {
      if (active) void load();
    }, 3000);
    return () => {
      window.clearInterval(timer);
      void supabase.removeChannel(channel);
    };
  }, [id, active, load]);

  return events;
}
