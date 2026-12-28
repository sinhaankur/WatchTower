/**
 * Integrations — shows live status of Docker, Podman, Coolify, Tailscale,
 * Cloudflare and Nginx, plus the Podman auto-restart watchdog toggle.
 * Includes start / stop / restart / enable / disable controls for each service.
 */

import { useEffect, useState, useCallback } from 'react';
import apiClient from '@/lib/api';
import { Skeleton } from '@/components/Skeleton';

// ─── types ────────────────────────────────────────────────────────────────────

type PodmanStatus = {
  installed: boolean;
  version: string | null;
  running_containers: number;
  sample_containers: Array<{ name: string; image: string; state: string }>;
};

type DockerStatus = {
  installed: boolean;
  version: string | null;
  daemon_available: boolean;
  running_containers: number;
  sample_containers: Array<{ name: string; image: string; state: string }>;
};

type TailscaleStatus = {
  installed: boolean;
  version: string | null;
  connected: boolean;
  ip: string | null;
  hostname: string | null;
};

type CloudflaredStatus = {
  installed: boolean;
  version: string | null;
  authenticated: boolean;
  tunnels: Array<{ id: string; name: string; status: string }>;
  auth_hint?: string;
};

type CoolifyStatus = {
  installed: boolean;
  version: string | null;
  source?: string;
};

type NginxStatus = {
  installed: boolean;
  version: string | null;
  running: boolean;
  config_test_ok: boolean;
  config_test_output?: string;
};

type IntegrationsPayload = {
  podman: PodmanStatus;
  docker: DockerStatus;
  coolify: CoolifyStatus;
  tailscale: TailscaleStatus;
  cloudflared: CloudflaredStatus;
  nginx: NginxStatus;
};

type WatchdogStatus = {
  service: string;
  active: boolean;
  enabled: boolean;
  state: string;
  installed?: boolean;
  // Platform-aware fields (added in 1.10): when supported is false the
  // feature isn't available on this OS and the UI should render the
  // human-readable `message` instead of trying to toggle anything.
  supported?: boolean;
  platform?: 'mac' | 'linux' | 'windows';
  message?: string;
};

// Structured error payload returned by /runtime/services/{svc}/control
// when the underlying command fails. The UI uses this to offer "Copy
// command" / "Open in Terminal" buttons instead of dumping a wall of
// shell error text on the user.
type ControlErrorDetail = {
  message: string;
  command?: string;
  needs_terminal?: boolean;
  platform?: 'mac' | 'linux' | 'windows';
};

// Shared "this card is for Linux only" presentation. Used by both the
// Podman watchdog and the WatchTower auto-update daemon cards on
// Mac/Windows. We deliberately render the same icon and title so the
// section structure stays consistent — only the body changes from
// "toggle here" to "doesn't apply on your OS, here's why".
function PlatformNotApplicable({
  title,
  icon,
  status,
}: {
  title: string;
  icon: string;
  status: WatchdogStatus;
}) {
  const platformLabel = status.platform === 'mac' ? 'macOS' : status.platform === 'windows' ? 'Windows' : status.platform;
  return (
    <div className="rounded-xl border border-border bg-muted/40 p-5">
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl flex items-center justify-center text-xl shrink-0 border bg-card border-border opacity-60">
          {icon}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-foreground/90">{title}</h3>
            <span className="text-xs px-1.5 py-0.5 rounded-full border bg-muted border-border text-muted-foreground">
              Not applicable on {platformLabel}
            </span>
          </div>
          <p className="text-xs text-muted-foreground mt-1">{status.message}</p>
        </div>
      </div>
    </div>
  );
}

type WatchtowerConfig = {
  path: string;
  exists: boolean;
  interval: number;
  monitor_only: boolean;
  cleanup: boolean;
  include: string[];
  exclude: string[];
};

type InstallCommands = {
  os: string;
  commands: Record<string, string[]>;
};

// ─── helpers ──────────────────────────────────────────────────────────────────

