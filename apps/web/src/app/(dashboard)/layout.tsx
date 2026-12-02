"use client";
import { useEffect, useMemo, useState } from "react";
import { NotificationBell } from "@/components/NotificationBell";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  KeyRound,
  LogOut,
  Menu,
  Search,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import { WorkspaceProvider, useWorkspace } from "@/components/WorkspaceProvider";
import { LogoMark } from "@/components/LogoMark";
import { CreateProjectDialog } from "@/components/CreateProjectDialog";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { createClient } from "@/lib/supabase/client";
import { apiFetch, rawApiFetch } from "@/lib/apiClient";
import { cn } from "@/lib/utils";
import { NAV_GROUPS, PLATFORM_NAV_ITEMS } from "@/lib/nav";
import { resetPlatformCache, usePlatform } from "@/lib/usePlatform";
import { blockMessage, useBilling } from "@/lib/useBilling";
import { passwordError } from "@/lib/passwordRules";
import { PasswordChecklist } from "@/components/PasswordChecklist";
import { PageSkeleton } from "@/components/ui/skeleton";
import { ThemeToggle } from "@/components/ThemeToggle";
import { MobileNav } from "@/components/MobileNav";
import { CommandPalette } from "@/components/CommandPalette";
import { APP_NAME, APP_TAGLINE } from "@/lib/appInfo";



const NEW_PROJECT_OPTION = "__new_project__";

