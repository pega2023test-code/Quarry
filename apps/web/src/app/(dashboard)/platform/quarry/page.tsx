"use client";
import { useCallback, useEffect, useState } from "react";
import { Loader2, Search } from "lucide-react";
import { PageTitle } from "@/components/PageTitle";
import { SettingsForm, type SettingsView } from "@/components/quarry/SettingsForm";
import { apiFetch, errorMessage, rawApiFetch } from "@/lib/apiClient";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

interface PlatformSettings {
  platform: SettingsView;
  plans: (SettingsView & { id: string; key: string; name: string; is_trial: boolean; active: boolean })[];
}
interface KeyRow {
  name: string;
  label: string;
  set: boolean;
  updatedAt: string | null;
}
interface Costs {
  days: number;
  totals: { cost: number; revenue: number; jobs: number; qualifiedLeads: number; costPerQualifiedLead: number | null };
  byKind: Record<string, number>;
  organizations: { orgId: string; name: string; cost: number; revenue: number; jobs: number; qualifiedLeads: number; creditsUsed: number; costPerQualifiedLead: number | null }[];
}

const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const KIND_LABEL: Record<string, string> = {
  llm_input_tokens: "AI reading",
  llm_output_tokens: "AI writing",
  page_fetch: "Pages read",
  browser_fetch: "Pages read in a browser",
  search_call: "Web searches",
  apify_call: "Apify",
  enrichment_call: "Data providers",
};