function Dot({ ok }: { ok: boolean }) {
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full shrink-0 ${
        ok ? 'bg-emerald-500 status-pulse' : 'bg-muted-foreground/40'
      }`}
    />
  );
}

function Badge({ ok, label }: { ok: boolean; label?: string }) {
  const text = label ?? (ok ? 'Connected' : 'Not detected');
  const cls = ok
    ? 'bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 border-emerald-500/30'
    : 'bg-muted text-muted-foreground border-border';
  return (
    <span className={`text-xs px-2 py-0.5 rounded-full border font-medium ${cls}`}>
      {text}
    </span>
  );
}

function InstallBlock({ cmds }: { cmds: string[] }) {
  const [copied, setCopied] = useState(false);
  const text = cmds.join('\n');
  const copy = async () => {
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };
  return (
    // Explicit dark terminal bg (NOT bg-foreground — that's near-white in dark
    // mode, which made the box look empty with its light text invisible). Smooth
    // reveal instead of a hard pop.
    <div className="mt-3 rounded-lg bg-slate-900 border border-slate-800 p-3 pr-16 text-xs font-mono text-slate-200 relative overflow-x-auto anim-fade-in-up motion-reduce:animate-none">
      {cmds.map((c, i) => (
        <div key={i} className="leading-relaxed whitespace-pre">{c}</div>
      ))}
      <button
        onClick={() => void copy()}
        className="absolute top-2 right-2 text-xs px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-slate-100 transition-colors"
      >
        {copied ? 'Copied!' : 'Copy'}
      </button>
    </div>
  );
}

// ─── Service controls ─────────────────────────────────────────────────────────

type Action = 'start' | 'stop' | 'restart' | 'enable' | 'disable';

type ControlsProps = {
  service: string;
  running: boolean;
  /** systemd enabled state; undefined means the service doesn't support enable/disable */
  enabled?: boolean;
  /** Actions the service supports */
  supportedActions: Action[];
  onDone?: () => void;
};

function ServiceControls({ service, running, enabled, supportedActions, onDone }: ControlsProps) {
  const [busy, setBusy] = useState<Action | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  // When the backend returns a structured failure that the user can
  // resolve interactively (most often "sudo: a password is required"),
  // we surface the attempted command + Copy / Open in Terminal buttons
  // instead of just dumping the raw error. The detail comes from
  // _do_service_control() in runtime.py.
  const [errorDetail, setErrorDetail] = useState<ControlErrorDetail | null>(null);
  const [copied, setCopied] = useState(false);

  const flashMsg = (kind: 'ok' | 'err', text: string) => {
    setMsg({ kind, text });
    setTimeout(() => setMsg(null), 4000);
  };

  const electronAPI: any = typeof window !== 'undefined' ? (window as any).electronAPI : null;

  const copyCommand = async () => {
    if (!errorDetail?.command) return;
    if (electronAPI?.copyText) {
      await electronAPI.copyText(errorDetail.command).catch(() => {});
    } else {
      await navigator.clipboard.writeText(errorDetail.command).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const openInTerminal = async () => {
    if (!errorDetail?.command) return;
    // Copy the command first so the user only has to paste + Enter once
    // the terminal window opens. openTerminal() doesn't pass arguments —
    // it's an "open a fresh shell" bridge — so the clipboard is the
    // hand-off mechanism.
    await copyCommand();
    if (electronAPI?.openTerminal) {
      await electronAPI.openTerminal().catch(() => {});
    }
  };

  const doAction = async (action: Action) => {
    setBusy(action);
    setErrorDetail(null);
    try {
      const r = await apiClient.post(`/runtime/services/${service}/control`, { action });
      const resp = r.data as { message: string };
      flashMsg('ok', resp.message);
      onDone?.();
    } catch (err: any) {
      const detail = err?.response?.data?.detail;
      if (detail && typeof detail === 'object' && 'message' in detail) {
        const d = detail as ControlErrorDetail;
        setErrorDetail(d);
        flashMsg('err', d.message);
      } else {
        flashMsg('err', typeof detail === 'string' ? detail : `Failed to ${action} ${service}.`);
      }
    } finally {
      setBusy(null);
    }
  };

  const has = (a: Action) => supportedActions.includes(a);

  return (
    <div className="mt-3 flex flex-col gap-2">
      <div className="flex flex-wrap gap-1.5">
        {/* Start / Stop toggle */}
        {has('start') && !running && (
          <button
            onClick={() => void doAction('start')}
            disabled={busy !== null}
            className="px-3 py-1 text-xs font-medium rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 transition-colors"
          >
            {busy === 'start' ? '…' : '▶ Start'}
          </button>
        )}
        {has('stop') && running && (
          <button
            onClick={() => void doAction('stop')}
            disabled={busy !== null}
            className="px-3 py-1 text-xs font-medium rounded-lg bg-slate-700 text-white hover:bg-slate-800 disabled:opacity-50 transition-colors"
          >
            {busy === 'stop' ? '…' : '⏹ Stop'}
          </button>
        )}
        {/* Restart */}
        {has('restart') && running && (
          <button
            onClick={() => void doAction('restart')}
            disabled={busy !== null}
            className="px-3 py-1 text-xs font-medium rounded-lg border border-border text-foreground/90 hover:bg-muted disabled:opacity-50 transition-colors"
          >
            {busy === 'restart' ? '…' : '↺ Restart'}
          </button>
        )}
        {/* Enable / Disable (boot persistence) */}
        {has('enable') && enabled === false && (
          <button
            onClick={() => void doAction('enable')}
            disabled={busy !== null}
            className="px-3 py-1 text-xs font-medium rounded-lg border border-blue-300 text-blue-500 dark:text-blue-400 hover:bg-blue-500/15 disabled:opacity-50 transition-colors"
            title="Enable auto-start on boot"
          >
            {busy === 'enable' ? '…' : '🔒 Enable on boot'}
          </button>
        )}
        {has('disable') && enabled === true && (
          <button
            onClick={() => void doAction('disable')}
            disabled={busy !== null}
            className="px-3 py-1 text-xs font-medium rounded-lg border border-amber-300 text-accent hover:bg-accent/10 disabled:opacity-50 transition-colors"
            title="Disable auto-start on boot"
          >
            {busy === 'disable' ? '…' : '🔓 Disable on boot'}
          </button>
        )}
      </div>
      {msg && (
        <p className={`text-xs font-medium ${msg.kind === 'ok' ? 'text-emerald-500 dark:text-emerald-400' : 'text-destructive'}`}>
          {msg.kind === 'ok' ? '✓' : '✗'} {msg.text}
        </p>
      )}
      {errorDetail?.command && errorDetail.needs_terminal && (
        <div className="mt-1 rounded-lg bg-slate-900 border border-slate-800 px-3 py-2 text-xs font-mono text-slate-200 flex items-center gap-2 overflow-hidden">
          <span className="text-muted-foreground shrink-0">$</span>
          <span className="truncate flex-1" title={errorDetail.command}>{errorDetail.command}</span>
          <button
            onClick={() => void copyCommand()}
            className="shrink-0 text-xs px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 transition-colors"
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
          {electronAPI?.openTerminal && (
            <button
              onClick={() => void openInTerminal()}
              className="shrink-0 text-xs px-2 py-0.5 rounded bg-emerald-700 hover:bg-emerald-600 text-white transition-colors"
              title="Copy this command and open a Terminal window"
            >
              Open Terminal
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Integration card ─────────────────────────────────────────────────────────

type CardProps = {
  icon: string;
  name: string;
  category: string;
  description: string;
  connected: boolean;
  badgeLabel?: string;
  version?: string | null;
  detail?: string | null;
  installCmds?: string[];
  extra?: React.ReactNode;
};

function IntegrationCard({
  icon, name, category, description, connected, badgeLabel, version, detail, installCmds, extra,
}: CardProps) {
  const [showInstall, setShowInstall] = useState(false);

  return (
    <div className={`p-4 rounded-xl border transition-colors ${
      connected
        ? 'border-emerald-500/30 bg-emerald-500/[0.06] hover:border-emerald-500/50'
        : 'border-border bg-card hover:border-accent/40'
    }`}>
      <div className="flex items-start gap-3">
        <div className={`w-10 h-10 rounded-xl flex items-center justify-center text-lg shrink-0 border ${
          connected ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-500 dark:text-emerald-400' : 'bg-muted border-border text-muted-foreground'
        }`}>
          {icon}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Dot ok={connected} />
            <p className="text-sm font-semibold text-foreground">{name}</p>
            <Badge ok={connected} label={badgeLabel} />
            <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded border border-border">
              {category}
            </span>
          </div>
          <p className="text-xs text-muted-foreground mt-1">{description}</p>
          {version && (
            <p className="text-xs text-muted-foreground mt-0.5 font-mono">{version}</p>
          )}
          {detail && (
            <p className="text-xs text-muted-foreground mt-0.5">{detail}</p>
          )}
          {extra}
          {!connected && installCmds && installCmds.length > 0 && (
            <div className="mt-2">
              <button
                onClick={() => setShowInstall((v) => !v)}
                className="text-xs text-destructive hover:text-destructive font-medium transition-colors"
              >
                {showInstall ? '▲ Hide install steps' : '▼ Show install steps'}
              </button>
              {showInstall && <InstallBlock cmds={installCmds} />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Watchdog card ────────────────────────────────────────────────────────────

function WatchdogCard({ podmanInstalled }: { podmanInstalled: boolean }) {
  const [watchdog, setWatchdog] = useState<WatchdogStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await apiClient.get('/runtime/podman/watchdog');
      setWatchdog(r.data as WatchdogStatus);
    } catch { /* non-fatal */ }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const showMsg = (kind: 'ok' | 'err', text: string) => {
    setMsg({ kind, text });
    setTimeout(() => setMsg((c) => (c?.text === text ? null : c)), 4000);
  };

  const toggle = async () => {
    if (!watchdog) return;
    setToggling(true);
    try {
      const endpoint = watchdog.enabled
        ? '/runtime/podman/watchdog/disable'
        : '/runtime/podman/watchdog/enable';
      const r = await apiClient.post(endpoint);
      const resp = r.data as { watchdog: WatchdogStatus; message: string };
      setWatchdog(resp.watchdog);
      showMsg('ok', resp.message);
    } catch (err: any) {
      const detail = err?.response?.data?.detail ?? 'Failed to toggle watchdog.';
      showMsg('err', typeof detail === 'string' ? detail : JSON.stringify(detail));
    } finally {
      setToggling(false);
    }
  };

  const enabled = watchdog?.enabled ?? false;
  const active = watchdog?.active ?? false;

  // Mac/Windows: the underlying systemd unit doesn't exist on this OS.
  // Render guidance instead of a useless toggle. `supported === false`
  // is set explicitly by the backend on non-Linux hosts.
  if (watchdog && watchdog.supported === false) {
    return <PlatformNotApplicable title="Podman Auto-Restart Watchdog" icon="🛡️" status={watchdog} />;
  }

  return (
    <div className={`rounded-xl border p-5 transition-all ${
      enabled
        ? 'border-emerald-300 bg-emerald-500/15'
        : 'border-accent/25 bg-accent/10'
    }`}>
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center text-xl shrink-0 border ${
            enabled ? 'bg-emerald-500/15 border-emerald-500/30' : 'bg-accent/10 border-accent/25'
          }`}>
            🛡️
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <Dot ok={enabled && active} />
              <p className="text-sm font-semibold text-foreground">Podman Auto-Restart Watchdog</p>
              {loading ? (
                <span className="text-xs text-muted-foreground">checking…</span>
              ) : (
                <Badge
                  ok={enabled}
                  label={enabled ? (active ? 'Active' : 'Enabled (inactive)') : 'Disabled'}
                />
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              Automatically restarts Podman containers on PC reboot or crash.
              Containers must be started with <code className="font-mono bg-muted px-1 rounded">--restart=always</code>.
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              Service: <code className="font-mono">{watchdog?.service ?? 'podman-restart.service'}</code>
              {watchdog && (
                <span className="ml-2 text-muted-foreground">— {watchdog.state}</span>
              )}
            </p>
            {!podmanInstalled && (
              <p className="text-xs text-accent mt-1">⚠ Podman not detected. Install Podman first.</p>
            )}
            {msg && (
              <p className={`text-xs mt-2 font-medium ${msg.kind === 'ok' ? 'text-emerald-500 dark:text-emerald-400' : 'text-destructive'}`}>
                {msg.text}
              </p>
            )}
          </div>
        </div>
        <div className="shrink-0">
          <button
            onClick={() => void toggle()}
            disabled={toggling || loading || !podmanInstalled}
            className={`relative inline-flex items-center h-6 w-11 rounded-full border-2 transition-colors duration-200 focus:outline-none disabled:opacity-40 ${
              enabled ? 'bg-emerald-500 border-emerald-600' : 'bg-muted border-border'
            }`}
            title={enabled ? 'Disable watchdog' : 'Enable watchdog'}
            aria-label={enabled ? 'Disable Podman watchdog' : 'Enable Podman watchdog'}
          >
            <span
              className={`inline-block w-4 h-4 bg-card rounded-full shadow-sm transform transition-transform duration-200 ${
                enabled ? 'translate-x-5' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>
      </div>

      {enabled && (
        <div className="mt-3 pt-3 border-t border-emerald-500/30">
          <p className="text-xs text-emerald-500 dark:text-emerald-400 font-medium">
            ✓ Watchdog is active — Podman will auto-restart your containers after any reboot or crash.
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            To restart all containers now: <code className="font-mono bg-muted px-1 rounded">sudo systemctl start podman-restart.service</code>
          </p>
        </div>
      )}

      {!enabled && (
        <div className="mt-3 pt-3 border-t border-accent/25">
          <p className="text-xs text-accent">
            Without the watchdog, your containers will stay offline after a reboot until you manually start them.
          </p>
        </div>
      )}
    </div>
  );
}

// ─── WatchTower service card (auto-update daemon) ─────────────────────────────
// Sibling of WatchdogCard. The Podman watchdog brings containers BACK after
// reboot; this service keeps them up to DATE while running. Same UX shape.

function WatchTowerServiceCard() {
  const [status, setStatus] = useState<WatchdogStatus | null>(null);
  const [toggling, setToggling] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiClient.get('/runtime/watchtower-service/status');
      setStatus(r.data as WatchdogStatus);
    } catch { /* non-fatal — endpoint may 503 if systemctl missing */ }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const showMsg = (kind: 'ok' | 'err', text: string) => {
    setMsg({ kind, text });
    setTimeout(() => setMsg((c) => (c?.text === text ? null : c)), 4000);
  };

  const toggle = async () => {
    if (!status) return;
    setToggling(true);
    try {
      const endpoint = status.enabled
        ? '/runtime/watchtower-service/disable'
        : '/runtime/watchtower-service/enable';
      const r = await apiClient.post(endpoint);
      const resp = r.data as { watchdog: WatchdogStatus; message: string };
      setStatus(resp.watchdog);
      showMsg('ok', resp.message);
    } catch (err: any) {
      const detail = err?.response?.data?.detail ?? 'Failed to toggle service.';
      showMsg('err', typeof detail === 'string' ? detail : JSON.stringify(detail));
    } finally {
      setToggling(false);
    }
  };

  const enabled = status?.enabled ?? false;
  const installed = status?.installed ?? false;

  // Mac/Windows: systemd doesn't exist; this card is purely a Linux-server
  // operations toggle. Show platform guidance instead of "Not installed".
  if (status && status.supported === false) {
    return <PlatformNotApplicable title="Auto-Update Daemon" icon="🛡️" status={status} />;
  }

  return (
    <div className={`rounded-xl border p-5 transition-all ${
      enabled ? 'border-emerald-300 bg-emerald-500/15' : 'border-border bg-card'
    }`}>
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center text-xl shrink-0 border ${
            enabled ? 'bg-emerald-500/15 border-emerald-500/30' : 'bg-muted border-border'
          }`}>🛡️</div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-semibold text-foreground">Auto-Update Daemon</h3>
              <span className={`text-xs px-1.5 py-0.5 rounded-full border ${
                enabled
                  ? 'bg-emerald-500/15 border-emerald-300 text-emerald-500 dark:text-emerald-400'
                  : installed
                    ? 'bg-muted border-border text-muted-foreground'
                    : 'bg-accent/10 border-amber-300 text-accent'
              }`}>
                {enabled ? 'Enabled on boot' : installed ? 'Disabled' : 'Not installed'}
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              The <code className="font-mono bg-muted px-1 rounded">watchtower.service</code> systemd unit polls running containers, pulls newer images, and restarts safely. Without it, container updates require manual <code className="font-mono bg-muted px-1 rounded">watchtower update-now</code>.
            </p>
          </div>
        </div>
        {installed && (
          <button
            onClick={toggle}
            disabled={toggling}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors shrink-0 ${
              enabled
                ? 'bg-card text-foreground/90 border-border hover:bg-muted'
                : 'bg-emerald-700 text-white border-emerald-800 hover:bg-emerald-800'
            } disabled:opacity-50`}
          >
            {toggling ? '…' : enabled ? 'Disable' : 'Enable'}
          </button>
        )}
      </div>

      {!installed && (
        <div className="mt-3 rounded-lg bg-accent/10 border border-accent/25 px-3 py-2 text-xs text-accent">
          The systemd unit isn't installed. Run <code className="font-mono bg-card border border-accent/25 px-1 rounded">scripts/install-watchtower-linux-full.sh</code> once from the source tree to install <code className="font-mono">watchtower.service</code>, then come back here to enable it.
        </div>
      )}

      {msg && (
        <p className={`mt-3 text-xs ${msg.kind === 'ok' ? 'text-emerald-500 dark:text-emerald-400' : 'text-destructive'}`}>
          {msg.text}
        </p>
      )}
    </div>
  );
}

// ─── Watchtower config card (watchtower.yml editable from UI) ─────────────────

function WatchtowerConfigCard() {
  const [cfg, setCfg] = useState<WatchtowerConfig | null>(null);
  const [draft, setDraft] = useState<WatchtowerConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [includeText, setIncludeText] = useState('');
  const [excludeText, setExcludeText] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await apiClient.get('/runtime/watchtower/config');
      const data = r.data as WatchtowerConfig;
      setCfg(data);
      setDraft(data);
      setIncludeText((data.include ?? []).join('\n'));
      setExcludeText((data.exclude ?? []).join('\n'));
    } catch { /* non-fatal */ }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (!cfg || !draft) return null;

  const dirty =
    draft.interval !== cfg.interval ||
    draft.monitor_only !== cfg.monitor_only ||
    draft.cleanup !== cfg.cleanup ||
    includeText.trim() !== (cfg.include ?? []).join('\n').trim() ||
    excludeText.trim() !== (cfg.exclude ?? []).join('\n').trim();

  const save = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const payload = {
        interval: draft.interval,
        monitor_only: draft.monitor_only,
        cleanup: draft.cleanup,
        include: includeText.split('\n').map((s) => s.trim()).filter(Boolean),
        exclude: excludeText.split('\n').map((s) => s.trim()).filter(Boolean),
      };
      const r = await apiClient.put('/runtime/watchtower/config', payload);
      const resp = r.data as { restart: string };
      const restartLabel =
        resp.restart === 'restarted' ? ' Service restarted to apply.'
          : resp.restart === 'restart_failed' ? ' Settings saved but service restart failed — restart manually.'
          : ' Service is not running; settings will apply on next start.';
      setMsg({ kind: 'ok', text: `Saved.${restartLabel}` });
      await load();
    } catch (err: any) {
      const detail = err?.response?.data?.detail ?? 'Failed to save config.';
      setMsg({ kind: 'err', text: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="flex items-start justify-between gap-4 mb-4">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">Auto-Update Settings</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Edit <code className="font-mono bg-muted px-1 rounded text-xs">{cfg.path}</code>.
            Changes apply immediately if the service is running.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Poll interval */}
        <div>
          <label className="text-xs font-medium text-foreground/90 block mb-1">
            Poll interval (seconds)
          </label>
          <input
            type="number"
            min={30}
            max={86400}
            value={draft.interval}
            onChange={(e) => setDraft({ ...draft, interval: Number(e.target.value) })}
            className="w-full text-sm rounded-md border border-border bg-card px-2 py-1.5"
          />
          <p className="text-xs text-muted-foreground mt-1">
            Default 300 (5 min). Lower = faster updates + more API load.
          </p>
        </div>

        {/* Toggles */}
        <div className="space-y-2">
          <label className="flex items-start gap-2 text-xs text-foreground/90 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.monitor_only}
              onChange={(e) => setDraft({ ...draft, monitor_only: e.target.checked })}
              className="w-3.5 h-3.5 mt-0.5 accent-slate-800"
            />
            <span>
              <span className="font-medium">Monitor-only</span>
              <span className="block text-xs text-muted-foreground">Check for updates but don't apply them. Useful for testing.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-xs text-foreground/90 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.cleanup}
              onChange={(e) => setDraft({ ...draft, cleanup: e.target.checked })}
              className="w-3.5 h-3.5 mt-0.5 accent-slate-800"
            />
            <span>
              <span className="font-medium">Clean up old images</span>
              <span className="block text-xs text-muted-foreground">After a successful update, remove the previous image.</span>
            </span>
          </label>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
        <div>
          <label className="text-xs font-medium text-foreground/90 block mb-1">Include (one pattern per line)</label>
          <textarea
            rows={3}
            value={includeText}
            onChange={(e) => setIncludeText(e.target.value)}
            placeholder="(empty = all containers)&#10;web-*&#10;api-prod"
            className="w-full text-xs font-mono rounded-md border border-border bg-card px-2 py-1.5"
          />
        </div>
        <div>
          <label className="text-xs font-medium text-foreground/90 block mb-1">Exclude (one pattern per line)</label>
          <textarea
            rows={3}
            value={excludeText}
            onChange={(e) => setExcludeText(e.target.value)}
            placeholder="postgres-*&#10;redis-prod"
            className="w-full text-xs font-mono rounded-md border border-border bg-card px-2 py-1.5"
          />
        </div>
      </div>

      <div className="flex items-center justify-end gap-3 mt-4">
        {msg && (
          <p className={`text-xs ${msg.kind === 'ok' ? 'text-emerald-500 dark:text-emerald-400' : 'text-destructive'}`}>
            {msg.text}
          </p>
        )}
        <button
          onClick={() => void save()}
          disabled={!dirty || saving}
          className="px-3 py-1.5 rounded-lg text-xs font-medium border bg-slate-900 text-white border-slate-700 hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {saving ? 'Saving…' : 'Save settings'}
        </button>
      </div>
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

type CloudflareCredential = {
  id: string;
  label: string | null;
  account_id: string | null;
  account_name: string | null;
  last_verified_at: string | null;
  created_at: string;
  updated_at: string;
};

function CloudflareSection() {
  const [creds, setCreds] = useState<CloudflareCredential[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState('');
  const [label, setLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await apiClient.get<CloudflareCredential[]>('/integrations/cloudflare');
      setCreds(resp.data);
    } catch {
      setCreds([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const submit = async () => {
    setError('');
    setSubmitting(true);
    try {
      await apiClient.post('/integrations/cloudflare', {
        api_token: token.trim(),
        label: label.trim() || null,
      });
      setToken('');
      setLabel('');
      setShowForm(false);
      void load();
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || 'Failed to save token');
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async (id: string) => {
    if (!confirm('Remove this Cloudflare connection? Any features using it will stop working.')) return;
    try {
      await apiClient.delete(`/integrations/cloudflare/${id}`);
      void load();
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || 'Failed to delete');
    }
  };

  const reverify = async (id: string) => {
    try {
      await apiClient.post(`/integrations/cloudflare/${id}/verify`);
      void load();
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || 'Re-verification failed');
    }
  };

  return (
    <section className="rounded-xl border border-border bg-card">
      <header className="px-5 py-4 border-b border-border flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Cloudflare</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Connect a Cloudflare API token to manage DNS, deploy to Pages/Workers, or set up failover (HA) across nodes. Phase 1: token storage.
          </p>
        </div>
        {!showForm && (
          <button
            type="button"
            onClick={() => { setShowForm(true); setError(''); }}
            className="px-3 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-medium"
          >
            + Connect Cloudflare
          </button>
        )}
      </header>

      <div className="p-5 space-y-4">
        {error && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        {showForm && (
          <div className="rounded-lg border border-border bg-muted p-4 space-y-3">
            <div>
              <label className="block text-xs font-medium text-foreground/90 mb-1">API token</label>
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="cf_…"
                autoComplete="off"
                className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm focus:border-orange-600 focus:ring-1 focus:ring-orange-600 outline-none"
              />
              <p className="text-xs text-muted-foreground mt-1">
                Create one at{' '}
                <a
                  href="https://dash.cloudflare.com/profile/api-tokens"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-orange-500 dark:text-orange-400 hover:underline"
                >
                  dash.cloudflare.com → API Tokens
                </a>
                . Recommended scopes: Account.Account Settings:Read, Zone.Zone:Read, Zone.DNS:Edit (Phase 2 needs DNS edit).
              </p>
            </div>
            <div>
              <label className="block text-xs font-medium text-foreground/90 mb-1">Label (optional)</label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="Personal CF"
                maxLength={80}
                className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm focus:border-orange-600 focus:ring-1 focus:ring-orange-600 outline-none"
              />
            </div>
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => { setShowForm(false); setToken(''); setLabel(''); setError(''); }}
                className="px-3 py-1.5 rounded-md border border-border text-xs text-foreground/90 hover:bg-muted"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void submit()}
                disabled={submitting || token.trim().length < 20}
                className="px-3 py-1.5 rounded-md bg-orange-600 hover:bg-orange-700 disabled:opacity-50 text-white text-xs font-medium"
              >
                {submitting ? 'Verifying…' : 'Verify & save'}
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton.Line className="h-3.5 w-1/2" />
            <Skeleton.Line className="h-3.5 w-1/3" />
          </div>
        ) : creds && creds.length > 0 ? (
          <ul className="divide-y divide-slate-100 border border-border rounded-lg overflow-hidden">
            {creds.map((c) => (
              <li key={c.id} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">
                    {c.label || c.account_name || 'Cloudflare'}
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    {c.account_name && <>{c.account_name} · </>}
                    {c.account_id ? <>account <code className="font-mono">{c.account_id.slice(0, 8)}…</code></> : 'no account scope'}
                    {c.last_verified_at && <> · verified {new Date(c.last_verified_at).toLocaleString()}</>}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void reverify(c.id)}
                    className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2"
                  >
                    Re-verify
                  </button>
                  <button
                    type="button"
                    onClick={() => void remove(c.id)}
                    className="text-xs text-destructive hover:text-destructive underline underline-offset-2"
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : !showForm && (
          <p className="text-xs text-muted-foreground">
            No Cloudflare connections yet. Click <strong>Connect Cloudflare</strong> to add an API token.
          </p>
        )}
      </div>
    </section>
  );
}

// ─── Cloud-provider credentials (Phase 5 step 1) ─────────────────────────────

type CloudProviderCredential = {
  id: string;
  provider: 'digitalocean' | 'hetzner';
  label: string | null;
  account_email: string | null;
  last_verified_at: string | null;
  created_at: string;
};

const PROVIDER_META = {
  digitalocean: {
    name: 'DigitalOcean',
    color: 'bg-sky-600 hover:bg-sky-700',
    tokenHint: 'Create at cloud.digitalocean.com → API → Personal Access Tokens. Phase 5 needs at least droplet:read,write and ssh_key:read,write scopes.',
    placeholder: 'dop_v1_…',
    docsUrl: 'https://cloud.digitalocean.com/account/api/tokens',
  },
  hetzner: {
    name: 'Hetzner Cloud',
    color: 'bg-primary hover:bg-primary/90',
    tokenHint: 'Create at console.hetzner.cloud → Security → API tokens. Pick Read & Write — Phase 5 needs to create servers and SSH keys.',
    placeholder: '01ABCD…',
    docsUrl: 'https://console.hetzner.cloud/',
  },
} as const;

function CloudProviderSection() {
  const [creds, setCreds] = useState<CloudProviderCredential[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [provider, setProvider] = useState<'digitalocean' | 'hetzner'>('digitalocean');
  const [token, setToken] = useState('');
  const [label, setLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await apiClient.get<CloudProviderCredential[]>('/integrations/cloud-providers');
      setCreds(resp.data);
    } catch {
      setCreds([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const submit = async () => {
    setError('');
    setSubmitting(true);
    try {
      await apiClient.post('/integrations/cloud-providers', {
        provider,
        api_token: token.trim(),
        label: label.trim() || null,
      });
      setToken('');
      setLabel('');
      setShowForm(false);
      void load();
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || 'Failed to save token');
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async (id: string) => {
    if (!confirm('Remove this provider connection? Auto-provisioning will stop working until you reconnect.')) return;
    try {
      await apiClient.delete(`/integrations/cloud-providers/${id}`);
      void load();
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || 'Failed to delete');
    }
  };

  const reverify = async (id: string) => {
    try {
      await apiClient.post(`/integrations/cloud-providers/${id}/verify`);
      void load();
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || 'Re-verification failed');
    }
  };

  const meta = PROVIDER_META[provider];

  return (
    <section className="rounded-xl border border-border bg-card">
      <header className="px-5 py-4 border-b border-border flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Cloud providers</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Connect DigitalOcean or Hetzner to auto-provision fresh deploy nodes — WatchTower creates the VM, installs Podman + nginx, and registers it as an OrgNode.
          </p>
        </div>
        <span className="text-xs uppercase tracking-wide font-semibold text-purple-700 bg-purple-100 rounded px-2 py-0.5 shrink-0">
          Phase 5
        </span>
      </header>

      <div className="p-5 space-y-4">
        {error && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        {!showForm && (
          <button
            type="button"
            onClick={() => { setShowForm(true); setError(''); }}
            className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium"
          >
            + Connect a cloud provider
          </button>
        )}

        {showForm && (
          <div className="rounded-lg border border-border bg-muted p-4 space-y-3">
            <div>
              <label className="block text-xs font-medium text-foreground/90 mb-1">Provider</label>
              <div className="flex gap-2">
                {(['digitalocean', 'hetzner'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setProvider(p)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium border transition-colors ${
                      provider === p
                        ? 'bg-primary text-primary-foreground border-primary'
                        : 'bg-card text-foreground/90 border-border hover:bg-muted'
                    }`}
                  >
                    {PROVIDER_META[p].name}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-foreground/90 mb-1">API token</label>
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={meta.placeholder}
                autoComplete="off"
                className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm focus:border-slate-600 focus:ring-1 focus:ring-slate-600 outline-none font-mono"
              />
              <p className="text-xs text-muted-foreground mt-1">
                {meta.tokenHint}{' '}
                <a
                  href={meta.docsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground/90 hover:underline"
                >
                  Open console ↗
                </a>
              </p>
            </div>
            <div>
              <label className="block text-xs font-medium text-foreground/90 mb-1">Label (optional)</label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={provider === 'digitalocean' ? 'Personal DO' : 'Homelab Hetzner project'}
                maxLength={80}
                className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm focus:border-slate-600 focus:ring-1 focus:ring-slate-600 outline-none"
              />
            </div>
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => { setShowForm(false); setToken(''); setLabel(''); setError(''); }}
                className="px-3 py-1.5 rounded-md border border-border text-xs text-foreground/90 hover:bg-muted"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void submit()}
                disabled={submitting || token.trim().length < 10}
                className={`px-3 py-1.5 rounded-md ${meta.color} disabled:opacity-50 text-white text-xs font-medium`}
              >
                {submitting ? 'Verifying…' : 'Verify & save'}
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton.Line className="h-3.5 w-1/2" />
            <Skeleton.Line className="h-3.5 w-1/3" />
          </div>
        ) : creds && creds.length > 0 ? (
          <ul className="divide-y divide-slate-100 border border-border rounded-lg overflow-hidden">
            {creds.map((c) => (
              <li key={c.id} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">
                    {c.label || PROVIDER_META[c.provider].name}
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    <span className="inline-block bg-muted rounded px-1.5 py-0.5 mr-1 font-mono text-xs">
                      {PROVIDER_META[c.provider].name}
                    </span>
                    {c.account_email && <>{c.account_email} · </>}
                    {c.last_verified_at
                      ? <>verified {new Date(c.last_verified_at).toLocaleString()}</>
                      : 'unverified'}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void reverify(c.id)}
                    className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2"
                  >
                    Re-verify
                  </button>
                  <button
                    type="button"
                    onClick={() => void remove(c.id)}
                    className="text-xs text-destructive hover:text-destructive underline underline-offset-2"
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">No cloud providers connected yet.</p>
        )}
      </div>
    </section>
  );
}


