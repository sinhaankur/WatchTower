import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link /*, useNavigate*/ } from 'react-router-dom';
import { AlertTriangle, ArrowRight, Container, Eraser, Github, Globe, MoreHorizontal, RefreshCw, Trash2, Zap, type LucideIcon } from 'lucide-react';
import axios from 'axios';
import apiClient from '@/lib/api';
import { trackEvent } from '@/lib/analytics';
import EmptyState from '@/components/EmptyState';

/**
 * Overflow "⋯" menu for a project row. Keeps the primary actions (Deploy /
 * Open / Details) visible and unclutters the row by tucking rarely-used
 * actions (Clear cache, Delete) behind a single button. Click-outside closes.
 */
function RowMenu({
  onClearCache,
  onDelete,
  clearing,
}: {
  onClearCache: () => void;
  onDelete: () => void;
  clearing: boolean;
}) {
  const [open, setOpen] = useState(false);
  // Portal the dropdown to <body> and position it against the trigger's
  // bounding rect. The project card wrapper is `overflow-hidden` (to clip its
  // rounded corners), which was clipping an in-card `absolute` dropdown — the
  // last menu item ("Delete project") got cut off on rows near the card's
  // bottom edge. Same fix as TopBarStatus/MenubarWidget.
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; right: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const place = () => {
      const r = btnRef.current!.getBoundingClientRect();
      // Anchor the menu's right edge to the button's right edge, below it.
      setCoords({ top: r.bottom + 6, right: window.innerWidth - r.right });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handle = (e: MouseEvent) => {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', handle);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', handle);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen((v) => !v)}
        className="px-2 py-1.5 rounded-lg border border-border text-sm text-muted-foreground hover:bg-muted transition-colors leading-none"
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <MoreHorizontal size={16} aria-hidden />
      </button>
      {open && coords && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{ position: 'fixed', top: coords.top, right: coords.right }}
          className="z-[60] w-48 rounded-lg border border-border bg-card shadow-md py-1 text-sm anim-fade-in"
        >
          <button
            role="menuitem"
            onClick={() => { setOpen(false); onClearCache(); }}
            disabled={clearing}
            className="w-full flex items-center gap-2 text-left px-3 py-2 text-foreground hover:bg-muted transition-colors disabled:opacity-50"
          >
            <Eraser size={15} className="shrink-0 text-muted-foreground" aria-hidden />
            Clear build cache
          </button>
          <button
            role="menuitem"
            onClick={() => { setOpen(false); onDelete(); }}
            className="w-full flex items-center gap-2 text-left px-3 py-2 text-destructive hover:bg-destructive/10 transition-colors"
          >
            <Trash2 size={15} className="shrink-0" aria-hidden />
            Delete project
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}

type Project = {
  id: string;
  name: string;
  use_case: 'netlify_like' | 'vercel_like' | 'docker_platform';
  deployment_model: 'self_hosted' | 'saas';
  source_type?: 'github' | 'local_folder';
  repo_url: string;
  repo_branch: string;
  launch_url?: string;
  created_at: string;
};

type Deployment = {
  id: string;
  status: string;
  branch: string;
  commit_sha: string;
  created_at: string;
  completed_at: string | null;
};

type ProjectWithDeployment = Project & { lastDeployment: Deployment | null; deploying: boolean };

const USE_CASE_META: Record<Project['use_case'], { Icon: LucideIcon; label: string; color: string }> = {
  netlify_like:    { Icon: Globe,     label: 'Static Site',   color: 'bg-blue-500/15 text-blue-500 dark:text-blue-400 border-blue-500/30' },
  vercel_like:     { Icon: Zap,       label: 'SSR / Node.js', color: 'bg-indigo-50 text-indigo-500 dark:text-indigo-400 border-indigo-500/30' },
  docker_platform: { Icon: Container, label: 'Docker App',    color: 'bg-cyan-50 text-cyan-500 dark:text-cyan-400 border-cyan-500/30' },
};

// Calm, Tailscale-style status: a small colored DOT carries the meaning, the
// label stays quiet (muted/foreground) — no loud boxed badge. One dot color
// per state; text is never shouted.
const STATUS_DOT: Record<string, string> = {
  live:        'bg-emerald-500',
  building:    'bg-blue-500 anim-pulse-soft',
  deploying:   'bg-indigo-500 anim-pulse-soft',
  pending:     'bg-amber-500',
  failed:      'bg-red-500',
  rolled_back: 'bg-muted-foreground/40',
};