function Shell({ children }: { children: React.ReactNode }) {
  const { projects, pid, setPid, project, loadingProjects, projectsError, projectDataError, refreshProjects, refreshProjectData } = useWorkspace();
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  // Navigating (from the bottom bar, search or a link) closes the mobile menu.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);
  const [searching, setSearching] = useState(false);
  const platform = usePlatform();
  const { billing } = useBilling(project?.org_id);
  // A platform administrator who belongs to no organization has no customer workspace: they get the console only.
  const [memberships, setMemberships] = useState<number | null>(null);
  const noProjectsYet = !loadingProjects && !projectsError && projects.length === 0;
  useEffect(() => {
    // Only someone with no organization at all is console-only; a member of an empty organization still needs to create a project.
    if (!(platform.loaded && platform.isAdmin && noProjectsYet)) return;
    let live = true;
    void createClient()
      .from("memberships")
      .select("org_id", { count: "exact", head: true })
      .then(({ count, error }) => live && setMemberships(error ? null : (count ?? 0)));
    return () => {
      live = false;
    };
  }, [platform.loaded, platform.isAdmin, noProjectsYet]);
  const platformOnly = platform.loaded && platform.isAdmin && noProjectsYet && memberships === 0;
  // Which menu to show is only certain once the workspace and the platform lookup have both answered. Until then,
  // use what this browser last saw (so a platform user never sees the customer menu flash by), or show no menu at all.
  const settled = !loadingProjects && (projectsError ? true : platform.loaded && !(platform.isAdmin && projects.length === 0 && memberships === null));
  const [menuHint, setMenuHint] = useState<"console" | "customer" | null>(null);
  useEffect(() => {
    try {
      const saved = localStorage.getItem("app:menu");
      if (saved === "console" || saved === "customer") setMenuHint(saved);
    } catch {
      // storage blocked: no hint
    }
  }, []);
  useEffect(() => {
    if (!settled || projectsError) return;
    const now = platformOnly ? "console" : "customer";
    setMenuHint(now);
    try {
      localStorage.setItem("app:menu", now);
    } catch {
      // storage blocked: the hint just isn't remembered
    }
  }, [settled, platformOnly, projectsError]);
  const consoleOnlyView = platformOnly || (!settled && menuHint === "console");
  const menuKnown = settled || menuHint !== null;
  useEffect(() => {
    if (platformOnly && !pathname.startsWith("/platform")) router.replace("/platform");
  }, [platformOnly, pathname, router]);
  const [isMac, setIsMac] = useState(false);
  useEffect(() => {
    setIsMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));
  }, []);
  const [email, setEmail] = useState<string | null>(null);
  const [hasPassword, setHasPassword] = useState(true); // assume set until we know otherwise, avoids a flash of the prompt
  // The set-password banner, once dismissed, stays away for a week (per browser).
  const [promptDismissed, setPromptDismissed] = useState(() => {
    try {
      const at = Number(localStorage.getItem("app:pw-banner-dismissed") || 0);
      return Date.now() - at < 7 * 864e5;
    } catch {
      return false;
    }
  });
  const [settingPassword, setSettingPassword] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const supabase = useMemo(() => createClient(), []);

  async function onProjectCreated(created: { id: string }) {
    await refreshProjects();
    setPid(created.id);
  }

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => {
      setEmail(data.user?.email ?? null);
      setHasPassword(Boolean(data.user?.user_metadata?.has_password));
      // First sign-in welcome email: the API sends it only once per user, so
      // asking once per browser session is enough. Silent either way.
      if (!data.user) return;
      const key = `welcome-checked:${data.user.id}`;
      try {
        if (sessionStorage.getItem(key)) return;
      } catch {
        // storage blocked: the API call is still a no-op after the first time
      }
      // Remember only after the API answered, so a failed call (API waking
      // up, network blip) is retried on the next page load.
      rawApiFetch("/v1/me/welcome", { method: "POST" })
        .then(() => {
          try {
            sessionStorage.setItem(key, "1");
          } catch {
            // ignore
          }
        })
        .catch(() => {
          /* apiFetch logged it; the welcome check runs again next session */
        });
    });
  }, [supabase]);

  const projectPicker = (id: string) => (
    <Select
      id={id}
      aria-label="Project"
      value={pid ?? ""}
      onChange={(e) => {
        if (e.target.value === NEW_PROJECT_OPTION) setCreatingProject(true);
        else setPid(e.target.value);
      }}
      disabled={loadingProjects}
    >
      {projects.length === 0 && (
        <option value="" disabled>
          No projects yet
        </option>
      )}
      {projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
      <option value={NEW_PROJECT_OPTION}>+ New project…</option>
    </Select>
  );

  async function signOut() {
    await supabase.auth.signOut();
    resetPlatformCache();
    router.push("/login");
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <div className="flex items-center justify-between border-b border-border bg-background px-4 py-3 lg:hidden">
        <button
          aria-label="Open menu"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex h-11 w-11 items-center justify-center rounded-md hover:bg-accent"
        >
          <Menu className="h-5 w-5" />
        </button>
        <span className="flex items-center gap-2 font-display text-base font-bold text-foreground">
          <LogoMark size={22} dotColor="currentColor" />
          {APP_NAME}
        </span>
        <NotificationBell pid={pid} />
      </div>

      {/* Desktop: the brand, the project and notifications sit in a header that stays at the top, so the menu
          below it only has to hold the pages. Phones keep their own top bar above, and the project picker moves into the menu. */}
      <header className="sticky top-0 z-30 hidden h-14 shrink-0 items-center gap-4 border-b border-border bg-card px-4 lg:flex">
        <div className="flex w-56 shrink-0 items-center gap-2 font-display text-lg font-bold text-foreground">
          <LogoMark size={26} dotColor="currentColor" />
          <div className="flex flex-col leading-tight">
            {APP_NAME}
            <span className="font-sans text-[11px] font-normal text-muted-foreground">{consoleOnlyView ? "Platform console" : APP_TAGLINE}</span>
          </div>
        </div>
        {menuKnown && !consoleOnlyView && (
          <div className="flex items-center gap-2">
            <label htmlFor="projSelHeader" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Project
            </label>
            <div className="w-64">{projectPicker("projSelHeader")}</div>
          </div>
        )}
        <div className="ml-auto flex items-center">
          <NotificationBell pid={pid} />
        </div>
      </header>

      <div className="flex flex-1 flex-col lg:flex-row">
      <aside
        className={cn(
          // Mobile: a full-height fixed overlay, slid in/out. Desktop
          // (lg:): sticky to the viewport instead of a plain flex sibling —
          // lg:static had no explicit height, so flexbox's default
          // align-items:stretch made it grow to match whatever height
          // <main> happened to be on that page (tall on Sources/Contacts,
          // short elsewhere), instead of staying a fixed, always-fully-
          // visible size regardless of page content length.
          // Follows the theme: white in light, dark in dark (tokens, not fixed colours).
          // On a laptop the menu is sized to fit without a scrollbar; if a very short window still can't hold it, it scrolls without showing a bar.
          "fixed inset-y-0 left-0 z-40 flex w-64 flex-col gap-1 overflow-y-auto border-r border-border bg-card p-4 text-foreground shadow-xl transition-transform lg:sticky lg:inset-auto lg:top-14 lg:h-[calc(100dvh-3.5rem)] lg:translate-x-0 lg:p-3 lg:shadow-none lg:[scrollbar-width:none] lg:[&::-webkit-scrollbar]:hidden",
          open ? "translate-x-0" : "-translate-x-full"
        )}
      >
        <div className="mb-5 flex items-center gap-2 px-1 font-display text-lg font-bold text-foreground lg:hidden">
          <LogoMark size={28} dotColor="currentColor" />
          <div className="flex flex-col leading-tight">
            {APP_NAME}
            <span className="font-sans text-xs font-normal text-muted-foreground">{consoleOnlyView ? "Platform console" : APP_TAGLINE}</span>
          </div>
        </div>

        {menuKnown && !consoleOnlyView && (
        <div className="mb-4 flex flex-col gap-1.5 rounded-lg bg-subtle p-2.5 ring-1 ring-border lg:hidden">
          <label htmlFor="projSel" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Project
          </label>
          {projectPicker("projSel")}
        </div>
        )}

        {menuKnown && !consoleOnlyView && (
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            setSearching(true);
          }}
          className="mb-3 flex h-9 items-center gap-2 rounded-md bg-subtle px-2.5 text-sm text-muted-foreground ring-1 ring-border lg:mb-2 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Search className="h-4 w-4" aria-hidden="true" />
          <span className="flex-1 text-left">Search</span>
          <kbd className="rounded border border-border bg-card px-1.5 font-mono text-xs">{isMac ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        )}

        <nav className="flex flex-1 flex-col gap-4 lg:gap-3" aria-label="Main navigation">
          {(!menuKnown ? [] : consoleOnlyView ? [{ title: "Platform", items: PLATFORM_NAV_ITEMS }] : platform.isAdmin ? [...NAV_GROUPS, { title: "Platform", items: PLATFORM_NAV_ITEMS }] : NAV_GROUPS).map((group) => (
            <div key={group.title} className="flex flex-col gap-0.5">
              <span className="mb-1 px-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{group.title}</span>
              {group.items.map(({ href, label, sublabel, icon: Icon }) => {
                const active = pathname === href;
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setOpen(false)}
                    className={cn(
                      "relative flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors lg:py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active ? "bg-[var(--brand-soft)] font-semibold text-primary-ink" : "font-medium text-[var(--ink2)] hover:bg-accent hover:text-foreground"
                    )}
                  >
                    <Icon className={cn("h-4 w-4 shrink-0", active ? "text-primary-ink" : "text-muted-foreground")} aria-hidden="true" />
                    {sublabel ? (
                      <span className="flex min-w-0 flex-col leading-tight">
                        {label}
                        <span className="text-xs font-normal text-muted-foreground">({sublabel})</span>
                      </span>
                    ) : (
                      label
                    )}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="mt-4 border-t border-border pt-3 lg:mt-2 lg:pt-2">
        <div className="mb-2 flex items-center justify-between gap-2 px-1 lg:mb-1.5">
          {email ? <p className="truncate text-xs text-muted-foreground" title={email}>{email}</p> : <span />}
          <ThemeToggle />
        </div>
        <button
          onClick={signOut}
          className="flex w-full items-center justify-center gap-2 rounded-md border border-border px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <LogOut className="h-4 w-4" />
          Sign out
        </button>
        </div>
      </aside>

      {open && <div className="fixed inset-0 z-30 bg-black/30 lg:hidden" onClick={() => setOpen(false)} aria-hidden="true" />}

      {menuKnown && !consoleOnlyView && <MobileNav onMore={() => setOpen((v) => !v)} />}
      <CommandPalette open={searching} onOpenChange={setSearching} />

      <main className="min-w-0 flex-1 bg-canvas p-5 pb-24 lg:p-6 2xl:p-8">
        {platformOnly ? (
          pathname.startsWith("/platform") ? children : <WorkspaceLoading />
        ) : loadingProjects || (platform.loaded && platform.isAdmin && noProjectsYet && memberships === null) || (projects.length === 0 && !projectsError && !platform.loaded) ? (
          // Without this branch, children rendered immediately on first
          // mount with pid/projects still empty, so a page would
          // show a confident empty state
          // during the gap before the first /v1/projects response landed
          // (worse, longer, during a Render cold start), indistinguishable
          // from a genuinely empty project.
          <WorkspaceLoading />
        ) : projectsError ? (
          <ProjectsLoadError message={projectsError} onRetry={refreshProjects} />
        ) : projects.length === 0 ? (
          <NoProjects onCreateProject={() => setCreatingProject(true)} />
        ) : (
          <>
            {!hasPassword && !promptDismissed && (
              <SetPasswordBanner onSetPassword={() => setSettingPassword(true)} onDismiss={() => {
                  setPromptDismissed(true);
                  try {
                    localStorage.setItem("app:pw-banner-dismissed", String(Date.now()));
                  } catch {
                    // storage blocked: dismissed for this visit only
                  }
                }} />
            )}
            {billing?.block && pathname !== "/billing" && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--warn-ink)]/40 bg-subtle px-4 py-2.5" role="status">
                <div className="flex items-center gap-2 text-sm text-foreground">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warn-ink)]" />
                  {blockMessage(billing.block)}
                </div>
                <Link href="/billing" className="text-sm font-medium text-primary-ink hover:underline">
                  Go to Billing
                </Link>
              </div>
            )}
            {projectDataError && <ProjectDataErrorBanner message={projectDataError} onRetry={refreshProjectData} />}
            {children}
          </>
        )}
      </main>
      </div>

      <SetPasswordDialog
        open={settingPassword}
        onClose={() => setSettingPassword(false)}
        onSet={() => {
          setHasPassword(true);
          setSettingPassword(false);
        }}
      />

      <CreateProjectDialog
        open={creatingProject}
        onOpenChange={setCreatingProject}
        currentOrgId={project?.org_id ?? null}
        onCreated={onProjectCreated}
      />
    </div>
  );
}

