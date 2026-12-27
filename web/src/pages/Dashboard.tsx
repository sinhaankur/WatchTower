import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useEffect, useMemo, useState } from 'react';
import { Plus, Play, Square, RefreshCw, Server, Package } from 'lucide-react';
import axios from 'axios';
import apiClient from '@/lib/api';
import useCountUp from '@/hooks/useCountUp';
import SystemResourceMonitor from '@/components/SystemResourceMonitor';
import SelfHealingCard from '@/components/SelfHealingCard';
import { SystemDiagram } from '@/components/SectionDiagrams';
import { ConnectPrompt } from '@/components/ConnectPrompt';
import { StatusDot as SharedStatusDot } from '@/components/ui/status-dot';

// ── Types ─────────────────────────────────────────────────────────────────────
type LocalProject = {
  id: string;
  name: string;
  use_case: 'netlify_like' | 'vercel_like' | 'docker_platform';
  deployment_model: 'self_hosted' | 'saas';
  source_type?: 'github' | 'local_folder';
  local_folder_path?: string;
  launch_url?: string;
  repo_url: string;
  repo_branch: string;
  created_at: string;
};

type RuntimeStatus = {
  podman: {
    installed: boolean;
    version: string | null;
    running_containers: number;
    sample_containers: Array<{ name: string; image: string; state: string }>;
  };
  watchtower: {
    cli_available: boolean;
    cli_error: string | null;
    systemd_service: string;
    appcenter_service: string;
    background_process: {
      running: boolean;
      pid: number | null;
      pid_file: string;
      log_file: string;
      log_tail: string;
    };
  };
};

type Notice = { kind: 'success' | 'error' | 'info'; message: string };

const STORAGE_KEY = 'wt_projects';

const USE_CASE_META: Record<LocalProject['use_case'], { label: string; color: string; dot: string }> = {
  netlify_like:    { label: 'Static + Functions', color: 'bg-blue-500/15 text-blue-500 dark:text-blue-400 border-blue-500/30', dot: 'bg-blue-500' },
  vercel_like:     { label: 'SSR App',            color: 'bg-indigo-500/15 text-indigo-500 dark:text-indigo-400 border-indigo-500/30', dot: 'bg-indigo-500' },
  docker_platform: { label: 'Docker App',         color: 'bg-cyan-500/15 text-cyan-500 dark:text-cyan-400 border-cyan-500/30', dot: 'bg-cyan-500' },
};

/**
 * Defensive deduplication: remove duplicate projects by name.
 * Keeps the most recently created one if duplicates are found.
 * (Backend now prevents duplicates, but this guards against any edge cases)
 */
function deduplicateProjects<T extends LocalProject>(projects: T[]): T[] {
  const seen = new Map<string, { item: T; createdAt: number }>();
  
  projects.forEach((p) => {
    const createdAt = new Date(p.created_at).getTime();
    const existing = seen.get(p.name);
    
    if (!existing || createdAt > existing.createdAt) {
      seen.set(p.name, { item: p, createdAt });
    }
  });
  
  return Array.from(seen.values()).map((v) => v.item);
}

// ── Small components ──────────────────────────────────────────────────────────
function StatCard({ label, value, sub, accent }: { label: string; value: string | number; sub?: string; accent?: string }) {
  // Numeric values get a count-up so a stat going from 0 → 7 reads as
  // a state change, not just a layout swap. Strings (e.g. version "5.8.2")
  // render as-is. The hook is called unconditionally with a normalised
  // number so the rules-of-hooks rule is satisfied; we only display
  // the animated value when the original `value` was numeric.
  const isNumber = typeof value === 'number';
  const animated = useCountUp(isNumber ? (value as number) : 0);
  const display = isNumber ? animated : value;
  return (
    <div className="group relative overflow-hidden rounded-lg border border-border bg-card p-5 shadow-retro transition-all duration-fast ease-out-soft hover:shadow-retro-hover">
      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-[0.12em] mb-2">{label}</p>
      <p className={`text-3xl font-bold tabular-nums leading-none ${accent ?? 'text-foreground'}`}>{display}</p>
      {sub && <p className="text-xs text-muted-foreground mt-2">{sub}</p>}
      {/* accent bar that grows on hover — subtle motion cue */}
      <span className="absolute bottom-0 left-0 h-0.5 w-0 bg-primary transition-all duration-base ease-out-soft group-hover:w-full" />
    </div>
  );
}