// Translate a server failure `kind` into the one action most likely to fix it,
// so a failed row answers "now what?" with a button, not just a log link.
// Kinds come from watchtower/failure_analyzer.py (FailureKind). Anything we
// don't have a specific fix for falls through to Retry + View log.
const FIX_HINT: Record<string, { hint: string; action?: 'reconnect-github' }> = {
  git_auth_failed: {
    hint: 'GitHub access failed — reconnect GitHub, then redeploy.',
    action: 'reconnect-github',
  },
  artifact_missing: {
    hint: 'The publish directory didn’t match the build output. Check your output folder (often “dist” or “build”).',
  },
  missing_env_var: {
    hint: 'A required environment variable is missing. Add it in the project’s settings, then redeploy.',
  },
  tool_missing: {
    hint: 'A build tool wasn’t found on this machine. Install it, then redeploy.',
  },
  disk_full: {
    hint: 'The machine ran out of disk space. Free some space, then redeploy.',
  },
};

/**
 * Defensive deduplication: remove duplicate projects by (org_id, name).
 * Keeps the most recently created one if duplicates are found.
 * (Backend now prevents duplicates, but this guards against any edge cases)
 */
function deduplicateProjects<T extends Project>(projects: T[]): T[] {
  const seen = new Map<string, { item: T; createdAt: number }>();
  
  projects.forEach((p) => {
    const key = `${p.name}`;  // Use name as key (org_id handled server-side now)
    const createdAt = new Date(p.created_at).getTime();
    const existing = seen.get(key);
    
    if (!existing || createdAt > existing.createdAt) {
      seen.set(key, { item: p, createdAt });
    }
  });
  
  return Array.from(seen.values()).map((v) => v.item);
}