function SetPasswordBanner({ onSetPassword, onDismiss }: { onSetPassword: () => void; onDismiss: () => void }) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-2.5">
      <div className="flex items-center gap-2 text-sm text-foreground">
        <KeyRound className="h-4 w-4 shrink-0 text-primary" />
        Set a password so you can sign in without waiting for an email link next time.
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <button onClick={onSetPassword} className="text-sm font-medium text-primary-ink hover:underline">
          Set password
        </button>
        <button onClick={onDismiss} aria-label="Dismiss" className="text-muted-foreground hover:text-foreground">
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

function PasswordField({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="relative">
        <Input id={id} type={visible ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} className="pr-9" />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
        >
          {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
    </div>
  );
}

function SetPasswordDialog({ open, onClose, onSet }: { open: boolean; onClose: () => void; onSet: () => void }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    const complexityError = passwordError(password);
    if (complexityError) return setError(complexityError);
    if (password !== confirm) return setError("Passwords don't match.");
    setBusy(true);
    setError(null);
    // Set through our API, which also refuses a password that was used recently (Supabase keeps no history).
    try {
      await apiFetch("/v1/me/password", { method: "POST", body: JSON.stringify({ password }), notify: false });
    } catch (e) {
      setBusy(false);
      return setError(e instanceof Error ? e.message : "Couldn't set the password.");
    }
    setBusy(false);
    setPassword("");
    setConfirm("");
    onSet();
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Set a password</DialogTitle>
          <DialogDescription>Lets you sign in with email + password, in addition to the sign-in link.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <PasswordField id="newPw" label="New password" value={password} onChange={setPassword} />
          <PasswordField id="confirmPw" label="Confirm password" value={confirm} onChange={setConfirm} />
          <div className="text-muted-foreground">
            <PasswordChecklist password={password} confirm={confirm} />
          </div>
          {error && <p className="text-sm text-destructive-ink">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy || !password || !confirm}>
            {busy ? "Saving…" : "Set password"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// The "server waking up" caveat only earns its place on screen once the load
// has actually run long enough to need explaining — on a warm server (the
// common case) this resolves in well under a second, and showing a "may take
// up to a minute" warning on every single page load regardless would read as
// alarming and unpolished for something that's normally instant.
const SLOW_LOAD_THRESHOLD_MS = 4000;

function WorkspaceLoading() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), SLOW_LOAD_THRESHOLD_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="flex flex-col gap-4">
      <p className="inline-flex items-center gap-2 text-sm text-muted-foreground" role="status" aria-live="polite">
        <RefreshCw className="h-4 w-4 animate-spin motion-reduce:animate-none" />
        {slow ? "Still loading… the server is waking up after being idle, this can take up to a minute." : "Loading your workspace…"}
      </p>
      <PageSkeleton label="Loading your workspace" />
    </div>
  );
}

