"use client";
import { ScopedSettings } from "@/components/quarry/SettingsForm";
import { useCallback, useEffect, useState } from "react";
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { useWorkspace } from "@/components/WorkspaceProvider";
import { apiFetch, ApiError } from "@/lib/apiClient";
import { PROVIDERS, providerInfo, type ProviderInfo } from "@/lib/providerCatalog";
import type { ConnectionRow, OrganizationRow } from "@/lib/types";
import { TeamSettings } from "@/components/TeamSettings";
import { ModelPicker, defaultModelFor, type AiModelOption } from "@/components/ModelPicker";
import { PageTitle } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/lib/toast";

const STATUS_LABEL: Record<string, string> = { connected: "Connected", needs_reconnect: "Needs reconnect", disconnected: "Not connected" };
const STATUS_VARIANT: Record<string, "success" | "destructive" | "secondary"> = { connected: "success", needs_reconnect: "destructive", disconnected: "secondary" };

/**
 * The organization: its name, its team (see TeamSettings), and the integrations it connects with its own keys.
 * Integrations today are the AI providers; to add another kind (email, storage, a CRM...), add its providers in
 * lib/providerCatalog.ts and packages/providers, and a section like the one below.
 */
export default function OrganizationPage() {
  const { project } = useWorkspace();
  const orgId = project?.org_id ?? null;

  const [org, setOrg] = useState<OrganizationRow | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState("");
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);

  const [connections, setConnections] = useState<ConnectionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Connect dialog
  const [picking, setPicking] = useState(false);
  const [providerId, setProviderId] = useState("");
  const [adding, setAdding] = useState<ProviderInfo | null>(null);
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edit dialog
  const [editing, setEditing] = useState<ConnectionRow | null>(null);
  const [editKey, setEditKey] = useState("");
  const [editModel, setEditModel] = useState("");
  const [editInitialModel, setEditInitialModel] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Model list for whichever dialog is open (never both)
  const [modelOptions, setModelOptions] = useState<AiModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelListError, setModelListError] = useState<string | null>(null);
  const [modelsLoadedFor, setModelsLoadedFor] = useState<string | null>(null);

  useEffect(() => {
    if (!orgId) return;
    apiFetch<OrganizationRow>(`/v1/orgs/${orgId}`)
      .then(setOrg)
      .catch(() => setOrg(null));
  }, [orgId]);

  const refresh = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      setConnections(await apiFetch<ConnectionRow[]>(`/v1/orgs/${orgId}/connections`, { notify: false }));
      setListError(null);
    } catch {
      setListError("Couldn't load the integrations. Try again in a moment.");
    } finally {
      setLoading(false);
    }
  }, [orgId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function saveName() {
    if (!orgId || !nameValue.trim()) return;
    setNameBusy(true);
    setNameError(null);
    try {
      setOrg(await apiFetch<OrganizationRow>(`/v1/orgs/${orgId}`, { method: "PATCH", body: JSON.stringify({ name: nameValue.trim() }) }));
      setEditingName(false);
    } catch (e) {
      setNameError(e instanceof ApiError && e.status === 404 ? "You need admin access to rename this organization." : "Couldn't save.");
    } finally {
      setNameBusy(false);
    }
  }

  async function loadModels(fetcher: () => Promise<unknown>) {
    setModelOptions([]);
    setModelListError(null);
    setModelsLoading(true);
    try {
      setModelOptions(((await fetcher()) as { models: AiModelOption[] }).models);
    } catch (e) {
      setModelListError(e instanceof Error ? e.message : "Couldn't load the model list.");
    } finally {
      setModelsLoading(false);
    }
  }

  // OpenRouter's list is public, so it loads straight away; the other providers need the key first.
  function loadModelsForNewConnection(provider: string, apiKey?: string) {
    const key = apiKey?.trim() ?? "";
    if (provider !== "openrouter" && key.length < 10) return;
    const loadKey = `${provider}:${provider === "openrouter" ? "" : key}`;
    if (loadKey === modelsLoadedFor) return;
    setModelsLoadedFor(loadKey);
    void loadModels(() => apiFetch(`/v1/orgs/${orgId}/ai-models`, { method: "POST", notify: false, body: JSON.stringify({ provider, ...(key ? { apiKey: key } : {}) }) }));
  }

  function startAdding() {
    const p = providerInfo(providerId);
    if (!p) return;
    setPicking(false);
    setAdding(p);
    setCredentials({});
    setError(null);
    setModelsLoadedFor(null);
    setModelOptions([]);
    setModelListError(null);
    loadModelsForNewConnection(p.id);
  }

  async function createConnection() {
    if (!orgId || !adding) return;
    setError(null);
    setConnecting(true);
    try {
      const created = await apiFetch<{ testResult?: { ok: boolean; error?: string } }>(`/v1/orgs/${orgId}/connections`, {
        method: "POST",
        notify: false,
        body: JSON.stringify({ kind: adding.kind, provider: adding.id, credentials }),
      });
      if (created.testResult?.ok) toast.success("Connected");
      else toast.error(`Saved, but the check failed: ${created.testResult?.error ?? "the provider rejected the key"}`);
      setAdding(null);
      setCredentials({});
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 403 ? "You need admin access to connect providers." : e instanceof Error ? e.message : "Couldn't connect.");
    } finally {
      setConnecting(false);
    }
  }

  async function testConnection(conn: ConnectionRow) {
    if (!orgId) return;
    setBusyId(conn.id);
    try {
      const res = await apiFetch<{ testResult?: { ok: boolean; error?: string } }>(`/v1/orgs/${orgId}/connections/${conn.id}/test`, { method: "POST", notify: false });
      if (res.testResult?.ok) toast.success("Connection works");
      else toast.error(res.testResult?.error ?? "The check failed");
      await refresh();
    } catch {
      /* apiFetch already showed the error */
    } finally {
      setBusyId(null);
    }
  }

  async function removeConnection(conn: ConnectionRow) {
    if (!orgId || !confirm(`Remove ${providerInfo(conn.provider)?.label ?? conn.provider}? Its saved key is deleted.`)) return;
    setBusyId(conn.id);
    try {
      await apiFetch(`/v1/orgs/${orgId}/connections/${conn.id}`, { method: "DELETE", notify: "Removed" });
      await refresh();
    } catch {
      /* apiFetch already showed the error */
    } finally {
      setBusyId(null);
    }
  }

  async function openEdit(conn: ConnectionRow) {
    setEditing(conn);
    setEditKey("");
    const current = conn.model || defaultModelFor(conn.provider);
    setEditModel(current);
    setEditInitialModel(current);
    setEditEmail(conn.account_email ?? "");
    setEditError(null);
    await loadModels(() => apiFetch(`/v1/orgs/${orgId}/connections/${conn.id}/models`, { notify: false }));
  }

  async function saveEdit() {
    if (!orgId || !editing) return;
    setEditBusy(true);
    setEditError(null);
    try {
      const res = await apiFetch<{ testResult?: { ok: boolean; error?: string } }>(`/v1/orgs/${orgId}/connections/${editing.id}/credentials`, {
        method: "PATCH",
        notify: false,
        // Only what changed: saving a new key alone must not pin the connection to the model shown.
        body: JSON.stringify({
          ...(editKey.trim() ? { apiKey: editKey.trim() } : {}),
          ...(editModel.trim() !== editInitialModel ? { model: editModel.trim() || null } : {}),
          ...(editEmail.trim() !== (editing.account_email ?? "") ? { accountEmail: editEmail.trim() || null } : {}),
        }),
      });
      if (res.testResult?.ok) toast.success("Saved. Connection works");
      else toast.error(`Saved, but the check failed: ${res.testResult?.error ?? ""}`);
      setEditing(null);
      await refresh();
    } catch (e) {
      setEditError(e instanceof Error ? e.message : "Couldn't save.");
    } finally {
      setEditBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="page-head flex flex-col gap-1">
        <PageTitle>Organization</PageTitle>
        <p className="text-sm text-muted-foreground">Your organization&apos;s name, the integrations it uses, and who can access it.</p>
      </div>

      <Card>
        <CardHeader className="flex-row items-center justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Organization</p>
            {editingName ? (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <Input aria-label="Organization name" value={nameValue} onChange={(e) => setNameValue(e.target.value)} className="w-64" autoFocus />
                <Button size="sm" onClick={saveName} disabled={nameBusy || !nameValue.trim()}>
                  {nameBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Save
                </Button>
                <Button size="sm" variant="outline" onClick={() => setEditingName(false)}>
                  Cancel
                </Button>
                {nameError && <span className="text-sm text-destructive-ink">{nameError}</span>}
              </div>
            ) : (
              <h2 className="font-display text-lg font-semibold text-foreground">{org?.name ?? "…"}</h2>
            )}
          </div>
          {!editingName && org && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setNameValue(org.name);
                setNameError(null);
                setEditingName(true);
              }}
            >
              <Pencil className="h-3.5 w-3.5" />
              Rename
            </Button>
          )}
        </CardHeader>
      </Card>

      <section id="integrations" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-lg font-semibold text-foreground">AI providers</h2>
            <p className="text-sm text-muted-foreground">Connect your own key. It is tested, stored encrypted and never shown again.</p>
          </div>
          <Button
            size="sm"
            onClick={() => {
              setProviderId("");
              setPicking(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            Connect
          </Button>
        </div>
        {listError && <p className="text-sm text-destructive-ink">{listError}</p>}
        <Card>
          <CardContent className="p-0">
            {loading ? (
              <p className="p-4 text-sm text-muted-foreground">Loading…</p>
            ) : connections.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">No AI provider connected yet. Without one, features that use AI fall back to the platform&apos;s key if the platform offers it.</p>
            ) : (
              <Table aria-label="AI providers">
                <TableHeader>
                  <TableRow>
                    <TableHead>Provider</TableHead>
                    <TableHead>Key</TableHead>
                    <TableHead>Model</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {connections.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <div className="font-medium text-foreground">{providerInfo(c.provider)?.label ?? c.provider}</div>
                        {c.account_email && <div className="text-xs text-muted-foreground">{c.account_email}</div>}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{c.key_hint ?? "—"}</TableCell>
                      <TableCell className="font-mono text-xs">{c.model ?? "Default"}</TableCell>
                      <TableCell>
                        <Badge variant={STATUS_VARIANT[c.status] ?? "secondary"}>{STATUS_LABEL[c.status] ?? c.status}</Badge>
                        {c.status === "needs_reconnect" && c.needs_reconnect_reason && <div className="mt-1 max-w-[260px] truncate text-xs text-muted-foreground" title={c.needs_reconnect_reason}>{c.needs_reconnect_reason}</div>}
                      </TableCell>
                      <TableCell>
                        <div className="flex justify-end gap-1.5">
                          <Button size="sm" variant="outline" disabled={busyId === c.id} onClick={() => testConnection(c)}>
                            {busyId === c.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Test"}
                          </Button>
                          <Button size="sm" variant="outline" disabled={busyId === c.id} onClick={() => openEdit(c)}>
                            Edit
                          </Button>
                          <Button size="icon" variant="ghost" aria-label={`Remove ${providerInfo(c.provider)?.label ?? c.provider}`} disabled={busyId === c.id} onClick={() => removeConnection(c)}>
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </section>

      {orgId && <TeamSettings orgId={orgId} orgName={org?.name ?? null} />}

      <Dialog open={picking} onOpenChange={setPicking}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connect an AI provider</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="picker-provider">Provider</Label>
            <Select id="picker-provider" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
              <option value="">Choose a provider…</option>
              {PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </Select>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPicking(false)}>
              Cancel
            </Button>
            <Button onClick={startAdding} disabled={!providerId}>
              Continue
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!adding} onOpenChange={(open) => !open && setAdding(null)}>
        <DialogContent>
          {adding && (
            <>
              <DialogHeader>
                <DialogTitle>Connect {adding.label}</DialogTitle>
                <DialogDescription>The key is tested first and stored encrypted.</DialogDescription>
              </DialogHeader>
              <div className="flex flex-col gap-3">
                {adding.fields.map((f) =>
                  f.key === "model" ? (
                    <div key={f.key} className="flex flex-col gap-1.5">
                      <Label htmlFor={`f_${f.key}`}>Model</Label>
                      <ModelPicker id={`f_${f.key}`} value={credentials.model ?? ""} onChange={(v) => setCredentials({ ...credentials, model: v })} models={modelOptions} loading={modelsLoading} error={modelListError} providerLabel={adding.label} />
                    </div>
                  ) : (
                    <div key={f.key} className="flex flex-col gap-1.5">
                      <Label htmlFor={`f_${f.key}`}>{f.label}</Label>
                      {f.type === "password" ? (
                        <PasswordInput id={`f_${f.key}`} placeholder={f.placeholder} value={credentials[f.key] ?? ""} onChange={(e) => setCredentials({ ...credentials, [f.key]: e.target.value })} onBlur={f.key === "apiKey" ? (e) => loadModelsForNewConnection(adding.id, e.target.value) : undefined} />
                      ) : (
                        <Input id={`f_${f.key}`} type={f.type ?? "text"} placeholder={f.placeholder} value={credentials[f.key] ?? ""} onChange={(e) => setCredentials({ ...credentials, [f.key]: e.target.value })} />
                      )}
                    </div>
                  )
                )}
                {error && <p className="text-sm text-destructive-ink">{error}</p>}
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setAdding(null)} disabled={connecting}>
                  Cancel
                </Button>
                <Button onClick={createConnection} disabled={connecting || !(credentials.apiKey ?? "").trim()}>
                  {connecting && <Loader2 className="h-4 w-4 animate-spin" />}
                  Connect
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>
          {editing && (
            <>
              <DialogHeader>
                <DialogTitle>Edit {providerInfo(editing.provider)?.label ?? editing.provider}</DialogTitle>
                <DialogDescription>Leave the key blank to keep the saved one.</DialogDescription>
              </DialogHeader>
              <div className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="edit-key">New API key</Label>
                  <PasswordInput id="edit-key" placeholder={editing.key_hint ?? ""} value={editKey} onChange={(e) => setEditKey(e.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="edit-model">Model</Label>
                  <ModelPicker id="edit-model" value={editModel} onChange={setEditModel} models={modelOptions} loading={modelsLoading} error={modelListError} providerLabel={providerInfo(editing.provider)?.label ?? editing.provider} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="edit-email">Account email (optional)</Label>
                  <Input id="edit-email" type="email" value={editEmail} onChange={(e) => setEditEmail(e.target.value)} />
                </div>
                {editError && <p className="text-sm text-destructive-ink">{editError}</p>}
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setEditing(null)} disabled={editBusy}>
                  Cancel
                </Button>
                <Button onClick={saveEdit} disabled={editBusy}>
                  {editBusy && <Loader2 className="h-4 w-4 animate-spin" />}
                  Save
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {orgId && <ScopedSettings scope="org" id={orgId} title="Quarry settings" description="Narrow what searches can do for everyone in this organization. Leave a box empty to use your plan's setting. Only owners and admins can save." />}
    </div>
  );
}
