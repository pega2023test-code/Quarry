"use client";
import { useEffect, useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { useWorkspace } from "@/components/WorkspaceProvider";
import { apiFetch, ApiError } from "@/lib/apiClient";
import { CreateProjectDialog } from "@/components/CreateProjectDialog";
import { PageTitle } from "@/components/PageTitle";
import { PageSkeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { ScopedSettings } from "@/components/quarry/SettingsForm";
import type { ProjectRow } from "@/lib/types";

/**
 * Settings for the selected project. Keep this page for settings every project has (its name, brand, website);
 * put settings that belong to your own features on their own pages or add fields here as you need them.
 */
export default function ProjectSettingsPage() {
  const { project, projects, loadingProjects, updateProject, refreshProjects, setPid } = useWorkspace();
  const [name, setName] = useState("");
  const [brand, setBrand] = useState("");
  const [website, setWebsite] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Start from the selected project, and again whenever another one is selected.
  useEffect(() => {
    setName(project?.name ?? "");
    setBrand(project?.brand ?? "");
    setWebsite(project?.website ?? "");
    setError(null);
  }, [project?.id, project?.name, project?.brand, project?.website]);

  if (loadingProjects) return <PageSkeleton label="Loading project" />;

  const dirty = !!project && (name !== project.name || brand !== (project.brand ?? "") || website !== (project.website ?? ""));

  async function save() {
    if (!project || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await apiFetch<ProjectRow>(`/v1/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ name: name.trim(), brand: brand.trim(), website: website.trim() }), notify: "Project saved" });
      updateProject(updated);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 404 ? "You need admin access to change this project." : "Couldn't save.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <div className="page-head flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <PageTitle>Project settings</PageTitle>
          <p className="text-sm text-muted-foreground">A project is a workspace for one brand or team inside your organization.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
          <Plus className="h-3.5 w-3.5" />
          New project
        </Button>
      </div>

      {!project ? (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground">You don&apos;t have a project yet. Create one to get started.</CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <h2 className="font-display text-lg font-semibold text-foreground">Details</h2>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="project-name">Name</Label>
              <Input id="project-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="project-brand">Brand name</Label>
              <Input id="project-brand" value={brand} onChange={(e) => setBrand(e.target.value)} maxLength={120} placeholder="Shown to your customers, if different from the name" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="project-website">Website</Label>
              <Input id="project-website" value={website} onChange={(e) => setWebsite(e.target.value)} maxLength={300} placeholder="https://" />
            </div>
            {error && (
              <p className="text-sm text-destructive-ink" role="alert">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <Button onClick={save} disabled={saving || !dirty || !name.trim()}>
                {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                Save
              </Button>
              {dirty && (
                <Button
                  variant="outline"
                  onClick={() => {
                    setName(project.name);
                    setBrand(project.brand ?? "");
                    setWebsite(project.website ?? "");
                  }}
                >
                  Discard
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {project && <ScopedSettings scope="project" id={project.id} title="Quarry settings for this project" description="Narrow what a search can do in this project. Leave a box empty to use the organization's setting." />}

      <CreateProjectDialog
        open={creating}
        onOpenChange={setCreating}
        currentOrgId={project?.org_id ?? projects[0]?.org_id ?? null}
        onCreated={async (created) => {
          await refreshProjects();
          setPid(created.id);
        }}
      />
    </div>
  );
}
