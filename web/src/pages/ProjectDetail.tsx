import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useParams, Link /*, useNavigate*/ } from 'react-router-dom';
import { Rocket } from 'lucide-react';
import apiClient from '@/lib/api';
import { Skeleton } from '@/components/Skeleton';
import { GithubPagesDiagram } from '@/components/SectionDiagrams';
import {
  type CreateLinkInput,
  useCreateProjectDatabaseLink,
  useDeleteProjectDatabaseLink,
  useExternalDatabases,
  useManagedDatabases,
  useProjectDatabases,
  useUpdateProjectDatabaseLink,
} from '@/hooks/queries';
import {
  useProjects,
  useProjectRelations,
  useAddRelation,
  useRemoveRelation,
  useRunWithRelated,
} from '@/hooks/queries';

/** Pull a 'detail' message out of an axios-shaped error, with fallback. */
function extractDetail(err: unknown, fallback: string): string {
  const detail = (err as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
  return typeof detail === 'string' && detail.length > 0 ? detail : fallback;
}

// ── Types ─────────────────────────────────────────────────────────────────────

type Project = {
  id: string;
  name: string;
  use_case: string;
  repo_url: string;
  repo_branch: string;
  build_command: string | null;
  recommended_port: number | null;
  run_as_container: boolean;
  autonomous_mode: boolean;
  live_url: string | null;
  created_at: string;
};

type Deployment = {
  id: string;
  commit_sha: string;
  commit_message: string | null;
  branch: string;
  status: string;
  trigger: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  triggered_by_user_id: string | null;
  triggered_by_email: string | null;
  triggered_by_name: string | null;
};

type Build = {
  id: string;
  status: string;
  started_at: string | null;
  completed_at: string | null;
  build_output: string | null;
};

type EnvVar = {
  id: string;
  key: string;
  value: string;
  environment: string;
};

type Webhook = {
  id: string;
  provider: string;
  label: string | null;
  url: string;
  is_active: boolean;
};

// (RelatedProject + RunResultItem types now come from web/src/hooks/queries.ts
// — they're owned by the hook layer to keep the API contract in one place.)

// ── Helpers ───────────────────────────────────────────────────────────────────

// Calm, Tailscale-style status: a small colored dot carries the meaning; the
// label stays muted. No loud boxed badge.
const STATUS_DOT: Record<string, string> = {
  live:        'bg-emerald-500',
  building:    'bg-blue-500 anim-pulse-soft',
  deploying:   'bg-indigo-500 anim-pulse-soft',
  pending:     'bg-amber-500',
  failed:      'bg-red-500',
  cancelled:   'bg-muted-foreground/40',
  rolled_back: 'bg-muted-foreground/40',
};

function Badge({ status }: { status: string }) {
  const dot = STATUS_DOT[status.toLowerCase()] ?? 'bg-muted-foreground/40';
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
      <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${dot}`} />
      {status.replace(/_/g, ' ')}
    </span>
  );
}

function fmtDate(s: string | null) {
  if (!s) return '—';
  return new Date(s).toLocaleString();
}

// Active = the deploy is still moving. Used to decide whether to poll
// fast and whether to compute a live (ticking) duration.
const ACTIVE_STATUSES = new Set(['pending', 'building', 'deploying']);
function isActiveStatus(status: string | null | undefined): boolean {
  return ACTIVE_STATUSES.has((status ?? '').toLowerCase());
}

/**
 * Human duration for a deployment. While the deploy is still active we
 * tick against `now` so the cell counts up live; once finished we freeze
 * it at completed-started. Falls back to created_at when started_at
 * hasn't been stamped yet (the brief PENDING window before the builder
 * picks it up).
 */
function fmtDuration(d: Deployment, now: number): string {
  const startMs = d.started_at ? Date.parse(d.started_at) : Date.parse(d.created_at);
  if (!Number.isFinite(startMs)) return '—';
  const endMs = isActiveStatus(d.status)
    ? now
    : (d.completed_at ? Date.parse(d.completed_at) : now);
  let secs = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  secs = secs % 60;
  if (mins < 60) return `${mins}m ${secs.toString().padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${(mins % 60).toString().padStart(2, '0')}m`;
}

/** Short label for who/what triggered a deploy. */
function triggeredByLabel(d: Deployment): string {
  if (d.triggered_by_name) return d.triggered_by_name;
  if (d.triggered_by_email) return d.triggered_by_email;
  // No user → the trigger type tells the story (webhook, scheduled, …).
  return (d.trigger || 'system');
}

// ── Tabs ──────────────────────────────────────────────────────────────────────

const TABS = ['Overview', 'Deployments', 'Build Logs', 'Env Vars', 'Domains', 'Webhooks', 'Related'] as const;
type Tab = typeof TABS[number];

// ── Main component ────────────────────────────────────────────────────────────

export default function ProjectDetail() {
  const { id } = useParams<{ id: string }>();
  // const navigate = useNavigate();
  const [project, setProject] = useState<Project | null>(null);
  const [tab, setTab] = useState<Tab>('Overview');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!id) return;
    apiClient.get(`/projects/${id}`)
      .then(r => setProject(r.data))
      .catch(() => setError('Project not found'))
      .finally(() => setLoading(false));
  }, [id]);

  if (loading) return (
    <div className="flex-1 p-6 flex flex-col gap-4 max-w-3xl w-full">
      <Skeleton.Line className="h-7 w-64" />
      <Skeleton.Line className="h-4 w-96" />
      <Skeleton.Card className="mt-4" />
      <Skeleton.Card />
    </div>
  );
  if (error || !project) return (
    <div className="max-w-xl mx-auto mt-16 text-center">
      <p className="text-destructive font-medium">{error ?? 'Project not found'}</p>
      <Link to="/" className="text-sm text-blue-600 hover:underline mt-2 inline-block">← Back to dashboard</Link>
    </div>
  );

  return (
    <div className="flex flex-col gap-0 h-full">
      {/* Header */}
      <div className="border-b border-border bg-card px-6 py-5">
        <div className="flex items-center gap-3 mb-1">
          <Link to="/" className="text-sm text-muted-foreground hover:text-foreground transition-colors">Dashboard</Link>
          <span className="text-muted-foreground text-sm">›</span>
          <span className="text-sm font-medium">{project.name}</span>
        </div>
        <div className="flex items-end justify-between">
          <div>
            <h1 className="text-2xl font-bold">{project.name}</h1>
            <p className="text-sm text-muted-foreground mt-1">
              {project.repo_url} · <span className="font-mono">{project.repo_branch}</span>
            </p>
          </div>
          <TriggerDeployButton projectId={project.id} branch={project.repo_branch} />
        </div>
      </div>

      {/* Tabs */}
      <div className="border-b border-border bg-card px-6 flex gap-1">
        {TABS.map(t => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors ${
              tab === t
                ? 'border-red-600 text-destructive'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className="flex-1 overflow-auto p-6">
        {tab === 'Overview'     && <OverviewTab project={project} />}
        {tab === 'Deployments'  && <DeploymentsTab projectId={project.id} />}
        {tab === 'Build Logs'   && <BuildLogsTab projectId={project.id} />}
        {tab === 'Env Vars'     && <EnvVarsTab projectId={project.id} />}
        {tab === 'Domains'      && <DomainsTab projectId={project.id} />}
        {tab === 'Webhooks'     && <WebhooksTab projectId={project.id} />}
        {tab === 'Related'      && <RelatedTab projectId={project.id} />}
      </div>
    </div>
  );
}

// ── TriggerDeployButton ───────────────────────────────────────────────────────

function TriggerDeployButton({ projectId, branch }: { projectId: string; branch: string }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function trigger() {
    setBusy(true);
    setMsg(null);
    try {
      await apiClient.post(`/projects/${projectId}/deployments`, {
        branch,
        commit_sha: 'manual',
        node_ids: [],
      });
      setMsg('Deployment queued!');
    } catch {
      setMsg('Failed to trigger deployment');
    } finally {
      setBusy(false);
      setTimeout(() => setMsg(null), 4000);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        onClick={trigger}
        disabled={busy}
        className="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium disabled:opacity-50 transition-colors"
      >
        {busy ? 'Queueing…' : 'Deploy Now'}
      </button>
      {msg && <p className={`text-xs ${msg.startsWith('Failed') ? 'text-destructive' : 'text-emerald-600'}`}>{msg}</p>}
    </div>
  );
}

// ── HealthCheckCard ───────────────────────────────────────────────────────────
//
// Foundation for gap #2 (health checks + auto-rollback). v1 ships an
// on-demand probe; v2 adds continuous polling, v3 adds auto-rollback.
// User clicks "Check health" → backend hits the project's launch_url
// + /health (configurable path) → result rendered inline. No
// continuous polling here.

type HealthResult = {
  status: 'healthy' | 'unhealthy' | 'unreachable' | 'no_url';
  response_code: number | null;
  latency_ms: number | null;
  url: string | null;
  error: string | null;
};

function HealthCheckCard({ projectId }: { projectId: string }) {
  const [result, setResult] = useState<HealthResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [path, setPath] = useState('/health');

  const runProbe = async () => {
    setChecking(true);
    try {
      const r = await apiClient.get(`/projects/${projectId}/health-check`, {
        params: { path },
      });
      setResult(r.data);
    } catch (e) {
      setResult({
        status: 'unreachable',
        response_code: null,
        latency_ms: null,
        url: null,
        error: extractDetail(e, 'Probe failed'),
      });
    } finally {
      setChecking(false);
    }
  };

  const statusColor =
    result?.status === 'healthy'
      ? 'border-emerald-300 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400'
      : result?.status === 'unhealthy'
        ? 'border-amber-300 bg-accent/10 text-accent'
        : result?.status === 'unreachable'
          ? 'border-destructive/40 bg-destructive/10 text-destructive'
          : 'border-border bg-muted text-muted-foreground';

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="px-5 py-4 border-b border-border bg-muted/30 flex items-center gap-3">
        <h2 className="text-sm font-semibold flex-1">Health Check</h2>
        <span className="text-xs text-muted-foreground">on-demand probe</span>
      </div>
      <div className="px-5 py-4 space-y-3">
        <p className="text-xs text-muted-foreground">
          Probe the deployed app's health endpoint synchronously. Continuous
          monitoring + auto-rollback ship in v2 — this is the foundation.
        </p>
        <div className="flex items-center gap-2">
          <label className="text-xs text-muted-foreground w-20 shrink-0">Path</label>
          <input
            type="text"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="/health"
            className="flex-1 text-xs px-2 py-1.5 rounded border border-border focus:border-border focus:outline-none font-mono"
          />
          <button
            onClick={() => void runProbe()}
            disabled={checking}
            className="text-xs px-3 py-1.5 rounded-lg border border-border bg-primary hover:bg-primary/90 text-primary-foreground font-semibold shadow-retro disabled:opacity-50 disabled:cursor-wait"
          >
            {checking ? 'Probing…' : 'Check health'}
          </button>
        </div>

        {result && (
          <div className={`rounded border p-3 space-y-1 ${statusColor}`}>
            <div className="flex items-center gap-2">
              <span className="text-xs uppercase font-bold tracking-wide">{result.status.replace('_', ' ')}</span>
              {result.response_code !== null && (
                <span className="text-xs font-mono">HTTP {result.response_code}</span>
              )}
              {result.latency_ms !== null && result.latency_ms > 0 && (
                <span className="text-xs font-mono">{result.latency_ms} ms</span>
              )}
            </div>
            {result.url && (
              <p className="text-xs font-mono break-all opacity-80">{result.url}</p>
            )}
            {result.error && (
              <p className="text-xs opacity-80">{result.error}</p>
            )}
            {(() => {
              const hint = _healthCheckHint(result);
              if (!hint) return null;
              return (
                <div className="mt-2 pt-2 border-t border-current/20 space-y-1">
                  <p className="text-xs uppercase font-bold tracking-wide opacity-70">
                    Suggested fix
                  </p>
                  <p className="text-xs opacity-90">{hint}</p>
                </div>
              );
            })()}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Translate a HealthResult into an actionable one-liner.
 *
 * Health Check used to dump the raw exception ("HTTPConnectionPool…
 * NewConnectionError…") and leave the user to figure out what to do.
 * Now we recognise the common shapes and tell them. Returns null when
 * the result is healthy or doesn't match a known pattern.
 */
function _healthCheckHint(r: HealthResult): string | null {
  if (r.status === 'healthy') return null;
  const err = (r.error || '').toLowerCase();
  const code = r.response_code;

  // Connection-level failures — nothing listening at the URL.
  if (
    r.status === 'unreachable'
    && (err.includes('connection refused')
        || err.includes('newconnectionerror')
        || err.includes('failed to establish'))
  ) {
    return (
      "Nothing is listening on that URL. Either the app crashed, hasn't been "
      + "deployed, or isn't running locally. Click Run Locally to spin it up "
      + "(scroll down on this page), or check the latest deploy in Build Logs."
    );
  }

  if (r.status === 'unreachable' && (err.includes('timed out') || err.includes('timeout'))) {
    return (
      "The request timed out. The app may be starting up — wait 10–20 seconds "
      + "and probe again. If it persists, the app is taking too long to "
      + "respond — check the deploy logs for a stuck process."
    );
  }

  if (r.status === 'unreachable' && (err.includes('name resolution') || err.includes('nodename') || err.includes('getaddrinfo'))) {
    return (
      "DNS lookup failed. The hostname doesn't resolve — check the project's "
      + "configured URL and that the deploy actually landed."
    );
  }

  // HTTP-level non-success.
  if (code === 404) {
    return (
      `The server responded but the path "${r.url ? new URL(r.url).pathname : '/health'}" `
      + "wasn't found. Most apps don't expose /health by default — try / or "
      + "the path your framework uses. Static sites usually use / and return "
      + "200 from any HTML file."
    );
  }
  if (code === 401 || code === 403) {
    return (
      "The server responded but rejected the probe. The health endpoint is "
      + "behind auth — either remove auth from this path, or use a different "
      + "path that doesn't require it."
    );
  }
  if (code !== null && code >= 500) {
    return (
      `The server returned ${code}. The app is running but the health endpoint `
      + "is throwing. Check the app's own logs (or Run Locally → Show logs) "
      + "for the underlying error."
    );
  }
  if (code !== null && code >= 300 && code < 400) {
    return (
      `The server returned ${code} — a redirect. Health probes don't follow `
      + "redirects. Use the destination URL or expose the same content directly."
    );
  }

  return null;
}