function McpSection() {
  // Pre-fill the JSON with the operator's actual token from localStorage —
  // same source the rest of the SPA uses. Falls back to a placeholder so
  // the snippet is still copy-able and clearly marked as "fill this in"
  // for users who reach this card while signed out (rare; RequireAuth
  // wraps the route, but be defensive).
  const storedToken = typeof window !== 'undefined'
    ? window.localStorage.getItem('authToken')
    : null;
  const apiBaseUrl = typeof window !== 'undefined'
    ? window.location.origin
    : 'http://localhost:8000';

  const [readonly, setReadonly] = useState(false);
  const [revealToken, setRevealToken] = useState(false);
  const [copied, setCopied] = useState(false);

  // Build the Claude Desktop / Cursor MCP config block. Keep it stable
  // across re-renders so the textarea height doesn't jitter when the
  // user toggles the readonly switch.
  const tokenForJson = revealToken && storedToken ? storedToken : '<your-watchtower-api-token>';
  const env: Record<string, string> = {
    WATCHTOWER_API_BASE_URL: apiBaseUrl,
    WATCHTOWER_API_TOKEN: tokenForJson,
  };
  if (readonly) env.WATCHTOWER_AGENT_READONLY = 'true';

  const configJson = JSON.stringify(
    {
      mcpServers: {
        watchtower: {
          command: 'watchtower-mcp',
          env,
        },
      },
    },
    null,
    2,
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(configJson);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Older browsers / non-secure contexts can't write the clipboard
      // silently; select-all the textarea instead so the user can ⌘C.
      const el = document.getElementById('mcp-config-json') as HTMLTextAreaElement | null;
      el?.select();
    }
  };

  return (
    <section className="rounded-xl border border-border bg-card overflow-hidden">
      <header className="px-5 py-4 border-b border-border bg-muted/30 flex items-center justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Connect Claude Desktop / Cursor</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Drive WatchTower from your AI chat client via the Model Context Protocol — list projects, trigger deploys, manage domains, sync DNS, without opening this dashboard.
          </p>
        </div>
        <span className="text-xs uppercase tracking-wide font-semibold text-purple-700 bg-purple-100 rounded px-2 py-0.5 shrink-0">
          MCP
        </span>
      </header>

      <div className="px-5 py-4 flex flex-col gap-4 text-sm">
        <ol className="text-xs text-foreground/90 space-y-1 list-decimal list-inside">
          <li>
            Install the MCP extra: <code className="bg-muted rounded px-1.5 py-0.5 font-mono text-xs">pip install watchtower-podman[mcp]</code>
          </li>
          <li>
            Paste the JSON below into your client's MCP config file:
            <ul className="list-disc list-inside ml-4 mt-1 text-muted-foreground">
              <li><span className="font-mono text-xs">~/Library/Application Support/Claude/claude_desktop_config.json</span> (macOS)</li>
              <li><span className="font-mono text-xs">%APPDATA%\Claude\claude_desktop_config.json</span> (Windows)</li>
              <li>Cursor: Settings → MCP servers</li>
            </ul>
          </li>
          <li>Restart your client. The 12 WatchTower tools appear in the MCP panel.</li>
        </ol>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={readonly}
              onChange={(e) => setReadonly(e.target.checked)}
              className="h-3.5 w-3.5"
            />
            Read-only mode (hides trigger_deployment, toggles, DNS sync)
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={revealToken}
              onChange={(e) => setRevealToken(e.target.checked)}
              className="h-3.5 w-3.5"
              disabled={!storedToken}
            />
            Inline my real token
            {!storedToken && (
              <span className="text-muted-foreground">(no session token found — sign in first)</span>
            )}
          </label>
        </div>

        <div className="relative">
          <textarea
            id="mcp-config-json"
            readOnly
            value={configJson}
            rows={Math.min(14, configJson.split('\n').length)}
            className="w-full font-mono text-xs leading-snug bg-muted border border-border rounded-md px-3 py-2 resize-none focus:outline-none focus:ring-1 focus:ring-blue-500"
            onClick={(e) => (e.target as HTMLTextAreaElement).select()}
          />
          <button
            onClick={copy}
            className="absolute top-2 right-2 text-xs px-2.5 py-1 rounded border border-border bg-card hover:bg-muted transition-colors"
          >
            {copied ? '✓ Copied' : 'Copy'}
          </button>
        </div>

        {revealToken && storedToken && (
          <p className="text-xs text-accent bg-accent/10 border border-accent/25 rounded px-3 py-2">
            ⚠ Your real API token is now visible in the JSON above. Anyone with this token can deploy as you — treat it like a password and don't share screenshots.
          </p>
        )}
      </div>
    </section>
  );
}