function KeysCard() {
  const [keys, setKeys] = useState<KeyRow[] | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setKeys((await rawApiFetch<{ keys: KeyRow[] }>("/v1/platform/quarry/keys", {})).keys);
    } catch {
      setKeys([]);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function saveKey(name: string) {
    setBusy(name);
    try {
      await apiFetch(`/v1/platform/quarry/keys/${name}`, { method: "PUT", body: JSON.stringify({ apiKey: values[name] }), notify: "Key saved" });
      setValues((v) => ({ ...v, [name]: "" }));
      await load();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }
  async function removeKey(name: string) {
    setBusy(name);
    try {
      await apiFetch(`/v1/platform/quarry/keys/${name}`, { method: "DELETE", notify: "Key removed" });
      await load();
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold text-foreground">Platform keys</h2>
        <p className="text-sm text-muted-foreground">Used for organizations that have no key of their own. Saved encrypted and never shown again.</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {keys === null ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : (
          keys.map((k) => (
            <div key={k.name} className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex flex-1 flex-col gap-1">
                <label htmlFor={`pk-${k.name}`} className="text-sm font-medium text-foreground">
                  {k.label} <span className="text-xs font-normal text-muted-foreground">{k.set ? "· a key is saved" : "· no key yet"}</span>
                </label>
                <Input id={`pk-${k.name}`} type="password" autoComplete="off" placeholder={k.set ? "Paste a new key to replace it" : "Paste the key"} value={values[k.name] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [k.name]: e.target.value }))} />
              </div>
              <Button onClick={() => saveKey(k.name)} disabled={busy !== null || (values[k.name] ?? "").trim().length < 8}>
                {busy === k.name && <Loader2 className="h-4 w-4 animate-spin" />} Save
              </Button>
              {k.set && (
                <Button variant="outline" onClick={() => removeKey(k.name)} disabled={busy !== null}>
                  Remove
                </Button>
              )}
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}

function CostsCard() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<Costs | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setData(null);
    rawApiFetch<Costs>(`/v1/platform/quarry/costs?days=${days}`, {})
      .then((d) => live && (setData(d), setFailed(false)))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [days]);

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">What it cost against what was paid</h2>
          <p className="text-sm text-muted-foreground">Running costs from the ledger, set against payments received.</p>
        </div>
        <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {failed ? (
          <p role="alert" className="text-sm text-destructive-ink">We couldn&apos;t load the costs.</p>
        ) : !data ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                ["Running cost", money(data.totals.cost)],
                ["Payments received", money(data.totals.revenue)],
                ["Qualified leads", data.totals.qualifiedLeads.toLocaleString("en-IN")],
                ["Cost per qualified lead", data.totals.costPerQualifiedLead === null ? "-" : money(data.totals.costPerQualifiedLead)],
              ].map(([label, value]) => (
                <div key={label} className="rounded-lg border border-border p-3">
                  <div className="text-lg font-semibold tabular-nums text-foreground">{value}</div>
                  <div className="text-xs text-muted-foreground">{label}</div>
                </div>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">{Object.entries(data.byKind).map(([k, v]) => `${KIND_LABEL[k] ?? k}: ${money(v)}`).join(" · ") || "No usage yet."}</p>
            {data.organizations.length > 0 && (
              <Table aria-label="By organization">
                <TableHeader>
                  <TableRow>
                    <TableHead>Organization</TableHead>
                    <TableHead>Cost</TableHead>
                    <TableHead>Paid</TableHead>
                    <TableHead>Searches</TableHead>
                    <TableHead>Qualified leads</TableHead>
                    <TableHead>Per lead</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.organizations.map((o) => (
                    <TableRow key={o.orgId}>
                      <TableCell>{o.name}</TableCell>
                      <TableCell className={o.cost > o.revenue ? "text-destructive-ink" : undefined}>{money(o.cost)}</TableCell>
                      <TableCell>{money(o.revenue)}</TableCell>
                      <TableCell>{o.jobs}</TableCell>
                      <TableCell>{o.qualifiedLeads}</TableCell>
                      <TableCell>{o.costPerQualifiedLead === null ? "-" : money(o.costPerQualifiedLead)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function PlanForm({ plan }: { plan: PlatformSettings["plans"][number] }) {
  const path = `/v1/platform/quarry/plans/${plan.id}/settings`;
  const load = useCallback(async () => {
    const all = await rawApiFetch<PlatformSettings>("/v1/platform/quarry/settings", {});
    return all.plans.find((p) => p.id === plan.id) ?? plan;
  }, [plan]);
  const save = useCallback((settings: Record<string, unknown>) => apiFetch<SettingsView>(path, { method: "PUT", body: JSON.stringify({ settings }), notify: false }), [path]);
  return <SettingsForm scope="plan" title={`${plan.name} plan`} description="Pricing for this plan, and limits that can only be lower than the platform's." load={load} save={save} />;
}

/** The platform's side of Quarry: defaults for everyone, each plan's limits and pricing, the search and Apify keys, and cost against revenue. */
export default function PlatformQuarryPage() {
  const [all, setAll] = useState<PlatformSettings | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    rawApiFetch<PlatformSettings>("/v1/platform/quarry/settings", {}).then(setAll).catch(() => setFailed(true));
  }, []);

  const loadPlatform = useCallback(async () => (await rawApiFetch<PlatformSettings>("/v1/platform/quarry/settings", {})).platform, []);
  const savePlatform = useCallback((settings: Record<string, unknown>) => apiFetch<SettingsView>("/v1/platform/quarry/settings", { method: "PUT", body: JSON.stringify({ settings }), notify: false }), []);

  return (
    <div className="flex w-full max-w-4xl flex-col gap-5">
      <div className="page-head flex flex-col gap-1">
        <PageTitle icon={Search}>Quarry</PageTitle>
        <p className="text-sm text-muted-foreground">Limits, pricing and keys for the search product. Each plan, organization and project can only narrow what is set here.</p>
      </div>
      <KeysCard />
      <SettingsForm scope="platform" title="Platform defaults" description="Apply to every organization unless a plan, organization or project narrows them." load={loadPlatform} save={savePlatform} />
      {failed ? (
        <p role="alert" className="text-sm text-destructive-ink">We couldn&apos;t load the plans.</p>
      ) : (
        all?.plans.filter((p) => p.active).map((p) => <PlanForm key={p.id} plan={p} />)
      )}
      <CostsCard />
    </div>
  );
}
