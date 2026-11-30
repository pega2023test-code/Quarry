"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { QUARRY_DEFAULTS, SETTING_LABELS, type QuarrySettings } from "@app/core";
import { apiFetch, errorMessage, rawApiFetch } from "@/lib/apiClient";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export interface SettingsView {
  own: Record<string, unknown>;
  inherited: QuarrySettings;
  effective: QuarrySettings;
}
export type SettingsScope = "platform" | "plan" | "org" | "project";

const USE_CASES = [
  ["company_leads", "Companies to approach"],
  ["decision_makers", "People at companies"],
  ["buyer_requirements", "Tenders and buy requests"],
  ["general_research", "Research questions"],
] as const;
const BACKENDS = [
  ["http", "Plain pages"],
  ["browser", "Pages that need a browser"],
  ["apify", "Hard-to-read pages (Apify)"],
] as const;
const NUMBERS: { key: keyof QuarrySettings; hint?: string }[] = [
  { key: "maxPagesPerJob" },
  { key: "maxLeadsPerJob" },
  { key: "maxConcurrentJobs" },
  { key: "maxJobMinutes" },
  { key: "qualifiedScoreThreshold", hint: "Higher is stricter (0 to 100)." },
  { key: "freshnessCutoffDays" },
  { key: "retentionDays" },
];
const PRICING: (keyof QuarrySettings)[] = ["creditsPerQualifiedLead", "minCreditsPerJob"];
const COSTS = ["pageFetch", "browserFetch", "searchCall", "apifyCall", "enrichmentCall", "llmInputPer1k", "llmOutputPer1k"] as const;
const COST_LABEL: Record<(typeof COSTS)[number], string> = {
  pageFetch: "Reading a page",
  browserFetch: "Reading a page in a browser",
  searchCall: "One web search",
  apifyCall: "One Apify page",
  enrichmentCall: "One data-provider lookup",
  llmInputPer1k: "AI, per 1,000 words read",
  llmOutputPer1k: "AI, per 1,000 words written",
};

const lines = (v: unknown): string => (Array.isArray(v) ? v.join("\n") : "");
const toList = (s: string): string[] => s.split("\n").map((x) => x.trim()).filter(Boolean);

/**
 * One level of Quarry's settings. Each level can only narrow what the one above allows: a blank box means "use what the level
 * above says", and the hint beside a number shows that upper limit. Pricing and the directory lists are the platform's and the
 * plan's alone.
 */