const Integrations = () => {
  const [data, setData] = useState<IntegrationsPayload | null>(null);
  const [installCmds, setInstallCmds] = useState<InstallCommands | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [statusRes, cmdsRes] = await Promise.allSettled([
        apiClient.get('/runtime/integrations/status'),
        apiClient.get('/runtime/integrations/install-commands'),
      ]);
      if (statusRes.status === 'fulfilled') {
        setData(statusRes.value.data as IntegrationsPayload);
      }
      if (cmdsRes.status === 'fulfilled') {
        setInstallCmds(cmdsRes.value.data as InstallCommands);
      }
      if (statusRes.status === 'rejected') {
        setError('Could not load integration status. Is the API reachable?');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const podman = data?.podman;
  const docker = data?.docker;
  const tailscale = data?.tailscale;
  const cloudflared = data?.cloudflared;
  const coolify = data?.coolify;
  const nginx = data?.nginx;
  const cmds = installCmds?.commands ?? {};

  const connectedCount = [
    podman?.installed,
    docker?.daemon_available,
    tailscale?.connected,
    cloudflared?.authenticated,
    coolify?.installed,
    nginx?.running,
  ].filter(Boolean).length;

  return (
    <div className="flex-1 overflow-auto bg-muted">
      <header
        className="px-4 sm:px-6 lg:px-8 py-4 flex items-center justify-between border-b sticky top-0 z-10 backdrop-blur-sm"
        style={{ borderColor: 'hsl(var(--border-soft))', background: 'hsl(var(--surface-soft) / 0.9)' }}
      >
        <div>
          <h1 className="text-lg font-semibold text-foreground">Integrations</h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            {loading
              ? 'Checking connections…'
              : `${connectedCount} of 6 connected`}
          </p>
        </div>
        <button
          onClick={() => void load()}
          disabled={loading}
          className="px-3 py-1.5 rounded-lg border border-border text-xs text-foreground/90 hover:bg-muted transition-colors disabled:opacity-50"
        >
          {loading ? '…' : '↻ Refresh'}
        </button>
      </header>

      <main className="px-4 sm:px-6 lg:px-8 py-6 space-y-6 max-w-5xl mx-auto w-full">
        {error && (
          <div className="rounded-xl border border-amber-300 bg-accent/10 px-4 py-3 text-sm text-accent">
            ⚠ {error}
          </div>
        )}

        {/* Health bar */}
        {!loading && data && (
          <div className="flex items-center gap-2 flex-wrap">
            {[
              { label: 'Podman', ok: podman?.installed ?? false },
              { label: 'Docker', ok: docker?.daemon_available ?? false },
              { label: 'Tailscale', ok: tailscale?.connected ?? false },
              { label: 'Cloudflare', ok: cloudflared?.authenticated ?? false },
              { label: 'Coolify', ok: coolify?.installed ?? false },
              { label: 'Nginx', ok: nginx?.running ?? false },
            ].map(({ label, ok }) => (
              <span
                key={label}
                className={`flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full border font-medium ${
                  ok
                    ? 'bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 border-emerald-500/30'
                    : 'bg-muted text-muted-foreground border-border'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${ok ? 'bg-emerald-500' : 'bg-muted-foreground/40'}`} />
                {label}
              </span>
            ))}
          </div>
        )}

        {/* Watchdogs + auto-update — the autonomy story */}
        <section>
          <h2 className="text-sm font-semibold text-foreground mb-3">Autonomous Operation</h2>
          <div className="space-y-3">
            <WatchdogCard podmanInstalled={podman?.installed ?? false} />
            <WatchTowerServiceCard />
            <WatchtowerConfigCard />
          </div>
        </section>

        {/* Integration cards */}
        <section>
          <h2 className="text-sm font-semibold text-foreground mb-3">Container Runtimes</h2>
          <div className="space-y-3">
            <IntegrationCard
              icon="🦭"
              name="Podman"
              category="Containers"
              description="Daemonless container engine. WatchTower deploys apps as Podman containers. The watchdog above ensures containers survive reboots."
              connected={podman?.installed ?? false}
              badgeLabel={podman?.installed ? `${podman.running_containers} running` : 'Not installed'}
              version={podman?.version ?? null}
              detail={
                podman?.sample_containers.length
                  ? `Containers: ${podman.sample_containers.map((c) => c.name).join(', ')}`
                  : undefined
              }
              installCmds={cmds['podman']}
              extra={podman?.installed ? (
                <ServiceControls
                  service="podman"
                  // On Mac/Windows we read "running" from podman machine
                  // state instead — but the existing field is good enough
                  // for the start/stop button visibility heuristic.
                  running={podman.running_containers > 0}
                  // enable/disable removed in 1.10: on Mac/Windows the
                  // start/stop now drives `podman machine`, which has no
                  // boot-persistence concept. Linux still uses systemd
                  // under the hood; if you need persistence there, use
                  // the Podman watchdog card above.
                  supportedActions={['start', 'stop', 'restart']}
                  onDone={() => void load()}
                />
              ) : undefined}
            />
            <IntegrationCard
              icon="🐳"
              name="Docker"
              category="Containers"
              description="Docker container runtime. Can be used alongside Podman. Daemon must be running for deployments."
              connected={docker?.daemon_available ?? false}
              badgeLabel={
                docker?.installed
                  ? docker.daemon_available
                    ? `Daemon up · ${docker.running_containers} running`
                    : 'Installed (daemon down)'
                  : 'Not installed'
              }
              version={docker?.version ?? null}
              detail={
                docker?.sample_containers.length
                  ? `Containers: ${docker.sample_containers.map((c) => c.name).join(', ')}`
                  : undefined
              }
              installCmds={cmds['docker']}
              extra={docker?.installed ? (
                <ServiceControls
                  service="docker"
                  running={docker.daemon_available}
                  // enable/disable removed in 1.10: Docker Desktop on
                  // Mac/Win has no boot-persistence concept the
                  // backend can toggle; on Linux the user can wire
                  // systemd themselves if they want it.
                  supportedActions={['start', 'stop', 'restart']}
                  onDone={() => void load()}
                />
              ) : undefined}
            />
          </div>
        </section>

        <section>
          <h2 className="text-sm font-semibold text-foreground mb-3">Networking & Proxy</h2>
          <div className="space-y-3">
            <IntegrationCard
              icon="🌐"
              name="Tailscale"
              category="VPN / Mesh"
              description="Zero-config VPN mesh. Connects your machines securely without opening firewall ports. WatchTower nodes use Tailscale IPs for safe SSH access."
              connected={tailscale?.connected ?? false}
              badgeLabel={
                tailscale?.connected
                  ? `Connected · ${tailscale.ip}`
                  : tailscale?.installed
                    ? 'Installed (not connected)'
                    : 'Not installed'
              }
              version={tailscale?.version ?? null}
              detail={tailscale?.hostname ? `Hostname: ${tailscale.hostname}` : null}
              installCmds={cmds['tailscale']}
              extra={tailscale?.installed ? (
                <ServiceControls
                  service="tailscale"
                  running={tailscale.connected}
                  supportedActions={['start', 'stop', 'enable', 'disable']}
                  onDone={() => void load()}
                />
              ) : undefined}
            />
            <IntegrationCard
              icon="☁️"
              name="Cloudflare Tunnel"
              category="Tunnel / CDN"
              description="Expose local services to the internet without opening firewall ports. Routes traffic through Cloudflare's network for DDoS protection and SSL."
              connected={cloudflared?.authenticated ?? false}
              badgeLabel={
                cloudflared?.authenticated
                  ? `${cloudflared.tunnels.length} tunnel${cloudflared.tunnels.length !== 1 ? 's' : ''}`
                  : cloudflared?.installed
                    ? 'Installed (not authenticated)'
                    : 'Not installed'
              }
              version={cloudflared?.version ?? null}
              detail={
                cloudflared?.tunnels.length
                  ? `Tunnels: ${cloudflared.tunnels.map((t) => t.name).join(', ')}`
                  : cloudflared?.auth_hint
                    ? cloudflared.auth_hint
                    : null
              }
              installCmds={cmds['cloudflared']}
              extra={cloudflared?.installed ? (
                <ServiceControls
                  service="cloudflared"
                  running={cloudflared.authenticated}
                  supportedActions={['start', 'stop', 'restart', 'enable', 'disable']}
                  onDone={() => void load()}
                />
              ) : undefined}
            />
            <IntegrationCard
              icon="🔀"
              name="Nginx"
              category="Reverse Proxy"
              description="High-performance web server and reverse proxy. Routes HTTP/HTTPS traffic to your containers and handles SSL termination."
              connected={nginx?.running ?? false}
              badgeLabel={
                nginx?.installed
                  ? nginx.running
                    ? 'Running'
                    : 'Installed (stopped)'
                  : 'Not installed'
              }
              version={nginx?.version ?? null}
              detail={
                nginx?.installed
                  ? nginx.config_test_ok
                    ? 'Config test: OK'
                    : `Config issue: ${nginx.config_test_output ?? 'unknown'}`
                  : null
              }
              installCmds={cmds['nginx']}
              extra={nginx?.installed ? (
                <ServiceControls
                  service="nginx"
                  running={nginx.running}
                  supportedActions={['start', 'stop', 'restart', 'enable', 'disable']}
                  onDone={() => void load()}
                />
              ) : undefined}
            />
          </div>
        </section>

        <section>
          <h2 className="text-sm font-semibold text-foreground mb-3">Platform</h2>
          <div className="space-y-3">
            <IntegrationCard
              icon="❄️"
              name="Coolify"
              category="PaaS"
              description="Self-hosted PaaS alternative to Heroku/Netlify. Manages app deployments, databases, and services with a web UI. Works alongside WatchTower for full control."
              connected={coolify?.installed ?? false}
              badgeLabel={
                coolify?.installed
                  ? `Detected via ${coolify.source ?? 'unknown'}`
                  : 'Not detected'
              }
              version={coolify?.version ?? null}
              installCmds={cmds['coolify']}
              extra={coolify?.installed ? (
                <ServiceControls
                  service="coolify"
                  running={coolify.installed}
                  supportedActions={['start', 'stop', 'restart']}
                  onDone={() => void load()}
                />
              ) : undefined}
            />
          </div>
        </section>

        {/* Cloud account connections — separate from local-tool detection
            since these are credential-based (API tokens), not binary
            checks. Phase 1 covers Cloudflare; Phase 2/3/4 use these
            tokens for DNS / Load Balancer / Tunnel automation. */}
        <CloudflareSection />

        {/* Phase 5: cloud provider credentials for auto-provisioning.
            Sits alongside Cloudflare since it's the same "give us an
            API token, we'll manage external infra" shape. */}
        <CloudProviderSection />

        {/* AI-chat control plane — sits next to Cloudflare because it's
            credential-based like the other integrations above. */}
        <McpSection />

        {/* How they work together */}
        <section className="rounded-xl border border-blue-500/30 bg-blue-500/15 p-5">
          <h2 className="text-sm font-semibold text-foreground mb-2">How these work together</h2>
          <div className="space-y-2">
            {[
              {
                icon: '1',
                text: 'Podman (or Docker) runs your app containers. The Watchdog ensures they restart automatically on reboot.',
              },
              {
                icon: '2',
                text: 'Nginx terminates SSL and routes traffic to the right container by hostname.',
              },
              {
                icon: '3',
                text: 'Tailscale gives all your WatchTower nodes a private IP — no firewall changes needed for SSH.',
              },
              {
                icon: '4',
                text: 'Cloudflare Tunnel exposes your app securely to the public internet without opening any ports.',
              },
              {
                icon: '5',
                text: 'Coolify provides a PaaS-style UI on top — WatchTower handles the automation and monitoring layer.',
              },
            ].map(({ icon, text }) => (
              <div key={icon} className="flex items-start gap-3 text-xs text-foreground/90">
                <span className="w-5 h-5 rounded-full bg-blue-600 text-white text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">
                  {icon}
                </span>
                {text}
              </div>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
};

export default Integrations;