// Bare running/stopped indicator — delegates to the shared StatusDot so the
// dot's size + colors stay consistent with the rest of the app. No label here;
// the surrounding text carries the meaning, so we pass an srLabel for a11y.
function StatusDot({ running }: { running: boolean }) {
  return (
    <SharedStatusDot
      tone={running ? 'healthy' : 'idle'}
      pulse={running}
      srLabel={running ? 'Running' : 'Stopped'}
    />
  );
}

function NoticeBanner({ notice }: { notice: Notice }) {
  const styles = {
    success: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400',
    error:   'border-destructive/30 bg-destructive/10 text-destructive',
    info:    'border-border bg-muted text-foreground',
  };
  return (
    <div className={`border rounded-lg px-4 py-3 text-sm ${styles[notice.kind]}`}>
      {notice.message}
    </div>
  );
}

// ── Main Dashboard ────────────────────────────────────────────────────────────
const Dashboard = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const [projects, setProjects]           = useState<LocalProject[]>([]);
  const [loading, setLoading]             = useState(true);
  const [serverStatus, setServerStatus]   = useState<'checking' | 'online' | 'offline'>('checking');
  const [dataSource, setDataSource]       = useState<'server' | 'local'>('local');
  const [runtimeStatus, setRuntime]       = useState<RuntimeStatus | null>(null);
  const [runtimeLoading, setRtLoading]    = useState(false);
  const [runtimeAction, setRtAction]      = useState<'start' | 'stop' | 'update' | null>(null);
  const [notice, setNotice]               = useState<Notice | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const showNotice = (kind: Notice['kind'], message: string) => {
    setNotice({ kind, message });
    window.setTimeout(() => setNotice((c) => (c?.message === message ? null : c)), 4200);
  };

  const parseApiError = (error: unknown, fallback: string): string => {
    if (!axios.isAxiosError(error)) return fallback;
    const detail = (error.response?.data as any)?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail;
    if (detail && typeof detail === 'object') {
      const m = detail.message || detail.stderr || detail.stdout;
      if (typeof m === 'string' && m.trim()) return m;
    }
    return fallback;
  };

  const loadRuntime = async () => {
    setRtLoading(true);
    try {
      const r = await apiClient.get('/runtime/status');
      setRuntime(r.data as RuntimeStatus);
    } catch (err) {
      showNotice('error', parseApiError(err, 'Runtime status check failed.'));
    } finally {
      setRtLoading(false);
    }
  };

  const startBackground = async () => {
    setRtAction('start');
    try {
      const r = await apiClient.post('/runtime/watchtower/start-background');
      showNotice('success', (r.data as any)?.message || 'WatchTower background process started.');
      await loadRuntime();
    } catch (err) { showNotice('error', parseApiError(err, 'Unable to start.')); }
    finally { setRtAction(null); }
  };

  const stopBackground = async () => {
    setRtAction('stop');
    try {
      const r = await apiClient.post('/runtime/watchtower/stop-background');
      showNotice('info', (r.data as any)?.message || 'WatchTower stopped.');
      await loadRuntime();
    } catch (err) { showNotice('error', parseApiError(err, 'Unable to stop.')); }
    finally { setRtAction(null); }
  };

  const runUpdateNow = async () => {
    setRtAction('update');
    try {
      const r = await apiClient.post('/runtime/watchtower/update-now');
      const out = ((r.data as any)?.stdout as string) || '';
      showNotice('success', out ? `Update complete. ${out.split('\n')[0]}` : 'Update check completed.');
      await loadRuntime();
    } catch (err) { showNotice('error', parseApiError(err, 'Update failed.')); }
    finally { setRtAction(null); }
  };

  const loadLocalProjects = () => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as LocalProject[]) : [];
      setProjects(Array.isArray(parsed) ? parsed : []);
      setDataSource('local');
    } catch { setProjects([]); }
  };

  const loadProjects = async () => {
    setLoading(true);
    setServerStatus('checking');
    let apiReachable = false;
    try {
      const health = await apiClient.get('/health');
      apiReachable = health.status < 300;
      setServerStatus(apiReachable ? 'online' : 'offline');
    } catch {
      setServerStatus('offline');
    }

    try {
      const proj = await apiClient.get('/projects');
      const rows = Array.isArray(proj.data) ? (proj.data as any[]) : [];
      const mapped = rows.map((p) => ({
        id:               String(p.id),
        name:             p.name ?? 'Unnamed Project',
        use_case:         (p.use_case ?? 'docker_platform') as LocalProject['use_case'],
        deployment_model: (p.deployment_model ?? 'self_hosted') as LocalProject['deployment_model'],
        source_type:      (p.source_type ?? 'github') as LocalProject['source_type'],
        local_folder_path: p.local_folder_path,
        launch_url:       p.launch_url,
        repo_url:         p.repo_url ?? '',
        repo_branch:      p.repo_branch ?? 'main',
        created_at:       p.created_at ?? new Date().toISOString(),
      }));
      setProjects(deduplicateProjects(mapped));
      setDataSource('server');
    } catch (err) {
      if (apiReachable) {
        // API is reachable, but the data fetch failed (auth/validation/etc).
        // Keep the online indicator and fall back to local cache.
        showNotice('error', parseApiError(err, 'Unable to load projects from API. Showing local cache.'));
      }
      loadLocalProjects();
    } finally {
      setLoading(false);
    }
  };

  const deleteProject = async (id: string) => {
    if (dataSource === 'server') {
      try {
        await apiClient.delete(`/projects/${id}`);
      } catch (err) {
        // Surface the failure instead of silently falling through to a
        // local-cache-only delete. Pre-1.13.1 the catch swallowed errors
        // entirely — users saw the row vanish from the dashboard but
        // the project still existed on the server, leading to confused
        // re-creation attempts that 409'd.
        showNotice('error', parseApiError(err, 'Failed to delete project on server. The row will reappear after refresh.'));
        setConfirmDelete(null);
        return;
      }
    }
    const next = projects.filter((p) => p.id !== id);
    setProjects(next);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    setConfirmDelete(null);
  };

  const resolveLaunchUrl = (p: LocalProject) => {
    if (p.launch_url && /^https?:\/\//i.test(p.launch_url)) return p.launch_url;
    if (p.repo_url   && /^https?:\/\//i.test(p.repo_url))   return p.repo_url;
    if (p.source_type === 'local_folder') return 'http://127.0.0.1:3000';
    return '';
  };

  useEffect(() => {
    void loadProjects();
    void loadRuntime();
    // Poll every 15 seconds to refresh deployment statuses
    const interval = setInterval(() => void loadProjects(), 15_000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const navState = (location.state ?? null) as null | {
      just_created?: string;
      source_type?: 'github' | 'local_folder';
      initial_deploy_queued?: boolean;
    };
    if (!navState?.just_created) return;

    if (navState.source_type === 'github') {
      if (navState.initial_deploy_queued) {
        showNotice('success', `Project ${navState.just_created} created. Initial deployment queued and repository clone has started.`);
      } else {
        showNotice('info', `Project ${navState.just_created} created. Click Deploy to start cloning and building from GitHub.`);
      }
    } else {
      showNotice('success', `Project ${navState.just_created} created successfully.`);
    }

    navigate(location.pathname, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state]);

  // First-run auto-route: a brand-new user with no sites lands on the
  // one-screen "get your first site live" flow instead of an empty dashboard.
  // Guards: only once server data confirms zero projects, and only if they
  // haven't chosen "Skip to dashboard" this session (so the escape hatch and
  // the "New site" button don't bounce them back here).
  useEffect(() => {
    if (loading || dataSource !== 'server') return;
    if (projects.length > 0) return;
    let skipped = false;
    try { skipped = sessionStorage.getItem('watchtower:skipFirstRun') === '1'; } catch { /* ignore */ }
    if (skipped) return;
    try { sessionStorage.setItem('watchtower:skipFirstRun', '1'); } catch { /* ignore */ }
    navigate('/start', { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, dataSource, projects.length]);

  const stats = useMemo(() => ({
    total:  projects.length,
    static: projects.filter((p) => p.use_case === 'netlify_like').length,
    ssr:    projects.filter((p) => p.use_case === 'vercel_like').length,
    docker: projects.filter((p) => p.use_case === 'docker_platform').length,
  }), [projects]);

  // Does the user have at least one GitHub-backed site? If so, connecting GitHub
  // is the real blocker for their deploys — the ConnectPrompt banner uses this.
  const hasGithubSites = useMemo(
    () => projects.some((p) => (p.source_type ?? 'github') === 'github' && !!p.repo_url),
    [projects],
  );

  // Fully optional-chain: a malformed /runtime/status body (podman or
  // watchtower missing) must not crash the dashboard's render/poll.
  const containers = runtimeStatus?.podman?.running_containers ?? 0;
  const bgRunning  = runtimeStatus?.watchtower?.background_process?.running ?? false;

  return (
    <div className="flex-1 overflow-auto bg-transparent">
      {/* Page header */}
      <header
        className="px-5 sm:px-8 lg:px-10 py-5 flex items-center justify-between gap-3 border-b sticky top-0 z-10 backdrop-blur-sm"
        style={{ borderColor: 'hsl(var(--border-soft))', background: 'hsl(var(--surface-soft) / 0.9)' }}
      >
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-foreground tracking-tight">Dashboard</h1>
          <p className="text-xs text-muted-foreground mt-0.5 hidden sm:block">Your sites and the machines running them</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`hidden sm:inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full border font-medium ${
              serverStatus === 'online'
                ? 'bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 border-emerald-500/30'
                : serverStatus === 'offline'
                  ? 'bg-destructive/10 text-destructive border-destructive/30'
                  : 'bg-muted text-muted-foreground border-border'
            }`}
          >
            <StatusDot running={serverStatus === 'online'} />
            {serverStatus === 'online' ? 'API online' : serverStatus === 'offline' ? 'Offline' : 'Connecting…'}
          </span>
          <button
            onClick={() => void loadProjects()}
            disabled={loading}
            className="px-3 py-1.5 rounded-md border border-border bg-card text-xs text-foreground hover:bg-muted transition-colors disabled:opacity-50"
          >
            {loading ? '…' : 'Refresh'}
          </button>
          {/* Demoted to a quiet outline button — the ONE amber primary action on
              this screen is the "Put a site live" hero below (framework: one
              primary action per screen, signal over surface area). */}
          <Link
            to="/start"
            className="inline-flex items-center gap-1.5 px-3 sm:px-4 h-9 rounded-md border border-border bg-card hover:bg-muted hover:border-accent/50 transition-colors text-foreground text-sm font-medium"
          >
            <Plus size={15} strokeWidth={2.5} /> New site
          </Link>
        </div>
      </header>

      <main className="px-5 sm:px-8 lg:px-10 py-8 space-y-8 max-w-6xl mx-auto w-full fade-in-up">
        {notice && <NoticeBanner notice={notice} />}

        {/* Connect-first: when GitHub isn't connected but the user has
            GitHub-backed sites, lead with the one setup step that unblocks
            their deploys — instead of letting the page fill with failures. */}
        <ConnectPrompt hasGithubSites={hasGithubSites} />

        {/* DATA-FIRST: returning users see their stats immediately, not a
            marketing hero. The onboarding hero + explainer moved to the
            bottom and only show for new/empty installs. */}

        {/* Stats row — plain language, "your sites" first. Infrastructure
            detail (Podman version etc.) lives in the Container Runtime card
            below, not in the headline numbers a beginner scans first. */}
        <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
          <StatCard label="Your sites"   value={stats.total} sub={stats.total === 1 ? 'site' : 'sites'} accent="text-primary" />
          <StatCard label="Running now"  value={containers} sub={containers === 1 ? 'container live' : 'containers live'} />
          <StatCard label="Static sites" value={stats.static} sub="HTML / JS / CSS" />
          <StatCard label="Apps"         value={stats.docker} sub="run in containers" />
        </div>

        {/* Self-healing activity — WatchTower's headline differentiator made
            visible. Renders nothing until there's healing history. */}
        <SelfHealingCard />

        {/* Empty state — one outcome, one action. New users are auto-routed to
            /start; this is the fallback for anyone who skipped. Lead with the
            result, describe (don't dispatch) the three things that happen, and
            give a single obvious CTA rather than a three-page scavenger hunt. */}
        {projects.length === 0 && !loading && (
          <>
          <section className="relative overflow-hidden rounded-lg border border-border bg-card p-6 shadow-retro">
            <div className="max-w-xl">
              <p className="inline-flex items-center gap-1.5 text-xs uppercase tracking-[0.18em] text-muted-foreground font-semibold">
                <span className="h-1.5 w-1.5 rounded-full bg-primary" /> Get started
              </p>
              <h2 className="text-2xl font-bold text-foreground mt-1.5 tracking-tight">Put a site live on this Mac</h2>
              <p className="text-sm text-muted-foreground mt-2">
                Paste a GitHub repo and WatchTower does the rest — no servers to rent, no config files to write.
              </p>
            </div>
            <div className="mt-5 grid grid-cols-1 sm:grid-cols-3 gap-2">
              {[
                { n: '1', label: 'Paste your repo', desc: 'A GitHub URL, or pick from your account.' },
                { n: '2', label: 'We build & run it', desc: 'On this Mac, in a container — set up automatically.' },
                { n: '3', label: 'It stays up', desc: 'If a deploy breaks, WatchTower fixes it by itself.' },
              ].map(({ n, label, desc }) => (
                <div key={n} className="flex items-start gap-3 p-3 rounded-md border border-border-soft bg-surface-soft">
                  <span className="w-5 h-5 rounded-full bg-primary text-primary-foreground text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">{n}</span>
                  <div>
                    <p className="text-xs font-semibold text-foreground">{label}</p>
                    <p className="text-xs text-muted-foreground mt-0.5">{desc}</p>
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-5">
              <Link
                to="/start"
                className="inline-flex items-center gap-2 rounded-md bg-primary hover:bg-primary/90 px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-retro transition-colors"
              >
                Get your first site live →
              </Link>
            </div>
          </section>
          <SystemOverviewBanner />
          </>
        )}

        {/* Runtime health + quick actions */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Container status */}
          <div className="rounded-lg border border-border bg-card p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-foreground">Container Runtime</h2>
              <button
                onClick={() => void loadRuntime()}
                disabled={runtimeLoading}
                className="text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
              >
                {runtimeLoading ? 'Refreshing…' : '↻ Refresh'}
              </button>
            </div>
            {[
              {
                label: 'Podman',
                running: runtimeStatus?.podman?.installed ?? false,
                detail: runtimeStatus?.podman?.version ?? 'Not detected',
                right: `${containers} running`,
              },
              {
                label: 'WatchTower Updater',
                running: bgRunning,
                detail: bgRunning ? `Running · PID ${runtimeStatus?.watchtower?.background_process.pid}` : 'Stopped',
                right: '',
              },
              {
                label: 'Systemd Service',
                running: runtimeStatus?.watchtower?.systemd_service === 'active',
                detail: runtimeStatus?.watchtower?.systemd_service ?? 'unknown',
                right: '',
              },
            ].map((row) => (
              <div key={row.label} className="flex items-center gap-3 p-3 rounded-lg bg-muted/40">
                <StatusDot running={row.running} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-foreground font-medium">{row.label}</p>
                  <p className="text-xs text-muted-foreground truncate">{row.detail}</p>
                </div>
                {row.right && <span className="text-xs text-muted-foreground shrink-0">{row.right}</span>}
              </div>
            ))}
          </div>

          {/* Quick actions */}
          <div className="rounded-lg border border-border bg-card p-6 space-y-4">
            <h2 className="text-sm font-semibold text-foreground">Quick Actions</h2>
            <button
              onClick={() => void (bgRunning ? stopBackground() : startBackground())}
              disabled={runtimeAction !== null}
              className={`w-full flex items-center gap-3 p-3 rounded-lg border transition-colors disabled:opacity-50 text-left ${
                bgRunning
                  ? 'border-destructive/40 bg-destructive/10 hover:bg-destructive/15 text-destructive'
                  : 'border-emerald-500/30 bg-emerald-500/15 hover:bg-emerald-500/20 text-emerald-500 dark:text-emerald-400'
              }`}
            >
              <span className="w-8 h-8 rounded-md bg-background/60 flex items-center justify-center shrink-0">
                {bgRunning ? <Square size={16} strokeWidth={2.5} /> : <Play size={16} strokeWidth={2.5} />}
              </span>
              <div>
                <p className="text-sm font-medium">
                  {runtimeAction === 'start' ? 'Starting…' : runtimeAction === 'stop' ? 'Stopping…' : bgRunning ? 'Stop background updater' : 'Start background updater'}
                </p>
                <p className="text-xs opacity-70 mt-0.5">Manage auto-update daemon</p>
              </div>
            </button>

            <button
              onClick={() => void runUpdateNow()}
              disabled={runtimeAction !== null}
              className="w-full flex items-center gap-3 p-3 rounded-lg border border-border bg-muted hover:bg-secondary text-foreground transition-colors disabled:opacity-50 text-left"
            >
              <span className="w-8 h-8 rounded-md bg-background/60 flex items-center justify-center shrink-0 text-muted-foreground">
                <RefreshCw size={16} strokeWidth={2} className={runtimeAction === 'update' ? 'animate-spin' : ''} />
              </span>
              <div>
                <p className="text-sm font-medium">{runtimeAction === 'update' ? 'Checking…' : 'Run update check now'}</p>
                <p className="text-xs opacity-70 mt-0.5">Force a container image refresh</p>
              </div>
            </button>

            <Link
              to="/servers"
              className="flex items-center gap-3 p-3 rounded-lg border border-border hover:bg-muted text-foreground transition-colors"
            >
              <span className="w-8 h-8 rounded-md bg-background/60 flex items-center justify-center shrink-0 text-muted-foreground">
                <Server size={16} strokeWidth={2} />
              </span>
              <div>
                <p className="text-sm font-medium">Manage servers</p>
                <p className="text-xs text-muted-foreground mt-0.5">Add or monitor infrastructure nodes</p>
              </div>
            </Link>
          </div>
        </div>

        {/* Monitored containers (if any) */}
        {Array.isArray(runtimeStatus?.podman?.sample_containers) && runtimeStatus?.podman?.sample_containers.length > 0 && (
          <div className="rounded-lg border border-border bg-card p-5">
            <h2 className="text-sm font-semibold text-foreground mb-3">Monitored Containers</h2>
            <div className="space-y-2">
              {runtimeStatus?.podman?.sample_containers.map((c) => (
                <div key={c.name} className="flex items-center gap-3 p-3 rounded-lg bg-muted/40 hover:bg-muted/60 transition-colors">
                  <StatusDot running={c.state === 'running'} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm text-foreground font-mono truncate">{c.name}</p>
                    <p className="text-xs text-muted-foreground truncate">{c.image}</p>
                  </div>
                  <span className={`text-xs px-2 py-0.5 rounded-full border font-medium ${
                    c.state === 'running' ? 'badge-running' : c.state === 'exited' ? 'badge-stopped' : 'badge-unknown'
                  }`}>
                    {c.state}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Projects list */}
        <div className="rounded-lg border border-border bg-card p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Projects</h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                {loading ? 'Loading…' : projects.length === 0
                  ? 'No projects yet'
                  : `${projects.length} project${projects.length !== 1 ? 's' : ''} · ${dataSource === 'server' ? 'live data' : 'local cache'}`}
              </p>
            </div>
            <Link
              to="/setup"
              className="inline-flex items-center gap-1.5 px-3 h-9 rounded-md border border-border bg-card hover:bg-muted hover:border-accent/50 transition-colors text-foreground text-sm font-medium"
            >
              <Plus size={15} strokeWidth={2.5} /> New project
            </Link>
          </div>

          {!loading && projects.length === 0 && (
            <div className="text-center py-14 border border-dashed border-border rounded-xl">
              <div className="w-12 h-12 rounded-xl bg-muted border border-border flex items-center justify-center mx-auto mb-3">
                <Package className="h-5 w-5 text-muted-foreground" aria-hidden />
              </div>
              <p className="text-sm font-medium text-foreground">No projects yet</p>
              <p className="text-xs text-muted-foreground mt-1 mb-4">Deploy your first application to get started.</p>
              <Link
                to="/setup"
                className="inline-flex items-center gap-2 px-4 py-2 rounded-md bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-semibold transition-colors shadow-retro"
              >
                Start Setup Wizard →
              </Link>
            </div>
          )}

          {projects.length > 0 && (
            <div className="space-y-2">
              {projects.map((project) => {
                const meta = USE_CASE_META[project.use_case];
                const launchUrl = resolveLaunchUrl(project);
                return (
                  <div
                    key={project.id}
                    className="flex items-center justify-between gap-4 p-4 rounded-lg border border-border-soft bg-surface-soft hover:border-border hover:bg-muted transition-all"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-2.5 h-2.5 rounded-full shrink-0 ${meta.dot}`} />
                      <Link to={`/projects/${project.id}`} className="min-w-0 hover:underline">
                        <p className="text-sm font-semibold text-foreground truncate">{project.name}</p>
                        <div className="flex items-center gap-2 mt-1 flex-wrap">
                          <span className={`text-xs px-2 py-0.5 rounded-full border ${meta.color}`}>{meta.label}</span>
                          <span className="text-xs text-muted-foreground">{project.deployment_model === 'self_hosted' ? 'Self-hosted' : 'SaaS'}</span>
                          <span className="font-mono text-xs text-muted-foreground">{project.repo_branch}</span>
                        </div>
                      </Link>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {/* Open in VS Code deep link */}
                      {(() => {
                        const vsUrl = project.source_type === 'local_folder' && project.local_folder_path
                          ? `vscode://file${project.local_folder_path}`
                          : project.repo_url && /^https?:\/\//i.test(project.repo_url)
                            ? `vscode://vscode.git/clone?url=${encodeURIComponent(project.repo_url)}`
                            : null;
                        return vsUrl ? (
                          <a
                            href={vsUrl}
                            title="Open in VS Code"
                            className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border border-[#007ACC]/40 bg-[#007ACC]/5 text-[#007ACC] hover:bg-[#007ACC]/15 transition-colors font-medium"
                          >
                            <svg width="11" height="11" viewBox="0 0 100 100" fill="currentColor">
                              <path d="M74.9 13.3L51.7 38.6 31.4 22.6 13.3 33.2v33.6l18.1 10.6 20.3-16 23.2 25.3L87 75.5V24.5L74.9 13.3zM31.4 60.8l-9-5.4V44.6l9-5.4 13 10.8-13 10.8z"/>
                            </svg>
                            VS Code
                          </a>
                        ) : null;
                      })()}
                      {launchUrl && (
                        <a href={launchUrl} target="_blank" rel="noreferrer"
                          className="text-xs text-primary hover:text-primary/80 font-medium transition-colors">
                          Open ↗
                        </a>
                      )}
                      {project.repo_url && (
                        <a href={project.repo_url} target="_blank" rel="noreferrer"
                          className="text-xs text-muted-foreground hover:text-foreground font-medium transition-colors">
                          Repo ↗
                        </a>
                      )}
                      {confirmDelete === project.id ? (
                        <div className="flex items-center gap-1">
                          <span className="text-xs text-muted-foreground">Delete?</span>
                          <button onClick={() => void deleteProject(project.id)}
                            className="px-2 py-1 text-xs rounded border border-destructive/40 text-destructive hover:bg-destructive/10 transition-colors">Yes</button>
                          <button onClick={() => setConfirmDelete(null)}
                            className="px-2 py-1 text-xs rounded border border-border text-muted-foreground hover:bg-muted transition-colors">No</button>
                        </div>
                      ) : (
                        <button onClick={() => setConfirmDelete(project.id)}
                          className="px-2 py-1 text-xs rounded border border-border text-muted-foreground hover:border-destructive/40 hover:text-destructive transition-colors">
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* System memory */}
        <SystemResourceMonitor />

        {/* Getting started */}
        <div className="rounded-lg border border-border bg-card p-5">
          <h2 className="text-sm font-semibold text-foreground mb-4">Getting Started</h2>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              { n: 1, title: 'Start the server',  desc: 'Run ./scripts/dev-up.sh to launch the UI + API backend.' },
              { n: 2, title: 'Add a server',       desc: 'Go to Servers and connect a VPS via SSH to host resources.' },
              { n: 3, title: 'Deploy a project',   desc: 'Click "+ New Project", choose your app type and repo.' },
              { n: 4, title: 'Monitor & scale',    desc: 'Track containers, set up teams, and manage deployments.' },
            ].map(({ n, title, desc }) => (
              <div key={n} className="flex gap-3 p-4 rounded-lg bg-muted/30 border border-border">
                <span className="w-6 h-6 rounded-full bg-primary/10 text-primary border border-primary/20 text-xs flex items-center justify-center shrink-0 font-bold mt-0.5">
                  {n}
                </span>
                <div>
                  <p className="text-sm font-medium text-foreground">{title}</p>
                  <p className="text-xs text-muted-foreground mt-1">{desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
};

// ── SystemOverviewBanner ─────────────────────────────────────────────────────
// Shows the SystemDiagram on first dashboard visit. Operator can
// dismiss; the dismissal is remembered in localStorage (versioned, so
// a future redesign surfaces itself again without us having to chase
// down stale keys). A small "Show" link in the chrome would let users
// re-open it later — for v1 the diagram is also accessible via the
// docs site, so we keep the in-app surface minimal.
const SYSTEM_OVERVIEW_KEY = 'watchtower:dashboard-system-overview-dismissed-v1';

function SystemOverviewBanner() {
  // Default to NOT dismissed on first ever visit; respect operator's
  // prior dismissal across sessions. SSR-safe (won't crash if window
  // is undefined — defensive even though this app is SPA-only).
  const initialDismissed = (() => {
    try {
      return typeof window !== 'undefined' &&
        window.localStorage.getItem(SYSTEM_OVERVIEW_KEY) === '1';
    } catch {
      return false;
    }
  })();
  const [dismissed, setDismissed] = useState<boolean>(initialDismissed);

  if (dismissed) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(SYSTEM_OVERVIEW_KEY, '1');
    } catch {
      /* localStorage disabled — accept "shows next session" */
    }
    setDismissed(true);
  };

  return (
    <section className="wt-panel p-4 sm:p-5 relative">
      <button
        onClick={dismiss}
        aria-label="Dismiss overview"
        className="absolute top-2 right-2 w-7 h-7 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center justify-center text-base leading-none"
      >
        ×
      </button>
      <div className="mb-2">
        <p className="text-xs uppercase tracking-[0.18em] text-primary font-semibold">
          How WatchTower fits together
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          One PC, lightweight, GitHub-authenticated. Below is the whole picture in one view.
        </p>
      </div>
      <SystemDiagram />
    </section>
  );
}

export default Dashboard;