export function SettingsForm({
  scope,
  title,
  description,
  load,
  save,
}: {
  scope: SettingsScope;
  title: string;
  description: string;
  load: () => Promise<SettingsView>;
  save: (settings: Record<string, unknown>) => Promise<SettingsView>;
}) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const top = scope === "platform" || scope === "plan";

  const refresh = useCallback(async () => {
    try {
      const v = await load();
      setView(v);
      setDraft(v.own);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [load]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const dirty = useMemo(() => view !== null && JSON.stringify(draft) !== JSON.stringify(view.own), [draft, view]);
  if (failed) {
    return (
      <p role="alert" className="text-sm text-destructive-ink">
        We couldn&apos;t load these settings.{" "}
        <button type="button" className="underline" onClick={() => void refresh()}>
          Try again
        </button>
      </p>
    );
  }
  if (!view) return <p className="text-sm text-muted-foreground">Loading...</p>;

  const above = scope === "platform" ? QUARRY_DEFAULTS : view.inherited;
  const set = (key: string, value: unknown) => setDraft((d) => (value === undefined ? Object.fromEntries(Object.entries(d).filter(([k]) => k !== key)) : { ...d, [key]: value }));
  const current = <K extends keyof QuarrySettings>(key: K): QuarrySettings[K] => (key in draft ? (draft[key] as QuarrySettings[K]) : above[key]);

  async function onSave() {
    setBusy(true);
    try {
      const v = await save(draft);
      setView(v);
      setDraft(v.own);
      toast.success("Saved");
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const toggleIn = (key: "enabledUseCases" | "fetchBackends", value: string, on: boolean) => {
    const base = current(key) as string[];
    const next = on ? [...new Set([...base, value])] : base.filter((x) => x !== value);
    set(key, next);
  };

  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-2 text-sm font-semibold text-foreground">Limits</legend>
          {NUMBERS.map(({ key, hint }) => (
            <div key={key} className="flex flex-col gap-1">
              <label htmlFor={`qs-${key}`} className="text-sm font-medium text-foreground">
                {SETTING_LABELS[key]}
              </label>
              <Input
                id={`qs-${key}`}
                inputMode="numeric"
                value={key in draft ? String(draft[key]) : ""}
                placeholder={`${above[key] as number}${top ? "" : " (from above)"}`}
                onChange={(e) => {
                  const t = e.target.value.trim();
                  if (t === "") return set(key, undefined);
                  const n = Number(t);
                  if (Number.isInteger(n) && n >= 0) set(key, n);
                }}
              />
              <p className="text-xs text-muted-foreground">
                {top ? "" : `Up to ${above[key] as number}. `}Now in effect: {view.effective[key] as number}. {hint}
              </p>
            </div>
          ))}
        </fieldset>

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-semibold text-foreground">{SETTING_LABELS.enabledUseCases}</legend>
          {USE_CASES.map(([id, label]) => (
            <label key={id} className="flex items-center gap-2 text-sm text-foreground [@media(pointer:coarse)]:min-h-11">
              <input type="checkbox" className="h-4 w-4 accent-[var(--brand)]" disabled={!above.enabledUseCases.includes(id)} checked={current("enabledUseCases").includes(id)} onChange={(e) => toggleIn("enabledUseCases", id, e.target.checked)} />
              {label}
            </label>
          ))}
        </fieldset>

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-semibold text-foreground">{SETTING_LABELS.fetchBackends}</legend>
          {BACKENDS.map(([id, label]) => (
            <label key={id} className="flex items-center gap-2 text-sm text-foreground [@media(pointer:coarse)]:min-h-11">
              <input type="checkbox" className="h-4 w-4 accent-[var(--brand)]" disabled={scope !== "platform" && !above.fetchBackends.includes(id)} checked={current("fetchBackends").includes(id)} onChange={(e) => toggleIn("fetchBackends", id, e.target.checked)} />
              {label}
            </label>
          ))}
          {scope === "platform" && <p className="text-xs text-muted-foreground">Apify also needs a key (see Platform keys). Plans and organizations can switch it off, never on.</p>}
        </fieldset>

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-semibold text-foreground">Permissions</legend>
          {(["schedulingAllowed", "webhookExportAllowed", "researchContextEnabled"] as const).map((key) => (
            <label key={key} className="flex items-center gap-2 text-sm text-foreground [@media(pointer:coarse)]:min-h-11">
              <input type="checkbox" className="h-4 w-4 accent-[var(--brand)]" disabled={scope !== "platform" && !above[key]} checked={current(key)} onChange={(e) => set(key, e.target.checked)} />
              {SETTING_LABELS[key]}
            </label>
          ))}
        </fieldset>

        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-2 text-sm font-semibold text-foreground">Search and models</legend>
          <div className="flex flex-col gap-1">
            <label htmlFor="qs-provider" className="text-sm font-medium text-foreground">
              {SETTING_LABELS.searchProvider}
            </label>
            <select id="qs-provider" className="h-9 rounded-md border border-input bg-background px-2 text-sm" value={current("searchProvider")} onChange={(e) => set("searchProvider", e.target.value)}>
              <option value="serper">Serper</option>
              <option value="brave">Brave Search</option>
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="qs-geo" className="text-sm font-medium text-foreground">
              {SETTING_LABELS.defaultGeography}
            </label>
            <Input id="qs-geo" value={current("defaultGeography")} onChange={(e) => set("defaultGeography", e.target.value)} />
          </div>
          {(["modelStrong", "modelFast"] as const).map((key) => (
            <div key={key} className="flex flex-col gap-1">
              <label htmlFor={`qs-${key}`} className="text-sm font-medium text-foreground">
                {SETTING_LABELS[key]}
              </label>
              <Input id={`qs-${key}`} value={current(key)} onChange={(e) => set(key, e.target.value)} />
              <p className="text-xs text-muted-foreground">&ldquo;auto&rdquo; picks the best connected model for the job.</p>
            </div>
          ))}
        </fieldset>

        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-2 text-sm font-semibold text-foreground">Websites</legend>
          <div className="flex flex-col gap-1">
            <label htmlFor="qs-allow" className="text-sm font-medium text-foreground">
              {SETTING_LABELS.domainAllow}
            </label>
            <Textarea id="qs-allow" rows={4} placeholder="Leave empty to allow any website. One per line." value={draft.domainAllow === undefined || draft.domainAllow === null ? "" : lines(draft.domainAllow)} onChange={(e) => set("domainAllow", e.target.value.trim() ? toList(e.target.value) : undefined)} />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="qs-deny" className="text-sm font-medium text-foreground">
              {SETTING_LABELS.domainDeny}
            </label>
            <Textarea id="qs-deny" rows={4} placeholder="One per line." value={lines(draft.domainDeny)} onChange={(e) => set("domainDeny", e.target.value.trim() ? toList(e.target.value) : undefined)} />
          </div>
        </fieldset>

        {top && (
          <fieldset className="flex flex-col gap-4">
            <legend className="mb-2 text-sm font-semibold text-foreground">Pricing and costs</legend>
            <div className="grid gap-4 sm:grid-cols-2">
              {PRICING.map((key) => (
                <div key={key} className="flex flex-col gap-1">
                  <label htmlFor={`qs-${key}`} className="text-sm font-medium text-foreground">
                    {SETTING_LABELS[key]}
                  </label>
                  <Input id={`qs-${key}`} inputMode="decimal" value={key in draft ? String(draft[key]) : ""} placeholder={String(above[key] as number)} onChange={(e) => {
                    const t = e.target.value.trim();
                    if (t === "") return set(key, undefined);
                    const n = Number(t);
                    if (Number.isFinite(n) && n >= 0) set(key, n);
                  }} />
                </div>
              ))}
            </div>
            <p className="text-sm font-medium text-foreground">What each step costs you (in rupees), for the cost report</p>
            <div className="grid gap-4 sm:grid-cols-3">
              {COSTS.map((c) => {
                const own = (draft.unitCosts as Record<string, number> | undefined) ?? {};
                return (
                  <div key={c} className="flex flex-col gap-1">
                    <label htmlFor={`qs-cost-${c}`} className="text-xs text-muted-foreground">
                      {COST_LABEL[c]}
                    </label>
                    <Input id={`qs-cost-${c}`} inputMode="decimal" value={c in own ? String(own[c]) : ""} placeholder={String(above.unitCosts[c])} onChange={(e) => {
                      const t = e.target.value.trim();
                      const next = { ...own };
                      if (t === "") delete next[c];
                      else if (Number.isFinite(Number(t)) && Number(t) >= 0) next[c] = Number(t);
                      set("unitCosts", Object.keys(next).length ? next : undefined);
                    }} />
                  </div>
                );
              })}
            </div>
            <div className="flex flex-col gap-3">
              <p className="text-sm font-medium text-foreground">{SETTING_LABELS.sourceDomains}</p>
              <p className="text-xs text-muted-foreground">Websites worth searching for each kind of search (for example tender portals). One per line.</p>
              {USE_CASES.map(([id, label]) => {
                const own = (draft.sourceDomains as Record<string, string[]> | undefined) ?? {};
                return (
                  <div key={id} className="flex flex-col gap-1">
                    <label htmlFor={`qs-src-${id}`} className="text-xs text-muted-foreground">
                      {label}
                    </label>
                    <Textarea id={`qs-src-${id}`} rows={2} value={lines(own[id])} onChange={(e) => {
                      const next = { ...own, [id]: toList(e.target.value) };
                      if (!next[id]!.length) delete next[id];
                      set("sourceDomains", Object.keys(next).length ? next : undefined);
                    }} />
                  </div>
                );
              })}
            </div>
          </fieldset>
        )}

        <div className="flex items-center gap-3">
          <Button onClick={onSave} disabled={busy || !dirty}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} Save settings
          </Button>
          {dirty && (
            <Button variant="ghost" onClick={() => setDraft(view.own)} disabled={busy}>
              Discard changes
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

/** The organization's or the project's own level: loads and saves through the API with the usual plain-words errors. */
export function ScopedSettings({ scope, id, title, description }: { scope: "org" | "project"; id: string; title: string; description: string }) {
  const path = scope === "org" ? `/v1/orgs/${id}/quarry/settings` : `/v1/projects/${id}/quarry/settings`;
  const load = useCallback(() => rawApiFetch<SettingsView>(path, {}), [path]);
  const save = useCallback((settings: Record<string, unknown>) => apiFetch<SettingsView>(path, { method: "PUT", body: JSON.stringify({ settings }), notify: false }), [path]);
  return <SettingsForm key={path} scope={scope} title={title} description={description} load={load} save={save} />;
}