// ── GoLiveCard ────────────────────────────────────────────────────────────────
// One guided action that chains the pieces (container deploy → domain →
// Cloudflare DNS/Tunnel → autonomous) and renders a per-step checklist.

type CloudflareCred = { id: string; name?: string; account_name?: string | null };

type GoLiveStep = {
  step: string;
  title: string;
  status: 'ok' | 'skipped' | 'failed' | 'manual';
  detail?: string | null;
  instructions?: string[] | null;
};

type GoLiveResult = {
  project_id: string;
  hostname: string;
  overall: 'live' | 'partial' | 'manual' | 'failed';
  live_url: string | null;
  steps: GoLiveStep[];
};

const STEP_ICON: Record<GoLiveStep['status'], string> = {
  ok: '✓', skipped: '–', failed: '✗', manual: '➜',
};
const STEP_COLOR: Record<GoLiveStep['status'], string> = {
  ok: 'text-emerald-600', skipped: 'text-muted-foreground', failed: 'text-destructive', manual: 'text-accent',
};

function GoLiveCard({ project }: { project: Project }) {
  const [hostname, setHostname] = useState('');
  const [mode, setMode] = useState<'dns' | 'tunnel'>('dns');
  const [credId, setCredId] = useState('');
  const [proxied, setProxied] = useState(true);
  const [creds, setCreds] = useState<CloudflareCred[]>([]);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<GoLiveResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiClient.get<CloudflareCred[]>('/integrations/cloudflare')
      .then(r => {
        setCreds(r.data);
        if (r.data.length && !credId) setCredId(r.data[0].id);
      })
      .catch(() => setCreds([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async () => {
    if (!hostname.trim()) { setError('Enter a hostname.'); return; }
    if (!credId) { setError('Pick a Cloudflare credential (used for both DNS and tunnel setup).'); return; }
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const r = await apiClient.post<GoLiveResult>(`/projects/${project.id}/go-live`, {
        hostname: hostname.trim(),
        public_mode: mode,
        // Both modes use the Cloudflare API now (DNS A-record vs. tunnel +
        // CNAME), so the credential applies to either.
        cloudflare_credential_id: credId || null,
        proxied,
        enable_autonomous: true,
      });
      setResult(r.data);
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(typeof detail === 'string' ? detail : 'Go Live failed.');
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="px-5 py-4 border-b border-border bg-muted/30 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold">Go Live</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Deploy as a container, point a domain at it, and turn on autonomous monitoring — in one step.
          </p>
        </div>
        {project.live_url && (
          <a href={project.live_url} target="_blank" rel="noopener noreferrer"
            className="text-xs text-emerald-500 dark:text-emerald-400 hover:underline font-mono shrink-0">
            {project.live_url.replace(/^https?:\/\//, '')} ↗
          </a>
        )}
      </div>

      <div className="p-5 flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label className="text-xs text-muted-foreground">Hostname</label>
          <input
            type="text" value={hostname} onChange={e => setHostname(e.target.value)}
            placeholder="app.example.com"
            className="text-sm border border-border rounded-lg px-3 py-2 bg-card focus:outline-none focus:ring-2 focus:ring-accent/50 font-mono"
          />
        </div>

        <div className="flex flex-col gap-1">
          <label className="text-xs text-muted-foreground">Public access</label>
          <div className="flex gap-2">
            {(['dns', 'tunnel'] as const).map(m => (
              <button key={m} type="button" onClick={() => setMode(m)}
                className={`text-xs px-3 py-1.5 rounded-lg border transition-colors ${
                  mode === m ? 'border-red-600 bg-destructive/10 text-destructive font-medium' : 'border-border hover:bg-muted/50'}`}>
                {m === 'dns' ? 'Cloudflare DNS' : 'Cloudflare Tunnel'}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Cloudflare credential</label>
            {creds.length === 0 ? (
              <p className="text-xs text-accent">
                No Cloudflare credential configured. Add one under Integrations → Cloudflare first.
              </p>
            ) : (
              <select value={credId} onChange={e => setCredId(e.target.value)}
                className="text-sm border border-border rounded-lg px-3 py-2 bg-card focus:outline-none focus:ring-2 focus:ring-accent/50">
                {creds.map(c => <option key={c.id} value={c.id}>{c.name || c.account_name || c.id.slice(0, 8)}</option>)}
              </select>
            )}
          </div>
          {mode === 'dns' ? (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={proxied} onChange={e => setProxied(e.target.checked)} />
              Proxy through Cloudflare (orange-cloud)
            </label>
          ) : (
            <p className="text-xs text-muted-foreground">
              Tunnel mode creates a Cloudflare Tunnel and installs the connector on your primary node — no public IP or port-forwarding needed.
            </p>
          )}
        </div>

        {error && <p className="text-xs text-destructive bg-destructive/10 border border-destructive/30 rounded-md p-2">{error}</p>}

        <button
          type="button" onClick={() => void submit()} disabled={running}
          className="self-start inline-flex items-center gap-1.5 text-sm px-4 py-2 rounded-lg border border-border bg-primary hover:bg-primary/90 text-primary-foreground font-semibold shadow-retro disabled:opacity-50 disabled:cursor-wait">
          {running ? 'Going live…' : <><Rocket className="h-4 w-4" aria-hidden /> Go Live</>}
        </button>

        {result && (
          <div className="mt-1 rounded-lg border border-border p-3">
            <div className="text-xs font-medium mb-2">
              Result: <span className={
                result.overall === 'live' ? 'text-emerald-500 dark:text-emerald-400'
                : result.overall === 'manual' ? 'text-accent'
                : result.overall === 'partial' ? 'text-accent' : 'text-destructive'}>
                {result.overall}
              </span>
            </div>
            <ul className="flex flex-col gap-1.5">
              {result.steps.map(s => (
                <li key={s.step} className="text-xs">
                  <span className="flex items-start gap-2">
                    <span className={`font-bold ${STEP_COLOR[s.status]}`}>{STEP_ICON[s.status]}</span>
                    <span className="flex-1">
                      <span className="font-medium">{s.title}</span>
                      {s.detail && <span className="text-muted-foreground"> — {s.detail}</span>}
                      {s.instructions && s.instructions.length > 0 && (
                        <pre className="mt-1 p-2 bg-slate-950 text-slate-100 rounded text-xs overflow-auto whitespace-pre-wrap">
                          {s.instructions.join('\n')}
                        </pre>
                      )}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

// ── OverviewTab ───────────────────────────────────────────────────────────────

function OverviewTab({ project }: { project: Project }) {
  const items = [
    { label: 'Project ID', value: project.id },
    { label: 'Use Case', value: project.use_case.replace(/_/g, ' ') },
    { label: 'Repository', value: project.repo_url },
    { label: 'Branch', value: project.repo_branch },
    { label: 'Created', value: fmtDate(project.created_at) },
  ];

  // Webhook URL for GitHub
  const webhookUrl = `${window.location.origin}/api/webhooks/github/${project.id}`;

  return (
    <div className="max-w-2xl flex flex-col gap-6">
      <div className="rounded-xl border border-border bg-card overflow-hidden">
        <div className="px-5 py-4 border-b border-border bg-muted/30">
          <h2 className="text-sm font-semibold">Project Details</h2>
        </div>
        <dl className="divide-y divide-border">
          {items.map(({ label, value }) => (
            <div key={label} className="flex px-5 py-3 gap-4">
              <dt className="w-36 text-xs text-muted-foreground flex-shrink-0 flex items-center">{label}</dt>
              <dd className="text-sm font-mono break-all">{value}</dd>
            </div>
          ))}
        </dl>
      </div>

      <GoLiveCard project={project} />

      <HealthCheckCard projectId={project.id} />

      <RunLocallyCard projectId={project.id} />

      <BuildCommandCard project={project} />

      <LiveUrlCard project={project} />

      <DatabaseLinksCard project={project} />

      <RunAsContainerCard project={project} />

      <AutonomousModeCard project={project} />

      <div className="rounded-xl border border-border bg-card overflow-hidden">
        <div className="px-5 py-4 border-b border-border bg-muted/30">
          <h2 className="text-sm font-semibold">GitHub Webhook URL</h2>
        </div>
        <div className="px-5 py-4 flex items-center gap-3">
          <code className="flex-1 text-xs bg-muted rounded px-3 py-2 break-all font-mono">{webhookUrl}</code>
          <button
            onClick={() => navigator.clipboard.writeText(webhookUrl)}
            className="text-xs px-3 py-2 rounded border border-border hover:bg-muted transition-colors"
          >
            Copy
          </button>
        </div>
      </div>
    </div>
  );
}

// ── DatabaseLinksCard ─────────────────────────────────────────────────────────
// Bind this project to one or more managed/external databases. The
// builder reads ProjectDatabaseLink rows at deploy time and injects
// each link's connection string as an env var (default DATABASE_URL).
// Decouples the DB from the project's static EnvironmentVariable rows
// so a password rotation on the DB picks up automatically without the
// operator having to re-paste the connection string.

function DatabaseLinksCard({ project }: { project: { id: string } }) {
  const { data: links, isLoading } = useProjectDatabases(project.id);
  const { data: managedDbs } = useManagedDatabases();
  const { data: externalDbs } = useExternalDatabases();
  const create = useCreateProjectDatabaseLink(project.id);
  const remove = useDeleteProjectDatabaseLink(project.id);
  const update = useUpdateProjectDatabaseLink(project.id);

  const [picker, setPicker] = useState<string>('');  // "managed:<id>" or "external:<id>"
  const [envVarName, setEnvVarName] = useState('DATABASE_URL');
  const [error, setError] = useState<string | null>(null);

  const onAdd = () => {
    if (!picker) {
      setError('Pick a database first.');
      return;
    }
    const [kind, id] = picker.split(':');
    const body: CreateLinkInput = { env_var_name: envVarName.trim() || 'DATABASE_URL' };
    if (kind === 'managed') body.managed_database_id = id;
    else if (kind === 'external') body.external_database_id = id;

    setError(null);
    create.mutate(body, {
      onSuccess: () => {
        setPicker('');
        setEnvVarName('DATABASE_URL');
      },
      onError: (err) => {
        const detail = (err as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
        setError(typeof detail === 'string' ? detail : 'Failed to link database.');
      },
    });
  };

  const totalDbs = (managedDbs?.length ?? 0) + (externalDbs?.length ?? 0);

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="px-5 py-4 border-b border-border bg-muted/30 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold">Databases</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Linked DBs are injected as env vars on every deploy.
          </p>
        </div>
      </div>

      <div className="px-5 py-4 flex flex-col gap-3">
        {isLoading && <p className="text-xs text-muted-foreground">Loading…</p>}

        {!isLoading && links && links.length === 0 && (
          <p className="text-xs text-muted-foreground italic">
            No databases linked. Pick one below and we'll inject its connection string as the named env var on every deploy.
          </p>
        )}

        {links && links.length > 0 && (
          <div className="flex flex-col gap-2">
            {links.map((link) => (
              <ProjectDbLinkRow
                key={link.id}
                link={link}
                onRemove={() => remove.mutate(link.id)}
                onToggleActive={() =>
                  update.mutate({ linkId: link.id, is_active: !link.is_active })
                }
                disabled={remove.isPending || update.isPending}
              />
            ))}
          </div>
        )}

        {totalDbs === 0 ? (
          <div className="rounded-md border border-dashed border-border bg-muted/40 px-3 py-3 text-xs text-muted-foreground">
            No databases yet. Visit{' '}
            <Link to="/managed-databases" className="text-destructive underline">
              Databases
            </Link>{' '}
            to create a managed Postgres or connect an external database, then return here to link it.
          </div>
        ) : (
          <div className="border-t border-border pt-3 flex flex-col gap-2">
            <p className="text-xs font-semibold text-foreground/90">Link a database</p>
            <div className="flex flex-col sm:flex-row gap-2">
              <select
                value={picker}
                onChange={(e) => setPicker(e.target.value)}
                className="flex-1 text-sm px-3 py-2 rounded border border-border bg-card focus:outline-none focus:border-blue-500"
              >
                <option value="">— Choose database —</option>
                {(managedDbs ?? []).length > 0 && (
                  <optgroup label="Managed">
                    {managedDbs!.map((d) => (
                      <option key={`m-${d.id}`} value={`managed:${d.id}`}>
                        {d.name} ({d.engine} {d.version}) — {d.host}:{d.port}
                      </option>
                    ))}
                  </optgroup>
                )}
                {(externalDbs ?? []).length > 0 && (
                  <optgroup label="External">
                    {externalDbs!.map((d) => (
                      <option key={`e-${d.id}`} value={`external:${d.id}`}>
                        {d.name} ({d.engine}) — {d.host}:{d.port}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              <input
                value={envVarName}
                onChange={(e) => setEnvVarName(e.target.value)}
                placeholder="DATABASE_URL"
                className="w-full sm:w-44 text-sm font-mono px-3 py-2 rounded border border-border bg-card focus:outline-none focus:border-blue-500"
                aria-label="Env var name"
              />
              <button
                onClick={onAdd}
                disabled={create.isPending || !picker}
                className="px-4 py-2 rounded bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium border border-border shadow-retro disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                {create.isPending ? 'Linking…' : 'Link'}
              </button>
            </div>
            {error && (
              <p className="text-xs text-destructive break-all">{error}</p>
            )}
            <p className="text-xs text-muted-foreground">
              The env var is injected fresh on every deploy — password rotations on the DB are picked up automatically.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function ProjectDbLinkRow({
  link,
  onRemove,
  onToggleActive,
  disabled,
}: {
  link: {
    id: string;
    database_name: string;
    database_engine: string;
    database_kind: string;
    env_var_name: string;
    is_active: boolean;
    notes: string | null;
  };
  onRemove: () => void;
  onToggleActive: () => void;
  disabled: boolean;
}) {
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
      <div className="min-w-0 flex items-center gap-2 flex-wrap">
        <code className="text-xs font-mono font-semibold text-foreground bg-accent/10 border border-accent/25 px-1.5 py-0.5 rounded">
          ${link.env_var_name}
        </code>
        <span className="text-xs text-muted-foreground">→</span>
        <span className="text-xs font-semibold text-foreground truncate">
          {link.database_name}
        </span>
        <span className="text-xs px-1.5 py-0.5 rounded-full border font-medium bg-muted text-muted-foreground border-border">
          {link.database_engine}
        </span>
        <span className={`text-xs px-1.5 py-0.5 rounded-full border font-medium ${
          link.database_kind === 'managed'
            ? 'bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 border-emerald-500/30'
            : 'bg-violet-500/15 text-violet-500 dark:text-violet-400 border-violet-500/30'
        }`}>
          {link.database_kind}
        </span>
        {!link.is_active && (
          <span className="text-xs px-1.5 py-0.5 rounded-full border font-medium bg-accent/10 text-accent border-accent/25">
            paused
          </span>
        )}
      </div>
      <div className="flex items-center gap-1">
        <button
          onClick={onToggleActive}
          disabled={disabled}
          className="px-2 py-1 rounded-md border border-border text-xs text-foreground/90 hover:bg-muted transition-colors disabled:opacity-50"
          title={link.is_active ? 'Pause injection (does not unlink)' : 'Resume injection'}
        >
          {link.is_active ? 'Pause' : 'Resume'}
        </button>
        <button
          onClick={onRemove}
          disabled={disabled}
          className="px-2 py-1 rounded-md border border-destructive/30 text-xs text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50"
        >
          Unlink
        </button>
      </div>
    </div>
  );
}

// ── LiveUrlCard ───────────────────────────────────────────────────────────────
// Public-facing site URL. GitHub Pages, custom domain, Vercel preview —
// anywhere the user has published this project for end users. Distinct
// from `launch_url` (local preview). Stored as-is; no server-side probe.

function LiveUrlCard({ project }: { project: Project }) {
  const [saved, setSaved] = useState<string | null>(project.live_url);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string>(project.live_url ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only show the explainer diagram when the user opens the editor or
  // hasn't set a URL yet — once a URL is saved, the diagram is just
  // noise on every page load.
  const showDiagram = editing || !saved;

  const placeholder = 'https://username.github.io/repo-name/';

  const startEdit = () => {
    setDraft(saved ?? '');
    setError(null);
    setEditing(true);
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const trimmed = draft.trim();
      const resp = await apiClient.put(`/projects/${project.id}`, {
        live_url: trimmed,
      });
      const next: string | null = resp.data?.live_url ?? null;
      setSaved(next && next.length > 0 ? next : null);
      setEditing(false);
    } catch (err) {
      setError(extractDetail(err, 'Failed to save live URL'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="px-5 py-4 border-b border-border bg-muted/30 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Live site URL</h2>
        {!editing && (
          <button
            onClick={startEdit}
            className="text-xs px-3 py-1 rounded border border-border hover:bg-muted transition-colors"
          >
            {saved ? 'Edit' : 'Set'}
          </button>
        )}
      </div>
      <div className="px-5 py-4 flex flex-col gap-3">
        {showDiagram && <GithubPagesDiagram />}
        {!editing && (
          <>
            {saved ? (
              <div className="flex items-center gap-2">
                <code className="flex-1 text-xs bg-muted rounded px-3 py-2 break-all font-mono">
                  {saved}
                </code>
                <a
                  href={saved}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs px-3 py-2 rounded border border-border hover:bg-muted transition-colors"
                >
                  Open ↗
                </a>
              </div>
            ) : (
              <code className="text-xs bg-muted rounded px-3 py-2 break-all font-mono text-muted-foreground">
                Not set — paste your GitHub Pages / custom domain URL here.
              </code>
            )}
            <p className="text-xs text-muted-foreground">
              Where the public live site lives — GitHub Pages, Vercel preview, custom domain. Separate from local preview.
            </p>
          </>
        )}
        {editing && (
          <>
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={placeholder}
              className="w-full text-sm font-mono px-3 py-2 rounded border border-border bg-card focus:outline-none focus:border-blue-500"
            />
            <p className="text-xs text-muted-foreground">
              Leave blank to clear. Must start with http:// or https://.
            </p>
            {error && <p className="text-xs text-destructive">{error}</p>}
            <div className="flex items-center gap-2">
              <button
                onClick={save}
                disabled={busy}
                className="text-xs px-3 py-1.5 rounded bg-primary hover:bg-primary/90 text-primary-foreground border border-border shadow-retro disabled:opacity-50"
              >
                {busy ? 'Saving…' : 'Save'}
              </button>
              <button
                onClick={() => { setEditing(false); setError(null); }}
                disabled={busy}
                className="text-xs px-3 py-1.5 rounded border border-border hover:bg-muted transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ── BuildCommandCard ──────────────────────────────────────────────────────────
// Inline editor for Project.build_command. NULL/empty in the DB means
// "auto-detect at deploy time based on lockfile" — shown to the user as
// "Auto-detect" so they don't have to know about the column being nullable.

function BuildCommandCard({ project }: { project: Project }) {
  const [saved, setSaved] = useState<string | null>(project.build_command);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string>(project.build_command ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const placeholder = 'npm install && npm run build';

  const startEdit = () => {
    setDraft(saved ?? '');
    setError(null);
    setEditing(true);
  };

  const cancel = () => {
    setEditing(false);
    setError(null);
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const trimmed = draft.trim();
      const resp = await apiClient.put(`/projects/${project.id}`, {
        build_command: trimmed,
      });
      const next: string | null = resp.data?.build_command ?? null;
      setSaved(next && next.length > 0 ? next : null);
      setEditing(false);
    } catch (err) {
      setError(extractDetail(err, 'Failed to save build command'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="px-5 py-4 border-b border-border bg-muted/30 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Build Command</h2>
        {!editing && (
          <button
            onClick={startEdit}
            className="text-xs px-3 py-1 rounded border border-border hover:bg-muted transition-colors"
          >
            {saved ? 'Edit' : 'Override'}
          </button>
        )}
      </div>
      <div className="px-5 py-4 flex flex-col gap-3">
        {!editing && (
          <>
            <code className="text-xs bg-muted rounded px-3 py-2 break-all font-mono">
              {saved ?? `Auto-detect (default: ${placeholder})`}
            </code>
            <p className="text-xs text-muted-foreground">
              {saved
                ? 'Custom override. Runs verbatim during every deploy.'
                : 'WatchTower picks an install command (npm / pnpm / yarn / bun) based on the lockfile in your repo, then runs `npm run build`. Set an override to run a different pipeline.'}
            </p>
          </>
        )}
        {editing && (
          <>
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={placeholder}
              className="w-full text-sm font-mono px-3 py-2 rounded border border-border bg-card focus:outline-none focus:border-blue-500"
            />
            <p className="text-xs text-muted-foreground">
              Leave blank to fall back to auto-detect.
            </p>
            {error && <p className="text-xs text-destructive">{error}</p>}
            <div className="flex gap-2">
              <button
                onClick={save}
                disabled={busy}
                className="text-xs px-3 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                {busy ? 'Saving…' : 'Save'}
              </button>
              <button
                onClick={cancel}
                disabled={busy}
                className="text-xs px-3 py-1.5 rounded border border-border hover:bg-muted disabled:opacity-50 transition-colors"
              >
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ── RunAsContainerCard ────────────────────────────────────────────────────────
// Toggle for Project.run_as_container — Phase 1 of autonomous global-deploy.
// When on, deploys wrap the artifact in a Podman container on the remote
// (nginx:alpine for static sites) instead of relying on a pre-existing
// webserver to read the rsync'd files. Off by default to keep existing
// projects on the legacy rsync+reload path.

function RunAsContainerCard({ project }: { project: Project }) {
  const [enabled, setEnabled] = useState<boolean>(project.run_as_container);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A container needs a host port to bind. We block the toggle (rather
  // than silently failing on the next deploy) so the operator fixes the
  // root cause — go set a port on the project first.
  const portMissing = !project.recommended_port;

  const toggle = async () => {
    const next = !enabled;
    setBusy(true);
    setError(null);
    try {
      const resp = await apiClient.put(`/projects/${project.id}`, {
        run_as_container: next,
      });
      setEnabled(Boolean(resp.data?.run_as_container));
    } catch (err) {
      setError(extractDetail(err, 'Failed to update setting'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="px-5 py-4 border-b border-border bg-muted/30 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Run as Container</h2>
        <span className="text-xs uppercase tracking-wide font-semibold text-accent bg-amber-500/15 rounded px-2 py-0.5">
          Phase 1
        </span>
      </div>
      <div className="px-5 py-4 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          {enabled
            ? 'Deploys wrap the artifact in a Podman container on the remote node (nginx:alpine for static sites). The container is health-probed before the deploy is marked Live.'
            : 'Deploys rsync files to the remote and rely on a pre-existing webserver (nginx/systemd) to serve them. Toggle on to have WatchTower run the artifact in a container automatically.'}
        </p>
        {enabled && (
          <p className="text-xs text-muted-foreground">
            Host port: <code className="bg-muted rounded px-1.5 py-0.5 font-mono">{project.recommended_port ?? '—'}</code> → container :80
          </p>
        )}
        {portMissing && !enabled && (
          <p className="text-xs text-accent bg-accent/10 border border-accent/25 rounded px-3 py-2">
            Set a host port on this project before enabling container mode — the container needs a port to bind.
          </p>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}
        <div className="flex items-center gap-3">
          <button
            onClick={toggle}
            disabled={busy || (!enabled && portMissing)}
            className={`text-xs px-3 py-1.5 rounded transition-colors disabled:opacity-50 ${
              enabled
                ? 'border border-border hover:bg-muted'
                : 'bg-blue-600 text-white hover:bg-blue-700'
            }`}
          >
            {busy ? 'Saving…' : enabled ? 'Disable' : 'Enable'}
          </button>
          <span className="text-xs text-muted-foreground">
            {enabled ? 'Enabled' : 'Disabled'}
          </span>
        </div>
      </div>
    </div>
  );
}

// ── AutonomousModeCard ────────────────────────────────────────────────────────
// Phase 4 toggle. Gated on run_as_container — autonomous mode probes the
// Phase 1 container, and without one there's nothing to probe. We block
// the enable button rather than letting the API 400 us back so the
// failure mode shows up before the click, not after.

type AutonomousStatusEntry = {
  project_id: string;
  node_id: string;
  consecutive_failures: number;
  last_probe_at: number;
  last_action_at: number;
  quarantined: boolean;
  quarantined_until: number | null;
};

type AutonomousStatusResponse = {
  enabled: boolean;
  run_as_container: boolean;
  entries: AutonomousStatusEntry[];
};

function AutonomousModeCard({ project }: { project: Project }) {
  const [enabled, setEnabled] = useState<boolean>(project.autonomous_mode);
  const [status, setStatus] = useState<AutonomousStatusResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Phase 4 only makes sense on top of Phase 1.
  const containerOff = !project.run_as_container;

  const loadStatus = async () => {
    try {
      const resp = await apiClient.get<AutonomousStatusResponse>(
        `/projects/${project.id}/autonomous-status`,
      );
      setStatus(resp.data);
    } catch {
      setStatus(null);
    }
  };

  useEffect(() => {
    if (!enabled) return;
    // Poll every 10s while the user has the card open — gives near-live
    // feedback when autonomous mode is doing something. Tab away and
    // the polling pauses (browser throttles setTimeout/setInterval on
    // hidden tabs), so it's not aggressive in practice.
    void loadStatus();
    const handle = window.setInterval(() => { void loadStatus(); }, 10_000);
    return () => window.clearInterval(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, project.id]);

  const toggle = async () => {
    const next = !enabled;
    setBusy(true);
    setError(null);
    try {
      const resp = await apiClient.put(`/projects/${project.id}`, {
        autonomous_mode: next,
      });
      setEnabled(Boolean(resp.data?.autonomous_mode));
    } catch (err) {
      setError(extractDetail(err, 'Failed to update setting'));
    } finally {
      setBusy(false);
    }
  };

  // Surface the worst-state entry (highest failure count, or quarantined)
  // as the headline. Per-node detail lives below.
  const headline = (() => {
    if (!enabled) return null;
    if (!status || status.entries.length === 0) {
      return { tone: 'idle', text: 'No probe data yet — first tick lands within a minute of enabling.' };
    }
    const quarantined = status.entries.find((e) => e.quarantined);
    if (quarantined) return { tone: 'rollback', text: 'Auto-rollback fired — project quarantined while the new build deploys.' };
    const worst = status.entries.reduce((acc, e) =>
      e.consecutive_failures > acc.consecutive_failures ? e : acc, status.entries[0]);
    if (worst.consecutive_failures >= 2) return { tone: 'restarting', text: `Probe failed ${worst.consecutive_failures}× — container restart issued.` };
    if (worst.consecutive_failures === 1) return { tone: 'flaky', text: 'Probe failed once — tolerating as transient.' };
    return { tone: 'healthy', text: 'Healthy. Last probe succeeded.' };
  })();

  const toneClass: Record<string, string> = {
    idle:       'text-foreground/90 bg-muted border-border',
    healthy:    'text-emerald-500 dark:text-emerald-400 bg-emerald-500/15 border-emerald-500/30',
    flaky:      'text-accent bg-accent/10 border-accent/25',
    restarting: 'text-orange-500 dark:text-orange-400 bg-orange-500/10 border-orange-500/30',
    rollback:   'text-destructive bg-destructive/10 border-destructive/30',
  };

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="px-5 py-4 border-b border-border bg-muted/30 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Autonomous Mode</h2>
        <span className="text-xs uppercase tracking-wide font-semibold text-purple-700 bg-purple-100 rounded px-2 py-0.5">
          Phase 4
        </span>
      </div>
      <div className="px-5 py-4 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          {enabled
            ? 'WatchTower probes your container every minute. On a single failure: logs only. On 2 in a row: restarts the container. On 3 in a row: auto-rolls back to the previous LIVE deployment and quarantines the project for 15 minutes.'
            : 'Off. Your deploy stays LIVE until you manually intervene. Enable to have WatchTower watch the container and recover on its own.'}
        </p>

        {containerOff && !enabled && (
          <p className="text-xs text-accent bg-accent/10 border border-accent/25 rounded px-3 py-2">
            Enable “Run as Container” first — autonomous mode probes the Phase 1 container, and there isn't one yet.
          </p>
        )}

        {enabled && headline && (
          <div className={`text-xs rounded px-3 py-2 border ${toneClass[headline.tone]}`}>
            {headline.text}
          </div>
        )}

        {enabled && status && status.entries.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Per-node detail ({status.entries.length})</summary>
            <ul className="mt-2 space-y-1 font-mono text-xs">
              {status.entries.map((e) => (
                <li key={`${e.project_id}:${e.node_id}`} className="flex gap-4">
                  <span className="text-muted-foreground">node {e.node_id.slice(0, 8)}</span>
                  <span>fails: {e.consecutive_failures}</span>
                  {e.quarantined && <span className="text-destructive">quarantined</span>}
                </li>
              ))}
            </ul>
          </details>
        )}

        {error && <p className="text-xs text-destructive">{error}</p>}

        <div className="flex items-center gap-3">
          <button
            onClick={toggle}
            disabled={busy || (!enabled && containerOff)}
            className={`text-xs px-3 py-1.5 rounded transition-colors disabled:opacity-50 ${
              enabled
                ? 'border border-border hover:bg-muted'
                : 'bg-blue-600 text-white hover:bg-blue-700'
            }`}
          >
            {busy ? 'Saving…' : enabled ? 'Disable' : 'Enable'}
          </button>
          <span className="text-xs text-muted-foreground">
            {enabled ? 'Enabled' : 'Disabled'}
          </span>
        </div>
      </div>
    </div>
  );
}

// ── DeploymentsTab ────────────────────────────────────────────────────────────

type Diagnosis = {
  kind:
    | 'port_in_use' | 'missing_env_var' | 'package_not_found'
    | 'build_oom' | 'permission_denied' | 'disk_full'
    | 'git_auth_failed' | 'network_failure' | 'build_timeout'
    | 'tls_failure' | 'registry_transient' | 'runtime_oom'
    | 'unknown';
  cause: string;
  fix: { description: string; command: string | null; auto_applicable: boolean };
  matched_text: string | null;
  extracted: Record<string, string>;
  deployment_id: string;
  deployment_status: string | null;
  build_id: string | null;
  // Set only when kind=unknown AND a log exists to analyze. Lets the
  // SPA show "Ask the agent" with a pre-filled prompt without an
  // extra round-trip.
  agent_prompt?: string;
  agent_route?: string;
};

function DeploymentsTab({ projectId }: { projectId: string }) {
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [loading, setLoading] = useState(true);
  // Map of deployment_id → diagnosis state. Cached per row so re-running
  // diagnose doesn't re-fetch unless the user closes and reopens.
  const [diagnoses, setDiagnoses] = useState<Record<string, { state: 'loading' | 'ready' | 'error'; data?: Diagnosis; error?: string }>>({});

  const load = useCallback(async () => {
    try {
      const r = await apiClient.get(`/projects/${projectId}/deployments`);
      setDeployments(r.data);
    } catch {
      setDeployments([]);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  // Is any deployment still moving? Drives both the poll cadence and the
  // live-duration ticker so an in-flight deploy visibly progresses.
  const hasActive = deployments.some(d => isActiveStatus(d.status));

  // Adaptive polling: 2.5s while a deploy is active (so the row updates
  // in near-real-time), 15s when everything is settled (cheap idle).
  useEffect(() => {
    void load();
    const t = setInterval(load, hasActive ? 2_500 : 15_000);
    return () => clearInterval(t);
  }, [load, hasActive]);

  // Ticking clock so live durations count up between polls. Only runs
  // while something is active — idle tabs don't re-render every second.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasActive) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [hasActive]);

  async function runDiagnose(deploymentId: string) {
    // Toggle off if already open.
    if (diagnoses[deploymentId]) {
      setDiagnoses(prev => {
        const next = { ...prev };
        delete next[deploymentId];
        return next;
      });
      return;
    }
    setDiagnoses(prev => ({ ...prev, [deploymentId]: { state: 'loading' } }));
    try {
      const r = await apiClient.get(`/projects/deployments/${deploymentId}/diagnose`);
      setDiagnoses(prev => ({ ...prev, [deploymentId]: { state: 'ready', data: r.data } }));
    } catch (e) {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Could not diagnose this deployment.';
      setDiagnoses(prev => ({ ...prev, [deploymentId]: { state: 'error', error: msg } }));
    }
  }

  // Per-row in-flight flag so the user can't double-click rollback while
  // the previous request is mid-air. Backend rolls back via a new
  // queued deploy + flips the current LIVE row to ROLLED_BACK, so a
  // refresh after the call gives the user authoritative state.
  const [rolling, setRolling] = useState<Record<string, boolean>>({});

  async function runRollback(deploymentId: string) {
    if (rolling[deploymentId]) return;
    const ok = window.confirm(
      'Roll back to the previous successful deployment?\n\n' +
      'This queues a new deployment that re-deploys the prior commit, ' +
      'and marks the current live deployment as rolled-back.'
    );
    if (!ok) return;
    setRolling(prev => ({ ...prev, [deploymentId]: true }));
    try {
      // Route lives under the deployments router's /api/projects prefix
      // (same as /diagnose and /auto-fix above). Calling /deployments/…
      // directly resolves to /api/deployments/… which 405s.
      await apiClient.post(`/projects/deployments/${deploymentId}/rollback`);
      // Optimistic refresh — the new rolled-back-to deployment shows up
      // at the top of the list, current row flips status. The 10s
      // polling interval would catch this anyway but immediate feedback
      // matters here.
      await load();
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Rollback failed.';
      window.alert(typeof detail === 'string' ? detail : JSON.stringify(detail));
    } finally {
      setRolling(prev => {
        const next = { ...prev };
        delete next[deploymentId];
        return next;
      });
    }
  }

  if (loading) return (
    <div className="flex flex-col gap-2" aria-busy="true">
      <Skeleton.Line className="h-4 w-3/4" />
      <Skeleton.Line className="h-4 w-2/3" />
      <Skeleton.Line className="h-4 w-1/2" />
    </div>
  );
  if (!deployments.length) return <p className="text-sm text-muted-foreground">No deployments yet.</p>;

  return (
    <div className="max-w-4xl rounded-xl border border-border overflow-hidden">
      <table className="w-full text-sm">
        <thead className="bg-muted/50 text-xs uppercase text-muted-foreground">
          <tr>
            <th className="px-4 py-3 text-left">Commit</th>
            <th className="px-4 py-3 text-left">Branch</th>
            <th className="px-4 py-3 text-left">Status</th>
            <th className="px-4 py-3 text-left">Duration</th>
            <th className="px-4 py-3 text-left">Triggered by</th>
            <th className="px-4 py-3 text-left">Started</th>
            <th className="px-4 py-3 text-left"></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {deployments.map(d => {
            const isFailed = d.status?.toLowerCase() === 'failed';
            const isLive = d.status?.toLowerCase() === 'live';
            const isActive = isActiveStatus(d.status);
            const diag = diagnoses[d.id];
            const isRollingBack = Boolean(rolling[d.id]);
            return (
              <Fragment key={d.id}>
                <tr className={`hover:bg-muted/30 transition-colors ${isActive ? 'bg-blue-500/15' : ''}`}>
                  <td className="px-4 py-3">
                    <Link to={`/deployments/${d.id}`} className="font-mono text-destructive hover:underline">
                      {(d.commit_sha || '—').slice(0, 8)}
                    </Link>
                    {d.commit_message && (
                      <div className="text-xs text-muted-foreground truncate max-w-[14rem]" title={d.commit_message}>
                        {d.commit_message}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{d.branch}</td>
                  <td className="px-4 py-3">
                    <span className="inline-flex items-center gap-1.5">
                      {isActive && <span className="w-1.5 h-1.5 rounded-full bg-blue-500 status-pulse" />}
                      <Badge status={d.status} />
                    </span>
                  </td>
                  <td className={`px-4 py-3 text-xs tabular-nums ${isActive ? 'text-blue-600 font-medium' : 'text-muted-foreground'}`}>
                    {fmtDuration(d, now)}
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground truncate max-w-[12rem]" title={triggeredByLabel(d)}>
                    <span className="capitalize">{triggeredByLabel(d)}</span>
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">{fmtDate(d.created_at)}</td>
                  <td className="px-4 py-3 text-right">
                    <div className="inline-flex items-center gap-1.5">
                      {isFailed && (
                        <button
                          onClick={() => void runDiagnose(d.id)}
                          className="text-xs px-2 py-1 rounded border border-border hover:border-accent/50 text-muted-foreground hover:text-foreground transition-colors"
                        >
                          {diag ? 'Hide' : 'Diagnose'}
                        </button>
                      )}
                      {isLive && (
                        <button
                          onClick={() => void runRollback(d.id)}
                          disabled={isRollingBack}
                          title="Roll back to the previous successful deployment"
                          className="text-xs px-2 py-1 rounded border border-amber-300 bg-accent/10 hover:bg-amber-500/15 text-accent transition-colors disabled:opacity-50"
                        >
                          {isRollingBack ? 'Rolling back…' : '↶ Rollback'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
                {diag && (
                  <tr>
                    <td colSpan={7} className="px-4 py-3 bg-muted">
                      <DiagnosisPanel
                        state={diag}
                        deploymentId={d.id}
                        onApplied={(newId) => {
                          // Remove the diagnosis panel for the failed
                          // deploy and force-refresh the list so the
                          // newly-queued deploy shows up at the top.
                          setDiagnoses(prev => {
                            const next = { ...prev };
                            delete next[d.id];
                            return next;
                          });
                          void load();
                          // Audit-friendly client log so a tab pinned
                          // open across multiple auto-fixes still
                          // produces a visible trail.
                          console.log('[WatchTower] auto-fix applied; new deployment', newId);
                        }}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const KIND_LABEL: Record<Diagnosis['kind'], string> = {
  port_in_use: 'Port in use',
  missing_env_var: 'Missing environment variable',
  package_not_found: 'Package not found',
  build_oom: 'Out of memory during build',
  permission_denied: 'Permission denied',
  disk_full: 'Disk full',
  git_auth_failed: 'Git authentication failed',
  network_failure: 'Network / DNS failure',
  build_timeout: 'Build timed out',
  tls_failure: 'TLS / SSL failure',
  registry_transient: 'Registry transient error',
  runtime_oom: 'Out of memory at runtime',
  unknown: 'Unrecognized failure pattern',
};

type DiagnosisPanelProps = {
  state: { state: 'loading' | 'ready' | 'error'; data?: Diagnosis; error?: string };
  deploymentId: string;
  onApplied?: (newDeploymentId: string) => void;
};

function DiagnosisPanel({ state, deploymentId, onApplied }: DiagnosisPanelProps) {
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<{ ok: boolean; msg: string } | null>(null);

  if (state.state === 'loading') {
    return <p className="text-xs text-muted-foreground">Diagnosing failed deployment…</p>;
  }
  if (state.state === 'error') {
    return <p className="text-xs text-destructive">{state.error}</p>;
  }
  const d = state.data!;
  const isUnknown = d.kind === 'unknown';

  const applyFix = async () => {
    setApplying(true);
    setApplyResult(null);
    try {
      const r = await apiClient.post(`/projects/deployments/${deploymentId}/auto-fix`);
      const newId = r.data?.new_deployment_id as string | undefined;
      const newPort = r.data?.details?.new_port;
      setApplyResult({
        ok: true,
        msg: newPort
          ? `Queued new deployment on port ${newPort}.`
          : 'Queued new deployment.',
      });
      if (newId && onApplied) {
        // Brief delay so the user sees the success message before the
        // panel disappears on refresh.
        setTimeout(() => onApplied(newId), 1200);
      }
    } catch (e) {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
        ?? 'Could not apply the fix.';
      setApplyResult({ ok: false, msg });
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className={`text-xs px-2 py-0.5 rounded-full border font-medium ${
          isUnknown
            ? 'border-border bg-muted text-foreground/90'
            : 'border-amber-300 bg-accent/10 text-accent'
        }`}>
          {KIND_LABEL[d.kind]}
        </span>
        {d.fix.auto_applicable && (
          <span className="text-xs px-2 py-0.5 rounded-full border font-medium border-emerald-300 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400">
            Auto-fixable
          </span>
        )}
      </div>

      <p className="text-xs text-foreground">{d.cause}</p>

      <div className="rounded border border-border bg-card p-3 space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Suggested fix</p>
        <p className="text-xs text-foreground">{d.fix.description}</p>
        {d.fix.command && (
          <code className="block text-xs font-mono bg-muted rounded px-2 py-1 text-foreground/90">
            {d.fix.command}
          </code>
        )}
        {d.fix.auto_applicable && (
          <div className="flex items-center gap-2 pt-1">
            <button
              onClick={() => void applyFix()}
              disabled={applying}
              className="text-xs px-3 py-1 rounded border border-border bg-emerald-600 hover:bg-emerald-700 text-white font-semibold shadow-retro disabled:opacity-60"
              title="Apply the suggested fix and trigger a fresh deployment"
            >
              {applying ? 'Applying…' : 'Apply fix'}
            </button>
            {applyResult && (
              <span className={`text-xs ${applyResult.ok ? 'text-emerald-500 dark:text-emerald-400' : 'text-destructive'}`}>
                {applyResult.msg}
              </span>
            )}
          </div>
        )}
      </div>

      {d.matched_text && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Matched log line</summary>
          <pre className="mt-1 px-2 py-1 bg-muted rounded font-mono text-xs text-foreground/90 whitespace-pre-wrap">
            {d.matched_text}
          </pre>
        </details>
      )}

      {isUnknown && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            No automatic pattern matched this failure.
            {d.agent_prompt && ' With an LLM connected (Settings → AI & Autonomy), WatchTower analyzes failures like this automatically — or copy the prompt for any AI assistant.'}
          </p>
          {d.agent_prompt && (
            <button
              onClick={async () => {
                // Copy the pre-filled diagnosis prompt so the user can
                // paste it into any assistant, then land on the AI &
                // Autonomy card where the LLM connection (and the
                // self-heal intervention queue) lives.
                try { await navigator.clipboard.writeText(d.agent_prompt!); }
                catch { /* clipboard blocked — user can re-copy from log */ }
                window.location.assign('/settings');
              }}
              className="text-xs px-3 py-1 rounded border border-border bg-card hover:bg-muted text-foreground font-semibold shadow-retro"
              title="Copy the diagnosis prompt and open AI & Autonomy settings"
            >
              Copy prompt & open AI settings →
            </button>
          )}
          {!d.agent_prompt && (
            <p className="text-xs text-muted-foreground">
              Open the Build Logs tab to investigate manually.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ── BuildLogsTab ──────────────────────────────────────────────────────────────

function BuildLogsTab({ projectId }: { projectId: string }) {
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [selectedDeploymentId, setSelectedDeploymentId] = useState<string>('');
  const [builds, setBuilds] = useState<Build[]>([]);
  const [selectedBuild, setSelectedBuild] = useState<Build | null>(null);
  const [liveLog, setLiveLog] = useState<string>('');
  const logsRef = useRef<HTMLPreElement>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    apiClient.get(`/projects/${projectId}/deployments`)
      .then(r => {
        setDeployments(r.data);
        if (r.data.length > 0) setSelectedDeploymentId(r.data[0].id);
      })
      .catch(() => {});
  }, [projectId]);

  useEffect(() => {
    if (!selectedDeploymentId) return;
    apiClient.get(`/deployments/${selectedDeploymentId}/builds`)
      .then(r => {
        setBuilds(r.data);
        if (r.data.length > 0) setSelectedBuild(r.data[0]);
      })
      .catch(() => setBuilds([]));
  }, [selectedDeploymentId]);

  useEffect(() => {
    if (!selectedBuild) return;
    setLiveLog(selectedBuild.build_output ?? '');

    if (selectedBuild.status !== 'running') return;

    // Reconnect with exponential backoff up to ~32s. The previous code
    // had ws.onclose = () => {} which silently froze the log viewer
    // whenever the backend restarted mid-build. Now the stream resumes
    // automatically; the user only notices the brief pause.
    let cancelled = false;
    let attempt = 0;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const buildId = selectedBuild.id;

    const open = () => {
      if (cancelled) return;
      const wsUrl = `${window.location.origin.replace('http', 'ws')}/api/ws/builds/${buildId}/logs`;
      const ws = new WebSocket(wsUrl);
      socket = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        attempt = 0;  // reset backoff on a successful connect
      };
      ws.onmessage = (e) => {
        setLiveLog(prev => prev + e.data);
        if (logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight;
      };
      ws.onclose = () => {
        if (cancelled) return;
        const delay = Math.min(1000 * 2 ** attempt, 32000);
        attempt += 1;
        retryTimer = setTimeout(open, delay);
      };
      ws.onerror = () => {
        // Force the browser to fire onclose so reconnect logic runs.
        try { ws.close(); } catch { /* ignore */ }
      };
    };

    open();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (socket) {
        socket.onclose = null;
        socket.onerror = null;
        try { socket.close(); } catch { /* ignore */ }
      }
    };
  }, [selectedBuild]);

  // Auto-scroll on log update
  useEffect(() => {
    if (logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight;
  }, [liveLog]);

  return (
    <div className="flex flex-col gap-4 max-w-4xl">
      <div className="flex gap-3 flex-wrap">
        <div className="flex flex-col gap-1">
          <label className="text-xs text-muted-foreground">Deployment</label>
          <select
            value={selectedDeploymentId}
            onChange={e => setSelectedDeploymentId(e.target.value)}
            className="text-sm border border-border rounded-lg px-3 py-2 bg-card focus:outline-none focus:ring-2 focus:ring-accent/50"
          >
            {deployments.map(d => (
              <option key={d.id} value={d.id}>
                {(d.commit_sha || '').slice(0, 8)} — {d.branch} ({d.status})
              </option>
            ))}
          </select>
        </div>
        {builds.length > 1 && (
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Build</label>
            <select
              value={selectedBuild?.id ?? ''}
              onChange={e => setSelectedBuild(builds.find(b => b.id === e.target.value) ?? null)}
              className="text-sm border border-border rounded-lg px-3 py-2 bg-card focus:outline-none focus:ring-2 focus:ring-accent/50"
            >
              {builds.map(b => (
                <option key={b.id} value={b.id}>{fmtDate(b.started_at)} ({b.status})</option>
              ))}
            </select>
          </div>
        )}
      </div>

      {selectedBuild ? (
        <div className="relative">
          {selectedBuild.status === 'running' && (
            <div className="absolute top-3 right-3 flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-blue-500 status-pulse" />
              <span className="text-xs text-blue-600">Live</span>
            </div>
          )}
          <pre
            ref={logsRef}
            className="bg-slate-950 text-slate-100 rounded-xl p-5 text-xs font-mono overflow-auto max-h-[60vh] leading-relaxed whitespace-pre-wrap"
          >
            {liveLog || 'No output yet.'}
          </pre>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Select a deployment to view logs.</p>
      )}
    </div>
  );
}

// ── EnvVarsTab ────────────────────────────────────────────────────────────────

function EnvVarsTab({ projectId }: { projectId: string }) {
  const [vars, setVars] = useState<EnvVar[]>([]);
  const [loading, setLoading] = useState(true);
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newEnv, setNewEnv] = useState('production');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiClient.get(`/projects/${projectId}/env`);
      setVars(r.data);
    } catch {
      setVars([]);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { void load(); }, [load]);

  async function addVar() {
    if (!newKey.trim() || !newValue) return;
    setSaving(true);
    setError(null);
    try {
      await apiClient.post(`/projects/${projectId}/env`, {
        key: newKey.trim(),
        value: newValue,
        environment: newEnv,
      });
      setNewKey('');
      setNewValue('');
      await load();
    } catch (e: any) {
      setError(e?.response?.data?.detail ?? 'Failed to save');
    } finally {
      setSaving(false);
    }
  }

  async function deleteVar(varId: string) {
    if (!confirm('Delete this environment variable?')) return;
    try {
      await apiClient.delete(`/projects/${projectId}/env/${varId}`);
      await load();
    } catch {
      setError('Failed to delete');
    }
  }

  if (loading) return (
    <div className="flex flex-col gap-2" aria-busy="true">
      <Skeleton.Line className="h-4 w-3/4" />
      <Skeleton.Line className="h-4 w-2/3" />
      <Skeleton.Line className="h-4 w-1/2" />
    </div>
  );

  return (
    <div className="max-w-3xl flex flex-col gap-6">
      {/* Add form */}
      <div className="rounded-xl border border-border bg-card p-5">
        <h3 className="text-sm font-semibold mb-4">Add Variable</h3>
        {error && <p className="text-xs text-destructive mb-3">{error}</p>}
        <div className="flex gap-2 flex-wrap">
          <input
            value={newKey}
            onChange={e => setNewKey(e.target.value)}
            placeholder="KEY"
            className="flex-1 min-w-[140px] border border-border rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-accent/50 bg-background"
          />
          <input
            type="password"
            value={newValue}
            onChange={e => setNewValue(e.target.value)}
            placeholder="VALUE"
            className="flex-1 min-w-[200px] border border-border rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-accent/50 bg-background"
          />
          <select
            value={newEnv}
            onChange={e => setNewEnv(e.target.value)}
            className="border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 bg-card"
          >
            <option value="production">Production</option>
            <option value="staging">Staging</option>
            <option value="development">Development</option>
          </select>
          <button
            onClick={addVar}
            disabled={saving || !newKey.trim()}
            className="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium disabled:opacity-50 transition-colors"
          >
            {saving ? 'Saving…' : 'Add'}
          </button>
        </div>
      </div>

      {/* Table */}
      {vars.length === 0 ? (
        <p className="text-sm text-muted-foreground">No environment variables yet.</p>
      ) : (
        <div className="rounded-xl border border-border overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-3 text-left">Key</th>
                <th className="px-4 py-3 text-left">Value</th>
                <th className="px-4 py-3 text-left">Environment</th>
                <th className="px-4 py-3 text-left"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {vars.map(v => (
                <tr key={v.id} className="hover:bg-muted/30 transition-colors">
                  <td className="px-4 py-3 font-mono">{v.key}</td>
                  <td className="px-4 py-3 font-mono text-xs text-muted-foreground">{v.value}</td>
                  <td className="px-4 py-3 text-xs capitalize">{v.environment}</td>
                  <td className="px-4 py-3 text-right">
                    <button
                      onClick={() => deleteVar(v.id)}
                      className="text-xs text-destructive hover:text-destructive hover:underline"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── WebhooksTab ───────────────────────────────────────────────────────────────

function WebhooksTab({ projectId }: { projectId: string }) {
  const [hooks, setHooks] = useState<Webhook[]>([]);
  const [loading, setLoading] = useState(true);
  const [url, setUrl] = useState('');
  const [provider, setProvider] = useState('slack');
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showGuide, setShowGuide] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; detail?: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiClient.get(`/projects/${projectId}/webhooks`);
      setHooks(r.data);
    } catch {
      setHooks([]);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { void load(); }, [load]);

  async function addHook() {
    if (!url.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await apiClient.post(`/projects/${projectId}/webhooks`, { url: url.trim(), provider, label: label || undefined });
      setUrl('');
      setLabel('');
      setTestResult(null);
      await load();
    } catch (e: any) {
      setError(e?.response?.data?.detail ?? 'Failed to add webhook');
    } finally {
      setSaving(false);
    }
  }

  async function testHook() {
    if (!url.trim()) return;
    setTesting(true);
    setTestResult(null);
    try {
      const r = await apiClient.post<{ ok: boolean; status_code?: number; detail?: string }>(
        `/projects/${projectId}/webhooks/test`,
        { url: url.trim(), provider, label: label || undefined },
      );
      setTestResult({ ok: r.data.ok, detail: r.data.detail });
    } catch (e: any) {
      setTestResult({ ok: false, detail: e?.response?.data?.detail ?? 'Test request failed' });
    } finally {
      setTesting(false);
    }
  }

  async function deleteHook(hookId: string) {
    if (!confirm('Remove this webhook?')) return;
    try {
      await apiClient.delete(`/projects/${projectId}/webhooks/${hookId}`);
      await load();
    } catch {
      setError('Failed to remove webhook');
    }
  }

  if (loading) return (
    <div className="flex flex-col gap-2" aria-busy="true">
      <Skeleton.Line className="h-4 w-3/4" />
      <Skeleton.Line className="h-4 w-2/3" />
      <Skeleton.Line className="h-4 w-1/2" />
    </div>
  );

  return (
    <div className="max-w-3xl flex flex-col gap-6">
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-start justify-between gap-3 mb-1">
          <h3 className="text-sm font-semibold">Add Notification Webhook</h3>
          <button
            type="button"
            onClick={() => setShowGuide((v) => !v)}
            className="text-xs text-blue-500 dark:text-blue-400 hover:underline whitespace-nowrap"
          >
            {showGuide ? 'Hide setup guide' : 'How do I get a webhook URL?'}
          </button>
        </div>
        <p className="text-xs text-muted-foreground mb-4">
          Receive deploy success / failure notifications in Slack, Discord, or ntfy.
        </p>

        {showGuide && provider === 'slack' && (
          <div className="rounded-lg border border-accent/25 bg-accent/10 p-3 mb-4 text-xs text-accent space-y-2">
            <p className="font-semibold">Slack Incoming Webhook setup (~2 min):</p>
            <ol className="list-decimal pl-5 space-y-1">
              <li>Go to <a href="https://api.slack.com/apps" target="_blank" rel="noopener noreferrer" className="underline font-mono">api.slack.com/apps</a> → <strong>Create New App</strong> → <strong>From scratch</strong>.</li>
              <li>Name it "WatchTower" (or whatever) and pick the workspace.</li>
              <li>In the app, go to <strong>Incoming Webhooks</strong> → toggle <strong>On</strong> → click <strong>Add New Webhook to Workspace</strong>.</li>
              <li>Pick the channel to post to. Slack returns a URL starting with <code className="font-mono">https://hooks.slack.com/services/…</code> — copy it.</li>
              <li>Paste it below + click <strong>Test</strong> to verify, then <strong>Add</strong>.</li>
            </ol>
          </div>
        )}
        {showGuide && provider === 'discord' && (
          <div className="rounded-lg border border-indigo-500/30 bg-indigo-50 p-3 mb-4 text-xs text-indigo-900 space-y-2">
            <p className="font-semibold">Discord Webhook setup (~30 s):</p>
            <ol className="list-decimal pl-5 space-y-1">
              <li>Right-click the channel in Discord → <strong>Edit Channel</strong> → <strong>Integrations</strong> → <strong>Webhooks</strong> → <strong>New Webhook</strong>.</li>
              <li>Click <strong>Copy Webhook URL</strong> (starts with <code className="font-mono">https://discord.com/api/webhooks/…</code>).</li>
              <li>Paste it below + click <strong>Test</strong> to verify, then <strong>Add</strong>.</li>
            </ol>
          </div>
        )}
        {showGuide && provider === 'ntfy' && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/15 p-3 mb-4 text-xs text-emerald-600 dark:text-emerald-400 space-y-2">
            <p className="font-semibold">ntfy setup (~30 s, no account needed):</p>
            <ol className="list-decimal pl-5 space-y-1">
              <li>Install the <a href="https://ntfy.sh/" target="_blank" rel="noopener noreferrer" className="underline font-mono">ntfy</a> app (iOS/Android/desktop), or self-host your own server.</li>
              <li>Subscribe to a topic — any name you like, e.g. <code className="font-mono">watchtower-alerts</code>. Pick something hard to guess: anyone who knows a public topic name can read it.</li>
              <li>Paste the topic URL below (<code className="font-mono">https://ntfy.sh/watchtower-alerts</code>, or <code className="font-mono">https://ntfy.your-domain.com/…</code> if self-hosted), click <strong>Test</strong>, then <strong>Add</strong>.</li>
            </ol>
          </div>
        )}

        {error && <p className="text-xs text-destructive mb-3">{error}</p>}
        {testResult && (
          <div
            className={`rounded-md border p-2.5 mb-3 text-xs ${
              testResult.ok
                ? 'border-emerald-300 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                : 'border-destructive/40 bg-destructive/10 text-destructive'
            }`}
          >
            {testResult.ok
              ? `Test message delivered. Check ${provider === 'ntfy' ? 'your ntfy topic' : `the ${provider} channel`} — you should see "🦉 Test message from WatchTower".`
              : (testResult.detail || 'Test failed.')}
          </div>
        )}

        <div className="flex gap-2 flex-wrap">
          <select
            value={provider}
            onChange={e => { setProvider(e.target.value); setTestResult(null); }}
            className="border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 bg-card"
          >
            <option value="slack">Slack</option>
            <option value="discord">Discord</option>
            <option value="ntfy">ntfy</option>
          </select>
          <input
            value={url}
            onChange={e => { setUrl(e.target.value); setTestResult(null); }}
            placeholder={provider === 'slack' ? 'https://hooks.slack.com/services/…' : provider === 'discord' ? 'https://discord.com/api/webhooks/…' : 'https://ntfy.sh/your-topic'}
            className="flex-1 min-w-[280px] border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 bg-background font-mono text-sm"
          />
          <input
            value={label}
            onChange={e => setLabel(e.target.value)}
            placeholder="Label (optional)"
            className="w-36 border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 bg-background"
          />
          <button
            onClick={testHook}
            disabled={testing || saving || !url.trim()}
            className="px-3 py-2 rounded-lg border border-border text-foreground/90 hover:bg-muted text-sm disabled:opacity-50"
            title="Send a synthetic test message to verify the webhook URL works before saving"
          >
            {testing ? 'Testing…' : 'Test'}
          </button>
          <button
            onClick={addHook}
            disabled={saving || testing || !url.trim()}
            className="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium disabled:opacity-50 transition-colors"
          >
            {saving ? 'Saving…' : 'Add'}
          </button>
        </div>
      </div>

      {hooks.length === 0 ? (
        <p className="text-sm text-muted-foreground">No notification webhooks yet.</p>
      ) : (
        <div className="rounded-xl border border-border overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-3 text-left">Provider</th>
                <th className="px-4 py-3 text-left">Label</th>
                <th className="px-4 py-3 text-left">URL</th>
                <th className="px-4 py-3 text-left"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {hooks.map(h => (
                <tr key={h.id} className="hover:bg-muted/30 transition-colors">
                  <td className="px-4 py-3 capitalize font-medium">{h.provider}</td>
                  <td className="px-4 py-3 text-xs">{h.label ?? '—'}</td>
                  <td className="px-4 py-3 text-xs text-muted-foreground truncate max-w-[280px] font-mono">{h.url}</td>
                  <td className="px-4 py-3 text-right">
                    <button
                      onClick={() => deleteHook(h.id)}
                      className="text-xs text-destructive hover:text-destructive hover:underline"
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── RelatedTab ────────────────────────────────────────────────────────────────

function RelatedTab({ projectId }: { projectId: string }) {
  // Server state via React Query — fetch, cache, invalidate are owned here.
  const relationsQ = useProjectRelations(projectId);
  const projectsQ = useProjects();
  const addMutation = useAddRelation(projectId);
  const removeMutation = useRemoveRelation(projectId);
  const runMutation = useRunWithRelated(projectId);

  // Form state stays as local useState — that's a UI concern, not a server one.
  const [chosenId, setChosenId] = useState('');
  const [order, setOrder] = useState(0);
  const [note, setNote] = useState('');

  const relations = relationsQ.data ?? [];
  const allProjects = projectsQ.data ?? [];
  const loading = relationsQ.isLoading || projectsQ.isLoading;
  const runResults = runMutation.data?.results ?? null;

  // Surface the most recent error from any mutation or query.
  const error =
    addMutation.error ? extractDetail(addMutation.error, 'Failed to add relation') :
    removeMutation.error ? 'Failed to remove relation' :
    runMutation.error ? extractDetail(runMutation.error, 'Failed to start bundle') :
    relationsQ.error || projectsQ.error ? 'Failed to load related projects' :
    null;

  // Eligible: every other project, minus ones already linked.
  const linked = new Set(relations.map(r => r.related_project_id));
  const candidates = allProjects.filter(p => p.id !== projectId && !linked.has(p.id));

  async function add() {
    if (!chosenId) return;
    await addMutation.mutateAsync({
      related_project_id: chosenId,
      order_index: order,
      note: note.trim() || undefined,
    }).then(() => {
      setChosenId('');
      setOrder(0);
      setNote('');
    }).catch(() => { /* error surfaces via addMutation.error */ });
  }

  async function remove(relatedId: string) {
    if (!confirm('Remove this related project?')) return;
    await removeMutation.mutateAsync(relatedId).catch(() => { /* surfaces via .error */ });
  }

  async function runBundle() {
    await runMutation.mutateAsync().catch(() => { /* surfaces via .error */ });
  }

  const saving = addMutation.isPending;
  const running = runMutation.isPending;

  if (loading) return (
    <div className="flex flex-col gap-2" aria-busy="true">
      <Skeleton.Line className="h-4 w-3/4" />
      <Skeleton.Line className="h-4 w-2/3" />
      <Skeleton.Line className="h-4 w-1/2" />
    </div>
  );

  return (
    <div className="max-w-3xl flex flex-col gap-6">
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-start justify-between gap-3 mb-1">
          <div>
            <h3 className="text-sm font-semibold">Related Applications</h3>
            <p className="text-xs text-muted-foreground mt-1">
              Other projects that should be deployed when you run this one. Lower order runs first; this project runs last.
            </p>
          </div>
          <button
            onClick={runBundle}
            disabled={running}
            className="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            {running ? 'Queueing…' : 'Run with Related'}
          </button>
        </div>
        {error && <p className="text-xs text-destructive mt-3">{error}</p>}

        {runResults && (
          <div className="mt-4 rounded-lg border border-border overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-muted/40 text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left">Project</th>
                  <th className="px-3 py-2 text-left">Status</th>
                  <th className="px-3 py-2 text-left">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {runResults.map(r => (
                  <tr key={r.project_id}>
                    <td className="px-3 py-2 font-medium">{r.project_name}</td>
                    <td className="px-3 py-2">
                      <span className={
                        r.status === 'queued' ? 'text-emerald-500 dark:text-emerald-400' :
                        r.status === 'error'  ? 'text-destructive' :
                                                'text-accent'
                      }>
                        {r.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{r.detail ?? (r.deployment_id ? r.deployment_id.slice(0, 8) : '—')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-border bg-card p-5">
        <h3 className="text-sm font-semibold mb-4">Add Related Project</h3>
        {candidates.length === 0 ? (
          <p className="text-xs text-muted-foreground">No other projects available to link.</p>
        ) : (
          <div className="flex gap-2 flex-wrap">
            <select
              value={chosenId}
              onChange={e => setChosenId(e.target.value)}
              className="flex-1 min-w-[220px] border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 bg-card"
            >
              <option value="">Choose a project…</option>
              {candidates.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <input
              type="number"
              value={order}
              onChange={e => setOrder(parseInt(e.target.value || '0', 10))}
              placeholder="Order"
              className="w-24 border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 bg-background"
              title="Lower = runs first"
            />
            <input
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="Note (optional)"
              className="flex-1 min-w-[180px] border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 bg-background"
            />
            <button
              onClick={add}
              disabled={saving || !chosenId}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium disabled:opacity-50 transition-colors"
            >
              {saving ? 'Saving…' : 'Add'}
            </button>
          </div>
        )}
      </div>

      {relations.length === 0 ? (
        <p className="text-sm text-muted-foreground">No related projects yet.</p>
      ) : (
        <div className="rounded-xl border border-border overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-3 text-left w-16">Order</th>
                <th className="px-4 py-3 text-left">Project</th>
                <th className="px-4 py-3 text-left">Branch</th>
                <th className="px-4 py-3 text-left">Note</th>
                <th className="px-4 py-3 text-left"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {relations.map(r => (
                <tr key={r.id} className="hover:bg-muted/30 transition-colors">
                  <td className="px-4 py-3 font-mono text-xs">{r.order_index}</td>
                  <td className="px-4 py-3 font-medium">
                    <Link to={`/projects/${r.related_project_id}`} className="hover:underline">
                      {r.related_project_name ?? r.related_project_id.slice(0, 8)}
                    </Link>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{r.related_project_branch ?? '—'}</td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">{r.note ?? '—'}</td>
                  <td className="px-4 py-3 text-right">
                    <button
                      onClick={() => remove(r.related_project_id)}
                      className="text-xs text-destructive hover:text-destructive hover:underline"
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── DomainsTab ─────────────────────────────────────────────────────────────
// Manages CustomDomain rows for the project. Phase 2 of the Cloudflare
// integration is wired here: per-domain "Sync DNS to Cloudflare" so the
// A record gets created/updated automatically. Operators must have at
// least one CloudflareCredential (Integrations page) for the sync UI
// to appear.

type CustomDomain = {
  id: string;
  project_id: string;
  domain: string;
  is_primary: boolean;
  tls_enabled: boolean;
  letsencrypt_validated: boolean;
  cloudflare_credential_id: string | null;
  cloudflare_zone_id: string | null;
  cloudflare_record_id: string | null;
  cloudflare_target_ip: string | null;
  cloudflare_synced_at: string | null;
  cloudflare_proxied?: boolean;
};

type CdnAnalytics = {
  domain: string;
  proxied: boolean;
  since: string | null;
  until: string | null;
  total_requests: number;
  cached_requests: number;
  total_bytes: number;
  cached_bytes: number;
  cache_hit_ratio: number;
  bytes_saved: number;
  note: string | null;
};

// Human-readable bytes — the CDN "bytes saved off your uplink" number is the
// payoff metric, so it needs to read as "11.3 GB", not "11280000000".
function _fmtBytes(n: number): string {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

type CfCredential = {
  id: string;
  label: string | null;
  account_name: string | null;
};

function DomainsTab({ projectId }: { projectId: string }) {
  const [domains, setDomains] = useState<CustomDomain[] | null>(null);
  const [creds, setCreds] = useState<CfCredential[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [newDomain, setNewDomain] = useState('');
  const [adding, setAdding] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const [domResp, credResp] = await Promise.all([
        apiClient.get<CustomDomain[]>(`/projects/${projectId}/domains`),
        apiClient.get<CfCredential[]>('/integrations/cloudflare'),
      ]);
      setDomains(domResp.data);
      setCreds(credResp.data);
    } catch (e) {
      setError(extractDetail(e, 'Could not load domains'));
    }
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [projectId]);

  const addDomain = async () => {
    const d = newDomain.trim().toLowerCase();
    if (!d) return;
    setAdding(true);
    setError(null);
    try {
      await apiClient.post(`/projects/${projectId}/domains`, { domain: d });
      setNewDomain('');
      void load();
    } catch (e) {
      setError(extractDetail(e, 'Could not add domain'));
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">{error}</div>
      )}

      <section className="rounded-xl border border-border bg-card p-4 space-y-3">
        <h2 className="text-sm font-semibold text-foreground">Add a domain</h2>
        <p className="text-xs text-muted-foreground">
          Adding a domain here records it on the project. Automatic DNS sync to Cloudflare requires a Cloudflare API token configured under{' '}
          <a href="/integrations" className="underline hover:text-foreground/90">Integrations → Cloudflare</a>.
          Without it, you'll still need to point the DNS record at this server manually.
        </p>
        {creds && creds.length === 0 && (
          <div className="flex items-start gap-2 rounded-md border border-accent/25 bg-accent/10 px-2.5 py-2 text-xs text-accent">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="mt-0.5 shrink-0">
              <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            <div>
              <strong>Cloudflare not connected.</strong> You can still add a domain, but DNS won't auto-update.{' '}
              <a href="/integrations" className="underline hover:text-accent">Connect Cloudflare →</a>
            </div>
          </div>
        )}
        <div className="flex gap-2">
          <input
            type="text"
            value={newDomain}
            onChange={(e) => setNewDomain(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void addDomain()}
            placeholder="app.example.com"
            className="flex-1 rounded-md border border-border px-3 py-2 text-sm focus:border-border focus:ring-1 focus:ring-slate-800 outline-none"
          />
          <button
            type="button"
            onClick={() => void addDomain()}
            disabled={adding || !newDomain.trim()}
            className="px-3 py-1.5 rounded-md bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium"
          >
            {adding ? 'Adding…' : 'Add'}
          </button>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card">
        <header className="px-4 py-3 border-b border-border">
          <h2 className="text-sm font-semibold text-foreground">Domains</h2>
        </header>
        {!domains ? (
          <div className="px-4 py-3">
            <Skeleton.Line className="h-3 w-32" />
          </div>
        ) : domains.length === 0 ? (
          <p className="px-4 py-3 text-xs text-muted-foreground">No domains yet. Add one above.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {domains.map((d) => (
              <DomainRow
                key={d.id}
                domain={d}
                creds={creds}
                projectId={projectId}
                onChanged={() => void load()}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function DomainRow({
  domain,
  creds,
  projectId,
  onChanged,
}: {
  domain: CustomDomain;
  creds: CfCredential[];
  projectId: string;
  onChanged: () => void;
}) {
  const [showSync, setShowSync] = useState(false);
  const [credId, setCredId] = useState<string>(domain.cloudflare_credential_id ?? creds[0]?.id ?? '');
  const [targetIp, setTargetIp] = useState<string>(domain.cloudflare_target_ip ?? '');
  // Default the CDN on for a fresh sync — proxying through Cloudflare is the
  // whole point of "host from your own PC" (edge cache + TLS + DDoS). An
  // already-synced domain keeps whatever it had.
  const [proxied, setProxied] = useState<boolean>(domain.cloudflare_proxied ?? true);
  const [busy, setBusy] = useState(false);
  const [purgeMsg, setPurgeMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<CdnAnalytics | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [statsBusy, setStatsBusy] = useState(false);

  const synced = Boolean(domain.cloudflare_record_id);
  const isProxied = Boolean(domain.cloudflare_proxied);

  const loadStats = async () => {
    if (statsOpen) { setStatsOpen(false); return; }
    setStatsOpen(true);
    if (stats) return;  // cached from a prior open
    setStatsBusy(true);
    try {
      const r = await apiClient.get(`/integrations/cloudflare/projects/${projectId}/domains/${domain.id}/analytics`);
      setStats(r.data as CdnAnalytics);
    } catch (e) {
      setError(extractDetail(e, 'Could not load CDN analytics'));
      setStatsOpen(false);
    } finally {
      setStatsBusy(false);
    }
  };

  const sync = async () => {
    if (!credId || !targetIp.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await apiClient.post(`/integrations/cloudflare/projects/${projectId}/domains/${domain.id}/sync`, {
        credential_id: credId,
        target_ip: targetIp.trim(),
        proxied,
      });
      setShowSync(false);
      onChanged();
    } catch (e) {
      setError(extractDetail(e, 'Sync failed'));
    } finally {
      setBusy(false);
    }
  };

  const purge = async () => {
    setBusy(true);
    setError(null);
    setPurgeMsg(null);
    try {
      const r = await apiClient.post(`/integrations/cloudflare/projects/${projectId}/domains/${domain.id}/purge-cache`);
      setPurgeMsg(r.data?.detail || 'Edge cache purged.');
    } catch (e) {
      setError(extractDetail(e, 'Purge failed'));
    } finally {
      setBusy(false);
    }
  };

  const unsync = async () => {
    if (!confirm('Remove the Cloudflare A record for this domain?')) return;
    setBusy(true);
    setError(null);
    try {
      await apiClient.post(`/integrations/cloudflare/projects/${projectId}/domains/${domain.id}/unsync`);
      onChanged();
    } catch (e) {
      setError(extractDetail(e, 'Unsync failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{domain.domain}</p>
          <p className="text-xs text-muted-foreground">
            {synced ? (
              <>
                ✓ Cloudflare DNS → <code className="font-mono">{domain.cloudflare_target_ip}</code>
                {' · '}
                {isProxied
                  ? <span className="text-orange-600 font-medium">CDN on (proxied)</span>
                  : <span className="text-muted-foreground">DNS-only</span>}
                {domain.cloudflare_synced_at && <> · synced {new Date(domain.cloudflare_synced_at).toLocaleString()}</>}
              </>
            ) : (
              creds.length > 0 ? 'DNS not managed by WatchTower.' : 'Connect Cloudflare in Integrations to manage DNS automatically.'
            )}
            {purgeMsg && <> · <span className="text-emerald-600">{purgeMsg}</span></>}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {creds.length > 0 && !showSync && !synced && (
            <button
              type="button"
              onClick={() => setShowSync(true)}
              className="text-xs px-2 py-1 rounded bg-orange-600 hover:bg-orange-700 text-white font-medium"
            >
              Sync to Cloudflare
            </button>
          )}
          {synced && isProxied && (
            <button
              type="button"
              onClick={() => void loadStats()}
              disabled={statsBusy}
              title="See how much traffic Cloudflare's edge served instead of this machine"
              className="text-xs px-2 py-1 rounded border border-border text-foreground/90 hover:bg-muted disabled:opacity-50 font-medium"
            >
              {statsBusy ? 'Loading…' : statsOpen ? 'Hide CDN stats' : 'CDN stats'}
            </button>
          )}
          {synced && isProxied && (
            <button
              type="button"
              onClick={() => void purge()}
              disabled={busy}
              title="Clear Cloudflare's edge cache so visitors see the latest deploy immediately"
              className="text-xs px-2 py-1 rounded border border-orange-500/30 text-orange-500 dark:text-orange-400 hover:bg-orange-500/10 disabled:opacity-50 font-medium"
            >
              {busy ? 'Purging…' : 'Purge cache'}
            </button>
          )}
          {synced && (
            <button
              type="button"
              onClick={() => void unsync()}
              disabled={busy}
              className="text-xs text-destructive hover:text-destructive underline underline-offset-2 disabled:opacity-50"
            >
              Remove from CF
            </button>
          )}
        </div>
      </div>

      {showSync && (
        <div className="mt-3 rounded-md border border-orange-500/30 bg-orange-500/10 p-3 space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="block text-xs text-foreground/90">
              Cloudflare account
              <select
                value={credId}
                onChange={(e) => setCredId(e.target.value)}
                className="mt-1 w-full rounded border border-border bg-card px-2 py-1 text-xs"
              >
                {creds.map((c) => (
                  <option key={c.id} value={c.id}>{c.label || c.account_name || 'Cloudflare'}</option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-foreground/90">
              Target IP (A record)
              <input
                type="text"
                value={targetIp}
                onChange={(e) => setTargetIp(e.target.value)}
                placeholder="203.0.113.10"
                className="mt-1 w-full rounded border border-border bg-card px-2 py-1 text-xs font-mono"
              />
            </label>
          </div>
          <label className="flex items-start gap-2 text-xs text-foreground/90">
            <input
              type="checkbox"
              checked={proxied}
              onChange={(e) => setProxied(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              <span className="font-medium">Route through Cloudflare CDN</span> (proxied / “orange cloud”).
              Adds edge caching, TLS, and DDoS protection — and lets your site stay fast without
              hammering this machine’s connection. WatchTower auto-purges the edge cache on every
              deploy. Turn off for direct-connection services (SSH, game servers).
            </span>
          </label>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => { setShowSync(false); setError(null); }}
              className="text-xs px-2 py-1 rounded border border-border text-foreground/90 hover:bg-muted"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void sync()}
              disabled={busy || !credId || !targetIp.trim()}
              className="text-xs px-2 py-1 rounded bg-orange-600 hover:bg-orange-700 disabled:opacity-50 text-white font-medium"
            >
              {busy ? 'Syncing…' : 'Verify & sync'}
            </button>
          </div>
        </div>
      )}

      {statsOpen && stats && (
        <div className="mt-3 rounded-md border border-border bg-muted p-3">
          {stats.note ? (
            <p className="text-xs text-muted-foreground">{stats.note}</p>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-3 text-center">
                <div>
                  <p className="text-lg font-semibold text-orange-600">{Math.round(stats.cache_hit_ratio * 100)}%</p>
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">Served from edge</p>
                </div>
                <div>
                  <p className="text-lg font-semibold text-emerald-600">{_fmtBytes(stats.bytes_saved)}</p>
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">Off your uplink</p>
                </div>
                <div>
                  <p className="text-lg font-semibold text-foreground">{stats.total_requests.toLocaleString()}</p>
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">Requests</p>
                </div>
              </div>
              <p className="mt-2 text-xs text-muted-foreground text-center">
                Cloudflare served <strong>{_fmtBytes(stats.bytes_saved)}</strong> of{' '}
                {_fmtBytes(stats.total_bytes)} from its edge — bandwidth this machine didn’t have to.
                {stats.since && <> · last {stats.since.slice(0, 10)} → {stats.until?.slice(0, 10)}</>}
              </p>
            </>
          )}
        </div>
      )}
    </li>
  );
}

// ── RunLocallyCard ─────────────────────────────────────────────────────────
// Spawns a Podman container on this machine after a build completes.
// Idempotent — Run Locally stops the prior container and starts a fresh
// build. Restart bounces the existing container without rebuilding.
// Static-site projects get nginx; Containerfile-based projects build + run
// their own image. Closes the "develop locally before paying for a server"
// loop.

type LocalRun = {
  project_id: string;
  project_name?: string;
  url: string;
  port: number;
  container_id: string;
  container_name?: string;
  image: string;
  serving_path: string | null;
  started_at?: string | null;
  // Set on the Python-http-server fallback path so the UI can label
  // "Static-site preview" vs "Container" without inspecting the image.
  kind?: 'podman' | 'python-http-server';
  pid?: number | null;
};

// Tiny human-readable elapsed-time formatter. We could pull date-fns but
// it's already not a dep here and this is one place — 8 lines wins.
function _uptimeLabel(startedAtIso?: string | null): string {
  if (!startedAtIso) return '';
  const t = Date.parse(startedAtIso);
  if (Number.isNaN(t)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
}

function RunLocallyCard({ projectId }: { projectId: string }) {
  const [run, setRun] = useState<LocalRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<'start' | 'restart' | 'stop' | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Logs panel state. Keeping it inside the card avoids prop-drilling
  // and lets the panel close on container stop without external wiring.
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<string>('');
  const [logsLoading, setLogsLoading] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);

  // Tick the uptime label every 5s so a "running for 0s" doesn't sit
  // there frozen. Cheaper than polling /run-locally for the same info.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!run) return;
    const id = setInterval(() => setTick((n) => n + 1), 5000);
    return () => clearInterval(id);
  }, [run]);

  const refresh = async () => {
    try {
      const r = await apiClient.get<LocalRun | null>(`/projects/${projectId}/run-locally`);
      setRun(r.data);
    } catch {
      setRun(null);
    }
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void refresh(); }, [projectId]);

  const start = async () => {
    setBusy(true);
    setBusyAction('start');
    setError(null);
    try {
      const r = await apiClient.post<LocalRun>(`/projects/${projectId}/run-locally`, {});
      setRun(r.data);
    } catch (e) {
      setError(extractDetail(e, 'Could not start local container'));
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  const restart = async () => {
    setBusy(true);
    setBusyAction('restart');
    setError(null);
    try {
      const r = await apiClient.post<LocalRun>(`/projects/${projectId}/run-locally/restart`, {});
      setRun(r.data);
    } catch (e) {
      setError(extractDetail(e, 'Could not restart local container'));
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  const stop = async () => {
    setBusy(true);
    setBusyAction('stop');
    setError(null);
    try {
      await apiClient.delete(`/projects/${projectId}/run-locally`);
      setRun(null);
      setLogsOpen(false);
      setLogs('');
    } catch (e) {
      setError(extractDetail(e, 'Could not stop container'));
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  const fetchLogs = async () => {
    setLogsLoading(true);
    try {
      const r = await apiClient.get<{ logs: string }>(`/projects/${projectId}/run-locally/logs?tail=200`);
      setLogs(r.data.logs ?? '');
    } catch (e) {
      setLogs(`(failed to fetch logs: ${extractDetail(e, 'unknown error')})`);
    } finally {
      setLogsLoading(false);
    }
  };

  // Auto-refresh logs every 3s while panel open + follow on. Stops when
  // panel closes or follow toggles off — avoids hammering podman logs
  // when the user isn't looking.
  useEffect(() => {
    if (!run || !logsOpen) return;
    void fetchLogs();
    if (!autoFollow) return;
    const id = setInterval(() => void fetchLogs(), 3000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, logsOpen, autoFollow, projectId]);

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="px-5 py-4 border-b border-border bg-muted/30 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold">Run Locally</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Serve the latest build on a localhost URL. Static sites work
            without any extra tooling — WatchTower spins up a built-in
            preview server.
            <br />
            <span className="text-[10.5px]">
              For Dockerfile-based projects you'll need <a href="https://podman.io/docs/installation" target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground/90">Podman</a>
              {' '}(<code className="font-mono">brew install podman</code> on macOS,
              {' '}<code className="font-mono">apt install podman</code> on Linux,
              {' '}<a href="https://podman.io/docs/installation#windows" target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground/90">winget install RedHat.Podman</a> on Windows).
            </span>
          </p>
        </div>
        {!run && (
          <button
            type="button"
            onClick={() => void start()}
            disabled={busy}
            className="px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-medium"
          >
            {busyAction === 'start' ? 'Starting…' : 'Run Locally'}
          </button>
        )}
      </div>
      <div className="px-5 py-4">
        {error && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 mb-3 text-xs text-destructive">
            {error}
          </div>
        )}
        {run ? (
          <div className="space-y-3">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-300">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 animate-pulse" />
                Running
              </span>
              {run.kind === 'python-http-server' && (
                <span
                  title="Served by Python's built-in http.server (no Podman). Fine for previewing static files; not a production server."
                  className="inline-flex text-[10.5px] px-2 py-0.5 rounded-full border border-amber-300 bg-accent/10 text-accent"
                >
                  Static preview
                </span>
              )}
              <a
                href={run.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sm font-mono text-blue-500 dark:text-blue-400 hover:underline"
              >
                {run.url} ↗
              </a>
              {run.started_at && (
                <span className="text-xs text-muted-foreground">
                  Up <span className="tabular-nums">{_uptimeLabel(run.started_at)}</span>
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {run.kind === 'python-http-server' ? (
                <>
                  Mode: <code className="font-mono">python http.server</code>
                  {run.pid != null && <> · PID: <code className="font-mono">{run.pid}</code></>}
                  {run.serving_path && <> · Serving: <code className="font-mono">{run.serving_path}</code></>}
                </>
              ) : (
                <>
                  Image: <code className="font-mono">{run.image}</code> · Container: <code className="font-mono">{run.container_id.slice(0, 12)}</code>
                  {run.serving_path && <> · Serving: <code className="font-mono">{run.serving_path}</code></>}
                </>
              )}
            </p>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => void restart()}
                disabled={busy}
                title="Bounce the existing container without rebuilding the image (picks up env-var changes, recovers from crashes)"
                className="text-xs px-3 py-1.5 rounded-md border border-border hover:bg-muted disabled:opacity-50"
              >
                {busyAction === 'restart' ? 'Restarting…' : 'Restart'}
              </button>
              <button
                type="button"
                onClick={() => void start()}
                disabled={busy}
                title="Stop and rebuild from scratch (picks up new code from the latest deploy)"
                className="text-xs px-3 py-1.5 rounded-md border border-border hover:bg-muted disabled:opacity-50"
              >
                {busyAction === 'start' ? 'Rebuilding…' : 'Rebuild'}
              </button>
              <button
                type="button"
                onClick={() => setLogsOpen((v) => !v)}
                className="text-xs px-3 py-1.5 rounded-md border border-border hover:bg-muted"
              >
                {logsOpen ? 'Hide logs' : 'Show logs'}
              </button>
              <button
                type="button"
                onClick={() => void stop()}
                disabled={busy}
                className="text-xs px-3 py-1.5 rounded-md border border-destructive/40 text-destructive hover:bg-destructive/10 disabled:opacity-50"
              >
                {busyAction === 'stop' ? 'Stopping…' : 'Stop'}
              </button>
            </div>

            {/* Logs panel — collapsible, polls every 3s while open + follow */}
            {logsOpen && (
              <div className="rounded-lg border border-border bg-slate-950 overflow-hidden">
                <div className="px-3 py-2 border-b border-border bg-foreground flex items-center justify-between">
                  <div className="flex items-center gap-3 text-xs text-muted-foreground">
                    <span className="font-medium">Container logs</span>
                    <span className="text-muted-foreground">last 200 lines</span>
                    {logsLoading && <span className="text-muted-foreground">refreshing…</span>}
                  </div>
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
                      <input
                        type="checkbox"
                        checked={autoFollow}
                        onChange={(e) => setAutoFollow(e.target.checked)}
                        className="accent-emerald-500"
                      />
                      Follow
                    </label>
                    <button
                      type="button"
                      onClick={() => void fetchLogs()}
                      className="text-xs text-muted-foreground hover:text-white"
                    >
                      Refresh
                    </button>
                  </div>
                </div>
                <pre className="p-3 m-0 text-xs leading-snug text-slate-200 font-mono overflow-auto max-h-72 whitespace-pre-wrap break-words">
                  {logs || (logsLoading ? '' : '(no output yet — try refreshing or trigger some traffic)')}
                </pre>
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Not running. Trigger a deploy first (the <strong>Deploy Now</strong> button up top), then come back here and click <strong>Run Locally</strong>.
            <br />
            Static sites are served by Python's built-in HTTP server when
            Podman isn't installed (no extra setup); upgrade to Podman + nginx
            for a closer-to-production preview. Dockerfile-based projects
            always require Podman.
          </p>
        )}
      </div>
    </div>
  );
}