function Badge({ status }: { status: string }) {
  const dot = STATUS_DOT[status.toLowerCase()] ?? 'bg-muted-foreground/40';
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
      <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${dot}`} />
      {status.replace(/_/g, ' ')}
    </span>
  );
}

function fmtDate(s: string) {
  const d = new Date(s);
  const now = Date.now();
  const diff = Math.floor((now - d.getTime()) / 1000);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString();
}

const Applications = () => {
  // const navigate = useNavigate();
  const [projects, setProjects] = useState<ProjectWithDeployment[]>([]);
  // Map of project_id → local-preview URL. Populated by a parallel
  // batch of GET /run-locally calls after projects load. Lets us show
  // a "Live at http://localhost:XXXX" pill on the card without making
  // users click into the detail page to discover the URL.
  const [localRunUrls, setLocalRunUrls] = useState<Record<string, string>>({});
  // Per-project failure diagnosis (from /deployments/{id}/diagnose) so a
  // "failed" card explains itself inline instead of making the user hunt
  // through Details → logs to learn what went wrong.
  const [diagnoses, setDiagnoses] = useState<Record<string, { cause: string; kind: string }>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [confirmCacheClear, setConfirmCacheClear] = useState<{ id: string; name: string } | null>(null);
  const [deployingId, setDeployingId] = useState<string | null>(null);
  const [cacheClearingId, setCacheClearingId] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const showMsg = (kind: 'success' | 'error', text: string) => {
    setMsg({ kind, text });
    window.setTimeout(() => setMsg((c) => (c?.text === text ? null : c)), 4500);
  };

  const loadProjects = async () => {
    setLoading(true);
    setError('');
    try {
      const [projRes] = await Promise.all([apiClient.get('/projects')]);
      // Array-guard: a non-array body (error object, unexpected shape) must not
      // reach rows.map and crash the page.
      const rows: any[] = Array.isArray(projRes.data) ? projRes.data : [];

      // Fetch last deployment for each project in parallel
      const enriched: ProjectWithDeployment[] = await Promise.all(
        rows.map(async (p: any) => {
          let lastDeployment: Deployment | null = null;
          try {
            const depRes = await apiClient.get(`/projects/${p.id}/deployments`);
            const deps = (depRes.data as Deployment[]) ?? [];
            lastDeployment = deps[0] ?? null;
          } catch (err) {
            // Distinguish "no deployments yet" (404 / empty) from "API
            // error" (500 / network). The empty case is fine and the
            // row should render as "Never deployed". The error case
            // should at least log so we can spot pattern in support.
            // Pre-1.13.1, this catch swallowed everything — users saw
            // "Never deployed" even when their projects had deploys
            // that the API failed to return.
            const status = (err as { response?: { status?: number } })?.response?.status;
            if (status && status !== 404) {
              console.warn(`[Applications] failed to load deployments for project ${p.id}:`, err);
            }
          }
          return {
            id:               String(p.id),
            name:             p.name ?? 'Unnamed',
            use_case:         (p.use_case ?? 'docker_platform') as Project['use_case'],
            deployment_model: (p.deployment_model ?? 'self_hosted') as Project['deployment_model'],
            source_type:      p.source_type,
            repo_url:         p.repo_url ?? '',
            repo_branch:      p.repo_branch ?? 'main',
            launch_url:       p.launch_url,
            created_at:       p.created_at ?? new Date().toISOString(),
            lastDeployment,
            deploying: false,
          };
        })
      );
      const dedup = deduplicateProjects(enriched);
      setProjects(dedup);

      // Fire-and-forget: fetch a structured diagnosis for every project
      // whose latest deploy failed. The card renders the cause inline —
      // pattern-matched server-side (no LLM cost), so this is cheap.
      void Promise.allSettled(
        dedup
          .filter((p) => p.lastDeployment?.status.toLowerCase() === 'failed')
          .map((p) =>
            apiClient
              .get<{ kind?: string; cause?: string }>(`/projects/deployments/${p.lastDeployment!.id}/diagnose`)
              .then((r) => {
                const cause = r?.data?.cause;
                if (typeof cause === 'string' && cause) {
                  setDiagnoses((prev) => ({ ...prev, [p.id]: { cause, kind: r.data?.kind ?? 'unknown' } }));
                }
              })
              .catch(() => {
                /* diagnosis is an enhancement — the failed badge still shows */
              }),
          ),
      );

      // Fire-and-forget: probe each project's Run Locally status.
      // We don't await before showing the list because the URL only
      // augments the card; absence isn't a failure.
      void Promise.allSettled(
        dedup.map((p) =>
          apiClient
            .get<{ url?: string | null } | null>(`/projects/${p.id}/run-locally`)
            .then((r) => {
              const url = r?.data?.url;
              if (typeof url === 'string' && url) {
                setLocalRunUrls((prev) => ({ ...prev, [p.id]: url }));
              }
            })
            .catch(() => {
              /* not running → no URL to show, expected */
            }),
        ),
      );
    } catch (err) {
      if (axios.isAxiosError(err)) {
        const s = err.response?.status;
        if (s === 401) setError('Not authenticated. Please sign in.');
        else if (s === 503) setError('API not configured. Set WATCHTOWER_API_TOKEN.');
        else setError('Could not load projects from the API.');
      } else {
        setError('Unable to reach the API.');
      }
    } finally {
      setLoading(false);
    }
  };

  const triggerDeploy = async (projectId: string, branch: string) => {
    setDeployingId(projectId);
    try {
      await apiClient.post(`/projects/${projectId}/deployments`, {
        branch,
        commit_sha: 'manual-trigger',
      });
      trackEvent('deploy_triggered', { source: 'applications_page' });
      showMsg('success', 'Deployment queued. Refreshing…');
      await loadProjects();
    } catch (err) {
      const detail = axios.isAxiosError(err)
        ? ((err.response?.data as any)?.detail ?? 'Deployment failed')
        : 'Deployment failed';
      showMsg('error', detail);
    } finally {
      setDeployingId(null);
    }
  };

  const clearProjectCache = async (id: string) => {
    setCacheClearingId(id);
    try {
      const res = await apiClient.delete<{ freed_bytes?: number; removed_paths?: number }>(
        `/projects/${id}/cache`,
      );
      const freed = res?.data?.freed_bytes ?? 0;
      const mb = freed > 0 ? (freed / (1024 * 1024)).toFixed(1) : '0';
      showMsg('success', freed > 0 ? `Cache cleared — freed ${mb} MB.` : 'Cache already clean.');
    } catch (err) {
      const detail = axios.isAxiosError(err)
        ? ((err.response?.data as { detail?: string } | undefined)?.detail ?? 'Could not clear cache.')
        : 'Could not clear cache.';
      showMsg('error', detail);
    } finally {
      setCacheClearingId(null);
      setConfirmCacheClear(null);
    }
  };

  const deleteProject = async (id: string) => {
    try {
      await apiClient.delete(`/projects/${id}`);
      setProjects((p) => p.filter((x) => x.id !== id));
      showMsg('success', 'Project deleted.');
    } catch {
      showMsg('error', 'Could not delete project.');
    }
    setConfirmDelete(null);
  };

  useEffect(() => {
    void loadProjects();
    const interval = setInterval(() => void loadProjects(), 15_000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="flex-1 overflow-auto bg-transparent">
      {/* Header */}
      <header
        className="px-4 sm:px-6 lg:px-8 py-4 flex items-center justify-between border-b sticky top-0 z-10 backdrop-blur-sm"
        style={{ borderColor: 'hsl(var(--border-soft))', background: 'hsl(var(--surface-soft) / 0.9)' }}
      >
        <div>
          <h1 className="text-lg font-semibold text-foreground">Applications</h1>
          <p className="text-xs text-muted-foreground mt-0.5 hidden sm:block">
            {loading ? 'Loading…' : `${projects.length} project${projects.length !== 1 ? 's' : ''}`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => void loadProjects()}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg border border-border text-xs text-foreground/90 hover:bg-muted transition-colors disabled:opacity-50"
          >
            {loading ? '…' : '↻ Refresh'}
          </button>
          <Link
            to="/setup"
            className="px-3 sm:px-4 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs sm:text-sm font-medium transition-colors border border-border shadow-retro"
          >
            + New Project
          </Link>
        </div>
      </header>

      <main className="px-4 sm:px-6 lg:px-8 py-6 max-w-5xl mx-auto w-full space-y-4 fade-in-up">
        {/* Toast */}
        {msg && (
          <div className={`rounded-lg border px-4 py-3 text-sm ${
            msg.kind === 'success'
              ? 'border-emerald-300 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400'
              : 'border-destructive/40 bg-destructive/10 text-destructive'
          }`}>
            {msg.text}
          </div>
        )}

        {/* Error state */}
        {error && !loading && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        )}

        {/* Skeleton */}
        {loading && (
          <div className="space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-24 rounded-xl border border-border bg-card animate-pulse" />
            ))}
          </div>
        )}

        {/* Project list */}
        {!loading && projects.length > 0 && (
          <div className="space-y-3">
            {projects.map((p) => {
              const meta = USE_CASE_META[p.use_case];
              const isDeploying = deployingId === p.id;
              const inProgress = ['pending', 'building', 'deploying'].includes(
                p.lastDeployment?.status.toLowerCase() ?? ''
              );
              const isFailed = p.lastDeployment?.status.toLowerCase() === 'failed';
              return (
                <div
                  key={p.id}
                  className={`rounded-xl border bg-card transition-colors shadow-sm overflow-hidden ${
                    isFailed
                      ? 'border-destructive/30 hover:border-destructive/50'
                      : 'border-border hover:border-accent/40'
                  }`}
                >
                  <div className="px-5 py-4 flex items-start justify-between gap-4">
                    {/* Left: name + meta */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <meta.Icon className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden />
                        <Link
                          to={`/projects/${p.id}`}
                          className="font-semibold text-foreground hover:text-foreground/70 transition-colors truncate"
                        >
                          {p.name}
                        </Link>
                        <span className={`text-xs px-2 py-0.5 rounded-full border font-medium ${meta.color}`}>
                          {meta.label}
                        </span>
                        {p.lastDeployment && (
                          <Link
                            to={`/deployments/${p.lastDeployment.id}`}
                            title="View this deployment's log"
                            className="hover:opacity-75 transition-opacity"
                          >
                            <Badge status={p.lastDeployment.status} />
                          </Link>
                        )}
                        {!p.lastDeployment && (
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                            <span className="inline-block w-1.5 h-1.5 rounded-full shrink-0 bg-muted-foreground/40" />
                            never deployed
                          </span>
                        )}
                      </div>
                      {/* Inline failure diagnosis — the answer to "it failed,
                          now what?" belongs on the card, not two clicks away.
                          Full plain-language cause (never clipped) + the one fix
                          most likely to help + actions (Reconnect / Retry / Log). */}
                      {p.lastDeployment?.status.toLowerCase() === 'failed' && diagnoses[p.id] && (() => {
                        const dx = diagnoses[p.id];
                        const fix = FIX_HINT[dx.kind];
                        const depId = p.lastDeployment!.id;
                        return (
                          <div className="mt-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-foreground">
                            <div className="flex items-start gap-2">
                              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-destructive" aria-hidden />
                              <div className="min-w-0 flex-1">
                                <p className="font-medium text-destructive">{dx.cause}</p>
                                {fix && <p className="mt-1 text-muted-foreground">{fix.hint}</p>}
                                <div className="mt-2 flex items-center gap-2 flex-wrap">
                                  {fix?.action === 'reconnect-github' && (
                                    <Link
                                      to="/login"
                                      className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md bg-primary text-primary-foreground font-semibold hover:bg-primary/90 transition-colors"
                                    >
                                      <Github className="h-3.5 w-3.5" aria-hidden /> Reconnect GitHub
                                    </Link>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => void triggerDeploy(p.id, p.repo_branch)}
                                    disabled={p.deploying}
                                    className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-border bg-card text-foreground font-medium hover:bg-muted transition-colors disabled:opacity-50"
                                  >
                                    <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Retry deploy
                                  </button>
                                  <Link
                                    to={`/deployments/${depId}`}
                                    className="inline-flex items-center gap-1 h-7 px-2 rounded-md text-muted-foreground font-medium hover:text-foreground hover:bg-muted transition-colors"
                                  >
                                    View log →
                                  </Link>
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })()}
                      <div className="mt-1.5 flex items-center gap-3 text-xs text-muted-foreground flex-wrap">
                        {p.repo_url && /^https?:\/\//i.test(p.repo_url) ? (
                          <a
                            href={p.repo_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="truncate max-w-xs font-mono text-muted-foreground hover:text-foreground hover:underline"
                            title={`Open repository: ${p.repo_url}`}
                          >
                            {p.repo_url.replace('https://github.com/', '')} ↗
                          </a>
                        ) : (
                          <span className="font-mono">{p.source_type === 'local_folder' ? 'local folder' : p.repo_url}</span>
                        )}
                        <span className="font-mono bg-muted px-1.5 py-0.5 rounded">{p.repo_branch}</span>
                        {p.lastDeployment && (
                          <span>Last deploy {fmtDate(p.lastDeployment.created_at)}</span>
                        )}
                      </div>
                    </div>

                    {/* Right: actions */}
                    <div className="flex items-center gap-2 shrink-0">
                      {localRunUrls[p.id] && (
                        <a
                          href={localRunUrls[p.id]}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`Live preview: ${localRunUrls[p.id]} — opens in your browser`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-emerald-300 bg-emerald-500/15 text-emerald-800 hover:bg-emerald-100 text-xs font-medium transition-colors max-w-[260px]"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 anim-pulse-soft shrink-0" />
                          <span className="font-mono truncate">{localRunUrls[p.id].replace(/^https?:\/\//, '')}</span>
                          <span className="text-emerald-500 dark:text-emerald-400">↗</span>
                        </a>
                      )}
                      {p.launch_url && /^https?:\/\//i.test(p.launch_url) ? (
                        <a
                          href={p.launch_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-3 py-1.5 rounded-lg border border-border text-xs text-foreground/90 hover:bg-muted transition-colors"
                          title={`Open app: ${p.launch_url}`}
                        >
                          Open ↗
                        </a>
                      ) : (
                        <span
                          className="px-3 py-1.5 rounded-lg border border-border text-xs text-muted-foreground cursor-not-allowed"
                          title="No launch URL set. Edit the project to add one, or deploy to populate it."
                        >
                          Open ↗
                        </span>
                      )}
                      <button
                        onClick={() => void triggerDeploy(p.id, p.repo_branch)}
                        disabled={isDeploying || inProgress}
                        className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium transition-colors border border-border shadow-retro disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {isDeploying || inProgress ? (
                          <span className="inline-flex items-center gap-1">
                            <span className="inline-block w-2.5 h-2.5 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                            {inProgress ? 'Running…' : 'Queuing…'}
                          </span>
                        ) : '▶ Deploy'}
                      </button>
                      <Link
                        to={`/projects/${p.id}`}
                        className="px-3 py-1.5 rounded-lg border border-border text-xs text-foreground/90 hover:bg-muted transition-colors"
                      >
                        Details
                      </Link>
                      <RowMenu
                        clearing={cacheClearingId === p.id}
                        onClearCache={() => setConfirmCacheClear({ id: p.id, name: p.name })}
                        onDelete={() => setConfirmDelete(p.id)}
                      />
                    </div>
                  </div>

                  {/* Deployment progress bar */}
                  {inProgress && (
                    <div className="h-0.5 w-full bg-muted">
                      <div className="h-full bg-blue-400 animate-pulse w-full" />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Empty state */}
        {!loading && !error && projects.length === 0 && (
          <div className="rounded-xl border border-border bg-card p-6">
            <div className="border border-dashed border-border rounded-xl mb-6 px-6">
              <EmptyState
                title="No applications yet"
                description="Add a server first, then use the Setup Wizard to deploy your first app."
                action={
                  <>
                    <Link to="/servers"
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-border text-foreground/90 hover:bg-muted text-sm transition-colors">
                      → Add Server First
                    </Link>
                    <Link to="/setup"
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm transition-colors border border-border shadow-retro">
                      Setup Wizard →
                    </Link>
                  </>
                }
              />
            </div>

            <h2 className="text-sm font-semibold text-foreground mb-3">What can I deploy?</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {[
                { Icon: Globe,     title: 'Static Site',   desc: 'React, Vue, Angular — any static build. Fast to serve, ideal for frontends.' },
                { Icon: Zap,       title: 'Node.js / SSR', desc: 'Next.js, Nuxt, Express — full-stack apps with server-side rendering.' },
                { Icon: Container, title: 'Docker App',    desc: 'Any containerised service. Bring your own Dockerfile.' },
              ].map(({ Icon, title, desc }) => (
                <Link key={title} to="/setup"
                  className="p-4 rounded-lg border border-border bg-muted/20 hover:border-destructive/40 hover:bg-destructive/10 transition-all group">
                  <Icon className="h-6 w-6 text-muted-foreground" aria-hidden />
                  <p className="text-sm font-semibold text-foreground mt-2">{title}</p>
                  <p className="text-xs text-muted-foreground mt-1">{desc}</p>
                  <p className="text-xs text-destructive mt-3 opacity-0 group-hover:opacity-100 transition-opacity inline-flex items-center gap-1">Deploy this <ArrowRight className="h-3 w-3" aria-hidden /></p>
                </Link>
              ))}
            </div>
          </div>
        )}
      </main>

      {/* Cache clear confirmation dialog */}
      {confirmCacheClear && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4 anim-fade-in">
          <div className="bg-card rounded-xl border border-border shadow-xl p-6 max-w-sm w-full anim-pop-in">
            <h2 className="text-base font-semibold text-foreground">Clear build cache?</h2>
            <p className="text-sm text-muted-foreground mt-1">
              Removes <span className="font-medium">{confirmCacheClear.name}</span>'s cloned workspace
              and package-manager caches (npm / pnpm / yarn / bun) on this device. The next deploy will
              re-clone and re-install from scratch — slower, but recovers from corrupted caches.
            </p>
            <p className="text-xs text-muted-foreground mt-2">
              The active local-run container and deployment history are not affected.
            </p>
            <div className="flex gap-2 mt-4 justify-end">
              <button
                onClick={() => setConfirmCacheClear(null)}
                className="px-4 py-2 rounded-lg border border-border text-sm text-foreground/90 hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => void clearProjectCache(confirmCacheClear.id)}
                disabled={cacheClearingId === confirmCacheClear.id}
                className="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-sm font-medium transition-colors disabled:opacity-50"
              >
                {cacheClearingId === confirmCacheClear.id ? 'Clearing…' : 'Clear cache'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirmation dialog */}
      {confirmDelete && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4 anim-fade-in">
          <div className="bg-card rounded-xl border border-border shadow-xl p-6 max-w-sm w-full anim-pop-in">
            <h2 className="text-base font-semibold text-foreground">Delete project?</h2>
            <p className="text-sm text-muted-foreground mt-1">
              This removes the project and all deployment history. This cannot be undone.
            </p>
            <div className="flex gap-2 mt-4 justify-end">
              <button
                onClick={() => setConfirmDelete(null)}
                className="px-4 py-2 rounded-lg border border-border text-sm text-foreground/90 hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => void deleteProject(confirmDelete)}
                className="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium transition-colors"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Applications;