function NoProjects({ onCreateProject }: { onCreateProject: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border bg-background p-12 text-center">
      <h1 className="font-display text-2xl font-bold text-foreground">No projects yet</h1>
      <p className="text-sm text-muted-foreground">Ask an admin to add you to an organization, or create your first project to get started.</p>
      <Button onClick={onCreateProject}>
        <Plus className="h-4 w-4" />
        Create a project
      </Button>
    </div>
  );
}

function ProjectsLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-destructive/30 bg-background p-12 text-center">
      <AlertTriangle className="h-8 w-8 text-destructive-ink" />
      <h1 className="font-display text-2xl font-bold text-foreground">Couldn&apos;t load your projects</h1>
      <p className="text-sm text-muted-foreground">{message}</p>
      <button
        onClick={onRetry}
        className="mt-2 inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
      >
        <RefreshCw className="h-4 w-4" />
        Retry
      </button>
    </div>
  );
}

function ProjectDataErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2.5">
      <div className="flex items-center gap-2 text-sm text-destructive-ink">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        {message}
      </div>
      <button onClick={onRetry} className="inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-destructive-ink hover:underline">
        <RefreshCw className="h-3.5 w-3.5" />
        Retry
      </button>
    </div>
  );
}

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <WorkspaceProvider>
      <Shell>{children}</Shell>
    </WorkspaceProvider>
  );
}
