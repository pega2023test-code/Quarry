// Row types mirroring supabase/migrations/0008_quarry_core.sql and 0009_quarry_credits.sql.

export type QuarryUseCase = "company_leads" | "decision_makers" | "buyer_requirements" | "general_research";

export type QuarryJobStatus =
  | "draft" | "understanding" | "awaiting_input" | "planning" | "awaiting_approval"
  | "queued" | "running" | "completed" | "partial" | "failed" | "cancelled";

export type QuarrySettingsScope = "platform" | "plan" | "org" | "project";
export type QuarryExportKind = "csv" | "xlsx" | "webhook";
export type QuarryExportStatus = "pending" | "ready" | "failed";

export interface QuarryBriefRow {
  id: string;
  project_id: string;
  org_id: string;
  created_by: string | null;
  text: string;
  spec: Record<string, unknown> | null;
  use_case: QuarryUseCase | null;
  created_at: string;
}

export interface QuarryJobRow {
  id: string;
  brief_id: string;
  project_id: string;
  org_id: string;
  created_by: string | null;
  status: QuarryJobStatus;
  use_case: QuarryUseCase | null;
  instruction: string | null;
  parent_job_id: string | null;
  schedule_id: string | null;
  current_plan_id: string | null;
  budgets: Record<string, unknown>;
  settings_snapshot: Record<string, unknown> | null;
  clarify_round: number;
  credits_reserved: number;
  credits_used: number;
  pages_fetched: number;
  leads_found: number;
  leads_qualified: number;
  stop_reason: string | null;
  error_message: string | null;
  /** A research search's written answer: { answer, citations: [{ n, url, quote }], caveats }. Null for lead searches. */
  result: Record<string, unknown> | null;
  cancel_requested: boolean;
  /** Set when the retention job has deleted this search's results. */
  purged_at: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

export interface QuarryPlanRow {
  id: string;
  job_id: string;
  project_id: string;
  org_id: string;
  version: number;
  plan: Record<string, unknown>;
  estimated_credits: number;
  created_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
}

export interface QuarryQuestionRow {
  id: string;
  job_id: string;
  project_id: string;
  org_id: string;
  round: number;
  question: string;
  options: string[] | null;
  answer: string | null;
  answered_by: string | null;
  answered_at: string | null;
  created_at: string;
}

export interface QuarryJobEventRow {
  id: number;
  job_id: string;
  project_id: string;
  org_id: string;
  stage: string;
  level: "info" | "warn" | "error";
  message: string;
  data: Record<string, unknown> | null;
  created_at: string;
}

export interface QuarryLeadRow {
  id: string;
  job_id: string;
  project_id: string;
  org_id: string;
  fields: Record<string, unknown>;
  fit_score: number | null;
  fit_reason: string | null;
  qualified: boolean;
  fingerprint: string;
  created_at: string;
}

export interface QuarryLeadSourceRow {
  id: string;
  lead_id: string;
  job_id: string;
  project_id: string;
  org_id: string;
  field: string;
  url: string;
  evidence: string | null;
  confidence: number | null;
}

export interface QuarrySeenLeadRow {
  id: string;
  project_id: string;
  org_id: string;
  fingerprint: string;
  first_seen_job_id: string | null;
  created_at: string;
}

export interface QuarryScheduleRow {
  id: string;
  project_id: string;
  org_id: string;
  brief_id: string;
  created_by: string | null;
  plan_snapshot: Record<string, unknown>;
  cron: string | null;
  interval_hours: number | null;
  timezone: string;
  active: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export type QuarryCostKind =
  | "llm_input_tokens" | "llm_output_tokens" | "page_fetch" | "browser_fetch" | "search_call" | "apify_call" | "enrichment_call";

export interface QuarryCostLedgerRow {
  id: number;
  job_id: string;
  org_id: string;
  project_id: string;
  kind: QuarryCostKind;
  provider: string | null;
  units: number;
  unit_cost: number;
  total: number;
  created_at: string;
}

export interface QuarrySettingsRow {
  id: string;
  scope: QuarrySettingsScope;
  scope_id: string | null;
  settings: Record<string, unknown>;
  updated_by: string | null;
  updated_at: string;
}

export interface QuarryExportRow {
  id: string;
  job_id: string;
  project_id: string;
  org_id: string;
  kind: QuarryExportKind;
  status: QuarryExportStatus;
  url: string | null;
  row_count: number | null;
  created_by: string | null;
  created_at: string;
}

export interface QuarryCreditChargeRow {
  job_id: string;
  org_id: string;
  reserved: number;
  from_balance: boolean;
  used: number | null;
  refunded: number | null;
  settled_at: string | null;
  created_at: string;
}
