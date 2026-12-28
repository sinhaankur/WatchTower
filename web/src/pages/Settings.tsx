import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import apiClient from '@/lib/api';
import AIAutonomyCard from '@/components/AIAutonomyCard';
import EmailCard from '@/components/EmailCard';
import BackupDestinationsCard from '@/components/BackupDestinationsCard';
import DiagnosticsCard from '@/components/DiagnosticsCard';
import OrgWebhooksCard from '@/components/OrgWebhooksCard';
import { ErrorBoundary } from '@/components/ErrorBoundary';

/**
 * Isolate each Settings card: a bug in one card renders a small inline
 * "section unavailable" notice instead of white-screening the whole page
 * (the previous behaviour — one card's `X.map` crash took down all of Settings).
 */
function CardBoundary({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <ErrorBoundary
      fallback={(_err, reset) => (
        <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-5 text-sm">
          <p className="font-medium text-destructive">{name} couldn’t load.</p>
          <p className="text-destructive mt-1 text-xs">The rest of Settings is fine.</p>
          <button
            onClick={reset}
            className="mt-3 px-3 py-1.5 rounded-md border border-destructive/40 bg-card text-destructive text-xs font-medium hover:bg-red-500/15"
          >
            Retry
          </button>
        </div>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
import {
  useVSCodeStatus,
  useUpdateCheck,
  isAutoUpdateCheckEnabled,
  setAutoUpdateCheckEnabled,
  queryKeys,
} from '@/hooks/queries';

type DependencyStatus = {
  platform: string;
  arch: string;
  appVersion: string;
  python: { found: boolean; command: string | null; version: string | null; isStub: boolean };
  podman: { found: boolean; version: string | null; source: string | null };
  dataDir: string;
  backendLogPath: string | null;
};

type NixpacksStatus = {
  available: boolean;
  source: string;
  path: string | null;
  version: string | null;
  expected_version: string;
  version_drift: boolean;
  platform_supported: boolean;
};

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => { void navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1800); }}
      className="text-xs px-2 py-0.5 rounded border border-border hover:border-accent/50 text-muted-foreground hover:text-foreground transition-colors"
    >
      {copied ? 'Copied!' : 'Copy'}
    </button>
  );
}

function VSCodeCard() {
  // React Query handles fetch / cache / loading / error / unmount-cancel.
  // status is undefined while loading, then either the payload or undefined on error.
  const { data: status, isLoading: loading } = useVSCodeStatus();
  const [openLoading, setOpenLoading] = useState(false);
  const [openResult, setOpenResult] = useState<{ ok: boolean; msg: string } | null>(null);

  const openRoot = async () => {
    if (!status) return;
    setOpenLoading(true);
    setOpenResult(null);
    try {
      await apiClient.post('/runtime/integrations/vscode/open', { path: status.root_dir });
      setOpenResult({ ok: true, msg: `Opened ${status.root_dir} in VS Code` });
    } catch (e: unknown) {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Failed to open VS Code';
      setOpenResult({ ok: false, msg });
    } finally {
      setOpenLoading(false);
    }
  };

  const os = navigator.userAgent.includes('Mac') ? 'macos' : navigator.userAgent.includes('Win') ? 'windows' : 'linux';

  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-retro">
      {/* Header */}
      <div className="flex items-center gap-3 mb-4">
        <div className="w-9 h-9 rounded-lg border border-border bg-[#007ACC] flex items-center justify-center shadow-retro">
          <svg width="18" height="18" viewBox="0 0 100 100" fill="none">
            <path d="M74.9 13.3L51.7 38.6 31.4 22.6 13.3 33.2v33.6l18.1 10.6 20.3-16 23.2 25.3L87 75.5V24.5L74.9 13.3zM31.4 60.8l-9-5.4V44.6l9-5.4 13 10.8-13 10.8z" fill="white"/>
          </svg>
        </div>
        <div>
          <h2 className="text-sm font-semibold text-foreground">VS Code Integration</h2>
          <p className="text-xs text-muted-foreground">Connect your editor to WatchTower projects</p>
        </div>
        {!loading && (
          <span className={`ml-auto text-xs px-2 py-0.5 rounded-full border font-medium ${
            status?.installed
              ? 'border-emerald-300 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400'
              : 'border-amber-300 bg-accent/10 text-accent'
          }`}>
            {status?.installed ? `Installed · ${status.version ?? 'VS Code'}` : 'Not detected on host'}
          </span>
        )}
      </div>

      {/* Two-column grid */}
      <div className="grid md:grid-cols-2 gap-4">

        {/* Open project on server */}
        <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-3">
          <p className="text-xs font-semibold text-foreground uppercase tracking-wide">Open on Server</p>
          <p className="text-xs text-muted-foreground">
            Launch VS Code on the WatchTower host machine via the <code className="font-mono bg-muted px-1 rounded">code</code> CLI.
            Works when VS Code is installed server-side (e.g., SSH session or local machine).
          </p>
          {status && (
            <div className="flex items-center gap-2 p-2 rounded bg-muted border border-border">
              <code className="text-xs font-mono text-foreground/90 flex-1 truncate">{status.root_dir}</code>
              <CopyButton text={`code ${status.root_dir}`} />
            </div>
          )}
          <button
            onClick={() => void openRoot()}
            disabled={openLoading || !status?.installed}
            className="w-full py-2 rounded-lg border border-border bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold shadow-retro transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {openLoading ? 'Opening…' : 'Open WatchTower in VS Code'}
          </button>
          {openResult && (
            <p className={`text-xs ${openResult.ok ? 'text-emerald-500 dark:text-emerald-400' : 'text-destructive'}`}>{openResult.msg}</p>
          )}
        </div>

        {/* Deep link / client-side */}
        <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-3">
          <p className="text-xs font-semibold text-foreground uppercase tracking-wide">Open via Browser Deep Link</p>
          <p className="text-xs text-muted-foreground">
            Open any GitHub repo or local folder directly in your <em>local</em> VS Code
            using the <code className="font-mono bg-muted px-1 rounded">vscode://</code> URL scheme.
          </p>
          <div className="space-y-2">
            <div>
              <p className="text-xs text-muted-foreground mb-1">Repo → Clone in VS Code</p>
              <div className="flex items-center gap-2 p-2 rounded bg-muted border border-border">
                <code className="text-xs font-mono text-muted-foreground flex-1 truncate">vscode://vscode.git/clone?url=https://github.com/…</code>
                <CopyButton text="vscode://vscode.git/clone?url=https://github.com/owner/repo" />
              </div>
            </div>
            <div>
              <p className="text-xs text-muted-foreground mb-1">Local folder</p>
              <div className="flex items-center gap-2 p-2 rounded bg-muted border border-border">
                <code className="text-xs font-mono text-muted-foreground flex-1 truncate">vscode://file/path/to/folder</code>
                <CopyButton text="vscode://file/path/to/folder" />
              </div>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Your project cards show an <strong>"Open in VS Code"</strong> button using these links automatically.
          </p>
        </div>

        {/* Remote SSH */}
        <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-3">
          <p className="text-xs font-semibold text-foreground uppercase tracking-wide">Remote — SSH</p>
          <p className="text-xs text-muted-foreground">
            Edit files directly on the WatchTower host using VS Code Remote — SSH extension.
            Install it from the VS Code marketplace, then connect to your host.
          </p>
          <div className="space-y-1.5">
            {[
              { step: '1', text: 'Install "Remote - SSH" extension in VS Code' },
              { step: '2', text: 'Press ⌘/Ctrl+Shift+P → "Remote-SSH: Connect to Host"' },
              { step: '3', text: 'Enter: user@your-watchtower-host' },
              { step: '4', text: 'Open /path/to/your/project in the remote window' },
            ].map(({ step, text }) => (
              <div key={step} className="flex items-start gap-2">
                <span className="w-4 h-4 rounded bg-primary text-foreground text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">{step}</span>
                <p className="text-xs text-foreground/90">{text}</p>
              </div>
            ))}
          </div>
          <a
            href="vscode:extension/ms-vscode-remote.remote-ssh"
            className="inline-flex items-center gap-1.5 text-xs text-destructive hover:text-destructive font-medium"
          >
            Install Remote — SSH →
          </a>
        </div>

        {/* Install instructions */}
        {!loading && !status?.installed && (
          <div className="rounded-lg border border-amber-300 bg-accent/10 p-4 space-y-2">
            <p className="text-xs font-semibold text-accent uppercase tracking-wide">Install VS Code on Host</p>
            <p className="text-xs text-accent">{status?.install_instructions[os] ?? 'Visit https://code.visualstudio.com/download'}</p>
            <div className="flex items-center gap-2 p-2 rounded bg-card border border-accent/25 mt-1">
              <code className="text-xs font-mono text-foreground/90 flex-1">sudo snap install --classic code</code>
              <CopyButton text="sudo snap install --classic code" />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function UpdateCheckCard() {
  const [autoCheck, setAutoCheckState] = useState<boolean>(() => isAutoUpdateCheckEnabled());
  const [updating, setUpdating] = useState(false);
  const qc = useQueryClient();
  const { data, isFetching, refetch, error } = useUpdateCheck({ autoCheck });

  const handleToggleAuto = (next: boolean) => {
    setAutoCheckState(next);
    setAutoUpdateCheckEnabled(next);
    if (next) void refetch();
  };

  const handleCheckNow = async () => {
    // Force a live re-fetch from GitHub (backend bypasses its hourly cache
    // when force=true), then warm the regular query so the banner / card
    // update without an extra round-trip.
    const fresh = (await apiClient.get(`/runtime/version?force=true`)).data;
    qc.setQueryData(queryKeys.updateCheck, fresh);
  };

  const handleUpdateNow = async () => {
    if (!data?.has_update) return;
    const electron = (window as any).electronAPI;
    if (electron?.updateNow) {
      setUpdating(true);
      try {
        await electron.updateNow(data.release_url);
      } finally {
        setUpdating(false);
      }
      return;
    }
    // Browser / non-Electron: send the user to the release page.
    if (data.release_url) window.open(data.release_url, '_blank', 'noopener,noreferrer');
  };

  const isElectron = typeof window !== 'undefined' && Boolean((window as any).electronAPI);

  const current = data?.current ?? '—';
  const latest = data?.latest;
  const checked = data?.checked_at ? new Date(data.checked_at).toLocaleString() : null;

  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-retro">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-9 h-9 rounded-lg border border-border bg-foreground flex items-center justify-center shadow-retro">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="23 4 23 10 17 10" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
        </div>
        <div className="flex-1 min-w-0">
          <h2 className="text-sm font-semibold text-foreground">WatchTower Updates</h2>
          <p className="text-xs text-muted-foreground">
            Current version <span className="font-mono text-foreground/90">{current}</span>
            {latest && latest !== current && (
              <> · Latest <span className="font-mono text-foreground/90">{latest}</span></>
            )}
          </p>
        </div>
        {data?.has_update ? (
          <span className="text-xs px-2 py-0.5 rounded-full border font-medium border-amber-300 bg-accent/10 text-accent">
            Update available
          </span>
        ) : data?.latest ? (
          <span className="text-xs px-2 py-0.5 rounded-full border font-medium border-emerald-300 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400">
            Up to date
          </span>
        ) : null}
      </div>

      {data?.has_update && (
        <div className="rounded-lg border border-accent/25 bg-accent/10 p-3 mb-3 flex items-start gap-3">
          <div className="flex-1">
            <p className="text-xs text-accent">
              <strong>{data.release_name ?? `v${data.latest}`}</strong> is available.
            </p>
            <p className="text-xs text-accent mt-0.5">
              {isElectron
                ? 'Click Update Now to download and install in the background — the app will restart when ready.'
                : 'Open the release page to download the new build.'}
            </p>
          </div>
          {data.release_url && (
            <a
              href={data.release_url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs px-3 py-1.5 rounded-lg border border-amber-700 bg-card text-accent hover:bg-amber-500/15 font-medium shrink-0"
            >
              Release notes →
            </a>
          )}
          <button
            type="button"
            onClick={() => void handleUpdateNow()}
            disabled={updating}
            className="text-xs px-3 py-1.5 rounded-lg border border-amber-800 bg-amber-700 hover:bg-amber-800 text-white font-semibold shadow-[1px_1px_0_0_#92400e] disabled:opacity-60 disabled:cursor-wait shrink-0"
          >
            {updating ? 'Updating…' : isElectron ? 'Update Now' : 'Open release →'}
          </button>
        </div>
      )}

      {error && (
        <p className="text-xs text-destructive mb-3">
          Could not reach GitHub to check for updates.
        </p>
      )}
      {data?.error && (
        <p className="text-xs text-accent mb-3">{data.error}</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs text-foreground/90 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={autoCheck}
            onChange={(e) => handleToggleAuto(e.target.checked)}
            className="w-3.5 h-3.5 accent-slate-800"
          />
          Check for updates automatically
        </label>
        <div className="flex items-center gap-3">
          {checked && (
            <span className="text-xs text-muted-foreground" title={`Last checked ${checked}`}>
              Checked {checked}
            </span>
          )}
          <button
            onClick={() => void handleCheckNow()}
            disabled={isFetching}
            className="text-xs px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-muted text-foreground font-medium shadow-retro disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isFetching ? 'Checking…' : 'Check for Updates'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Install commands surfaced in the System tab when Python is missing
// or the watchtower-podman package isn't importable.
//
// We use pipx on macOS + Linux because raw `pip install --user` fails
// on PEP 668 systems (Ubuntu 24.04+, Debian 12+, Fedora 38+, brew
// Python 3.13+) with "externally-managed-environment". pipx is the
// modern recommended path for installing Python applications without
// touching the system Python — same isolation, same end result, but
// works on every distro since 2023.
//
// Windows is unchanged; the python.org installer doesn't enforce PEP 668.
function pythonInstallCommand(platform: string): string {
  if (platform === 'darwin') return 'brew install pipx && pipx install watchtower-podman';
  if (platform === 'win32') return 'py -3 -m pip install watchtower-podman';
  return 'sudo apt install -y python3 pipx && pipx install watchtower-podman';
}

function podmanInstallCommand(platform: string): string {
  if (platform === 'darwin') return 'brew install podman && podman machine init && podman machine start';
  if (platform === 'win32') return 'winget install -e --id RedHat.Podman';
  return 'sudo apt install -y podman';
}

function nixpacksInstallCommand(platform: string): string {
  if (platform === 'darwin') return 'brew install nixpacks';
  if (platform === 'win32') return '# Nixpacks does not ship a Windows binary — use WSL2 or run from a Linux/macOS host.';
  return 'curl -sSL https://nixpacks.com/install.sh | bash';
}

type DepRowProps = {
  label: string;
  found: boolean;
  detail?: string | null;
  installCmd?: string;
  hint?: string;
  required: boolean;
};

function DepRow({ label, found, detail, installCmd, hint, required }: DepRowProps) {
  const okBadge = (
    <span className="text-xs px-2 py-0.5 rounded-full border font-medium border-emerald-300 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400">
      Found
    </span>
  );
  const missingBadge = (
    <span className={`text-xs px-2 py-0.5 rounded-full border font-medium ${
      required
        ? 'border-destructive/40 bg-destructive/10 text-destructive'
        : 'border-amber-300 bg-accent/10 text-accent'
    }`}>
      {required ? 'Missing (required)' : 'Missing (optional)'}
    </span>
  );

  return (
    <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-2">
      <div className="flex items-center gap-2">
        <p className="text-xs font-semibold text-foreground uppercase tracking-wide flex-1">{label}</p>
        {found ? okBadge : missingBadge}
      </div>
      {detail && <p className="text-xs font-mono text-foreground/90 truncate" title={detail}>{detail}</p>}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      {!found && installCmd && (
        <div className="flex items-center gap-2 p-2 rounded bg-muted border border-border">
          <code className="text-xs font-mono text-foreground/90 flex-1 truncate" title={installCmd}>
            {installCmd}
          </code>
          <CopyButton text={installCmd} />
        </div>
      )}
    </div>
  );
}

function SystemCard() {
  const electron = (typeof window !== 'undefined' ? (window as unknown as { electronAPI?: {
    getDependencyStatus?: () => Promise<DependencyStatus>;
    relaunchApp?: () => Promise<unknown>;
    openErrorReport?: (payload: { message?: string }) => Promise<{ ok: boolean; error?: string }>;
  } }).electronAPI : undefined);

  const [dep, setDep] = useState<DependencyStatus | null>(null);
  const [nixpacks, setNixpacks] = useState<NixpacksStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [reportSending, setReportSending] = useState(false);
  const [reportResult, setReportResult] = useState<{ ok: boolean; msg: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [d, n] = await Promise.all([
          electron?.getDependencyStatus?.() ?? Promise.resolve(null),
          apiClient.get('/runtime/nixpacks-status').then(r => r.data as NixpacksStatus).catch(() => null),
        ]);
        if (cancelled) return;
        setDep(d ?? null);
        setNixpacks(n);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [electron]);

  const handleRecheck = async () => {
    if (electron?.relaunchApp) {
      await electron.relaunchApp();
      // App will quit; nothing else to do.
      return;
    }
    // Browser fallback: just reload, it's the closest thing to a relaunch we have.
    window.location.reload();
  };

  const handleSendReport = async () => {
    setReportSending(true);
    setReportResult(null);
    try {
      if (electron?.openErrorReport) {
        const res = await electron.openErrorReport({});
        setReportResult(res.ok
          ? { ok: true, msg: 'Mail client opened with diagnostics — review and send.' }
          : { ok: false, msg: res.error ?? 'Could not open mail client.' });
      } else {
        // Browser fallback: plain mailto without diagnostics.
        window.open('mailto:sinhaankur@ymail.com?subject=WatchTower%20bug%20report', '_blank');
        setReportResult({ ok: true, msg: 'Mail client opened.' });
      }
    } finally {
      setReportSending(false);
    }
  };

  const platform = dep?.platform ?? (
    typeof navigator !== 'undefined'
      ? (navigator.userAgent.includes('Mac') ? 'darwin' : navigator.userAgent.includes('Win') ? 'win32' : 'linux')
      : 'linux'
  );

  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-retro">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-9 h-9 rounded-lg border border-border bg-foreground flex items-center justify-center shadow-retro">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <path d="M9 9h6v6H9z" />
          </svg>
        </div>
        <div className="flex-1 min-w-0">
          <h2 className="text-sm font-semibold text-foreground">System</h2>
          <p className="text-xs text-muted-foreground">
            {dep
              ? <>WatchTower {dep.appVersion} · {dep.platform} ({dep.arch})</>
              : 'Dependencies and diagnostics'}
          </p>
        </div>
        {!electron && (
          <span className="text-xs px-2 py-0.5 rounded-full border font-medium border-border bg-muted text-muted-foreground">
            Browser mode
          </span>
        )}
      </div>

      {loading && <p className="text-xs text-muted-foreground">Probing system…</p>}

      {!loading && (
        <>
          <div className="grid md:grid-cols-2 gap-3 mb-4">
            <DepRow
              label="Python 3.8+"
              required
              found={dep?.python.found ?? false}
              detail={dep?.python.command ? `${dep.python.command}${dep.python.version ? ` · ${dep.python.version}` : ''}` : null}
              hint={dep?.python.isStub
                ? 'macOS Command Line Tools placeholder detected — install a real Python below.'
                : !dep?.python.found ? 'Required to run the WatchTower backend.' : undefined}
              installCmd={pythonInstallCommand(platform)}
            />

            <DepRow
              label="Container runtime"
              required={false}
              found={dep?.podman.found ?? false}
              detail={dep?.podman.found ? `${dep.podman.source} · ${dep.podman.version}` : null}
              hint={!dep?.podman.found ? 'Optional. Needed for local container builds and the App Center deploy flow.' : undefined}
              installCmd={podmanInstallCommand(platform)}
            />

            <DepRow
              label="Nixpacks"
              required={false}
              found={nixpacks?.available ?? false}
              detail={nixpacks?.available
                ? `${nixpacks.source}${nixpacks.version ? ` · ${nixpacks.version}` : ''}${nixpacks.version_drift ? ` (expected ${nixpacks.expected_version})` : ''}`
                : null}
              hint={!nixpacks?.platform_supported
                ? 'Nixpacks does not publish a Windows binary — use WSL2 or run from Linux/macOS.'
                : !nixpacks?.available
                  ? 'Optional. Auto-detects buildpacks for projects without a Dockerfile.'
                  : undefined}
              installCmd={nixpacks?.platform_supported === false ? undefined : nixpacksInstallCommand(platform)}
            />

            {dep?.backendLogPath && (
              <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-2">
                <p className="text-xs font-semibold text-foreground uppercase tracking-wide">Backend log</p>
                <div className="flex items-center gap-2 p-2 rounded bg-muted border border-border">
                  <code className="text-xs font-mono text-foreground/90 flex-1 truncate" title={dep.backendLogPath}>
                    {dep.backendLogPath}
                  </code>
                  <CopyButton text={dep.backendLogPath} />
                </div>
                <p className="text-xs text-muted-foreground">
                  Attached automatically when you send an error report.
                </p>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-border">
            <div className="flex flex-col">
              <p className="text-xs text-foreground/90">
                Installed something just now? Recheck restarts the app so PATH refreshes.
              </p>
              {reportResult && (
                <p className={`text-xs mt-1 ${reportResult.ok ? 'text-emerald-500 dark:text-emerald-400' : 'text-destructive'}`}>
                  {reportResult.msg}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => void handleSendReport()}
                disabled={reportSending}
                className="text-xs px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-muted text-foreground font-medium shadow-retro disabled:opacity-50"
                title="Open mail client with diagnostics pre-filled — sent to the maintainer for fixing."
              >
                {reportSending ? 'Opening…' : 'Send Error Report'}
              </button>
              <button
                onClick={() => void handleRecheck()}
                className="text-xs px-3 py-1.5 rounded-lg border border-border bg-primary hover:bg-primary/90 text-primary-foreground font-semibold shadow-retro"
              >
                Recheck (restarts app)
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

type BackupStatus = {
  supported: boolean;
  reason_unsupported: string | null;
  has_secret_key: boolean;
  has_database_file: boolean;
  ready_for_backup: boolean;
  can_export: boolean;
};

function BackupCard() {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void apiClient
      .get('/runtime/backup/status')
      .then(r => { if (!cancelled) setStatus(r.data); })
      .catch(() => { if (!cancelled) setStatus(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const handleDownload = async () => {
    setDownloading(true);
    setDownloadError(null);
    try {
      // Need responseType: blob so axios doesn't try to JSON-parse the
      // gzip stream. Filename comes from the Content-Disposition header
      // the backend sets.
      const r = await apiClient.get('/runtime/backup/export', { responseType: 'blob' });
      const disposition = r.headers['content-disposition'] as string | undefined;
      const match = disposition?.match(/filename="?([^"]+)"?/);
      const filename = match?.[1] ?? 'watchtower-backup.tar.gz';
      const blob = new Blob([r.data], { type: 'application/gzip' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
        ?? 'Could not download backup. Check the System log.';
      setDownloadError(msg);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-retro">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-9 h-9 rounded-lg border border-border bg-foreground flex items-center justify-center shadow-retro">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </div>
        <div className="flex-1 min-w-0">
          <h2 className="text-sm font-semibold text-foreground">Backup & Restore</h2>
          <p className="text-xs text-muted-foreground">
            Export the encryption key + database so you can recover from disk loss.
          </p>
        </div>
      </div>

      {loading && <p className="text-xs text-muted-foreground">Checking backup status…</p>}

      {!loading && status && !status.supported && (
        <div className="rounded-lg border border-amber-300 bg-accent/10 p-3">
          <p className="text-xs text-accent">
            This install uses a non-SQLite database. Use your database's native backup tool
            (e.g. <code className="font-mono bg-card px-1 rounded">pg_dump</code>) and back up
            <code className="font-mono bg-card px-1 rounded">~/.watchtower/secret.key</code> separately.
            In-app backup is SQLite-only in v1.
          </p>
        </div>
      )}

      {!loading && status && status.supported && (
        <>
          <div className="rounded-lg border border-amber-300 bg-accent/10 p-3 mb-3">
            <p className="text-xs text-accent font-medium">⚠ Contains credentials</p>
            <p className="text-xs text-accent mt-0.5">
              The backup file contains your Fernet encryption key plus the SQLite database
              with all encrypted secrets (GitHub PATs, SSH keys, env var values). Store it
              somewhere as secure as your password manager — anyone with this file can
              decrypt every secret on this install.
            </p>
          </div>

          <div className="grid sm:grid-cols-2 gap-3">
            <div className="rounded-lg border border-border bg-muted/20 p-3 space-y-2">
              <p className="text-xs font-semibold text-foreground uppercase tracking-wide">Backup contents</p>
              <ul className="text-xs text-foreground/90 space-y-1">
                <li>{status.has_secret_key ? '✓' : '○'} <code className="font-mono">secret.key</code> (Fernet master key)</li>
                <li>{status.has_database_file ? '✓' : '○'} <code className="font-mono">watchtower.db</code> (SQLite database)</li>
              </ul>
              {!status.ready_for_backup && (
                <p className="text-xs text-muted-foreground italic">
                  Fresh install — nothing to back up yet. Create a project or sign in to populate state.
                </p>
              )}
            </div>

            <div className="rounded-lg border border-border bg-muted/20 p-3 space-y-2">
              <p className="text-xs font-semibold text-foreground uppercase tracking-wide">Restore (manual)</p>
              <p className="text-xs text-foreground/90">
                Restore is manual in v1. Stop WatchTower, extract the tarball over your{' '}
                <code className="font-mono">~/.watchtower/</code> directory, restart.
              </p>
              <code className="block text-xs font-mono bg-muted rounded px-2 py-1 text-foreground/90">
                tar -xzf watchtower-backup-*.tar.gz -C ~/.watchtower/
              </code>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-border mt-3">
            {downloadError && <p className="text-xs text-destructive flex-1">{downloadError}</p>}
            {!downloadError && (
              <p className="text-xs text-muted-foreground flex-1">
                Suggested cadence: once a week, or after every major project change.
              </p>
            )}
            <button
              onClick={() => void handleDownload()}
              disabled={downloading || !status.ready_for_backup || !status.can_export}
              className="text-xs px-3 py-1.5 rounded-lg border border-border bg-primary hover:bg-primary/90 text-primary-foreground font-semibold shadow-retro disabled:opacity-50 disabled:cursor-not-allowed"
              title={
                !status.can_export
                  ? "Requires can_manage_team permission on this org"
                  : !status.ready_for_backup
                    ? "No state to back up yet — create a project first"
                    : "Download a tarball with secret.key + watchtower.db"
              }
            >
              {downloading ? 'Preparing…' : 'Download backup'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ── Storage: show + reclaim build-cache disk that accumulates over time. ──────
type StorageInfo = {
  build_dir: string;
  reclaimable_bytes: number;
  reclaimable_human: string;
  breakdown: { label: string; path: string; bytes: number; human: string }[];
};

function StorageCard() {
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [includeCaches, setIncludeCaches] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiClient.get<StorageInfo>('/runtime/storage');
      setInfo(res.data);
    } catch {
      setInfo(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const clear = async () => {
    setClearing(true);
    setNote(null);
    try {
      const res = await apiClient.post<{ freed_human: string }>(
        `/runtime/storage/clear?include_caches=${includeCaches}`,
      );
      setNote(`Freed ${res.data.freed_human}.`);
      await load();
    } catch {
      setNote('Could not clear the cache. Try again.');
    } finally {
      setClearing(false);
    }
  };

  const nothingToClear = !info || info.reclaimable_bytes === 0;

  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-retro">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-9 h-9 rounded-lg border border-border bg-foreground flex items-center justify-center shadow-retro">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <ellipse cx="12" cy="5" rx="9" ry="3" />
            <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
            <path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3" />
          </svg>
        </div>
        <div className="flex-1 min-w-0">
          <h2 className="text-sm font-semibold text-foreground">Storage</h2>
          <p className="text-xs text-muted-foreground">Reclaim disk from old build files</p>
        </div>
        <button
          onClick={() => void load()}
          disabled={loading}
          className="text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
        >
          {loading ? '…' : '↻ Refresh'}
        </button>
      </div>

      {loading && <p className="text-xs text-muted-foreground">Measuring…</p>}

      {!loading && info && (
        <>
          <div className="flex items-baseline justify-between mb-3">
            <span className="text-2xl font-bold text-foreground tabular-nums">{info.reclaimable_human}</span>
            <span className="text-xs text-muted-foreground">reclaimable</span>
          </div>
          <div className="space-y-1.5 mb-4">
            {info.breakdown.map((b) => (
              <div key={b.path} className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">{b.label}</span>
                <span className="text-muted-foreground tabular-nums">{b.human}</span>
              </div>
            ))}
          </div>

          <label className="flex items-center gap-2 text-xs text-muted-foreground mb-3 cursor-pointer">
            <input
              type="checkbox"
              checked={includeCaches}
              onChange={(e) => setIncludeCaches(e.target.checked)}
              className="rounded border-border"
            />
            Also clear package caches <span className="text-muted-foreground">(next build re-downloads)</span>
          </label>

          <button
            onClick={() => void clear()}
            disabled={clearing || nothingToClear}
            className="w-full rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold py-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {clearing ? 'Clearing…' : nothingToClear ? 'Nothing to clear' : 'Clear build cache'}
          </button>

          {note && <p className="text-xs text-muted-foreground mt-2 text-center">{note}</p>}
          <p className="text-xs text-muted-foreground mt-3">
            Only removes repo clones under <span className="font-mono">{info.build_dir}</span>. Your projects,
            databases, and backups are never touched.
          </p>
        </>
      )}

      {!loading && !info && (
        <p className="text-xs text-muted-foreground">Storage info unavailable.</p>
      )}
    </div>
  );
}

const Settings = () => {
  const navigate = useNavigate();

  return (
    <div className="flex-1 overflow-auto bg-muted">
      <header
        className="px-4 sm:px-6 lg:px-8 py-4 border-b flex items-center justify-between"
        style={{ borderColor: 'hsl(var(--border-soft))' }}
      >
        <div>
          <h1 className="text-lg font-semibold text-foreground">Settings</h1>
          <p className="text-xs text-muted-foreground mt-0.5">Configure your WatchTower instance</p>
        </div>
        <button
          onClick={() => navigate('/report-bug')}
          className="text-xs px-3 py-1.5 rounded border border-border text-muted-foreground hover:text-foreground hover:border-accent/50 transition-colors"
          title="Send a bug report with diagnostics attached"
        >
          Report Bug
        </button>
      </header>

      <main className="px-4 sm:px-6 lg:px-8 py-6 max-w-4xl mx-auto w-full space-y-4">

        {/* Each card is error-isolated: one failing card shows an inline
            notice, not a blank Settings page. */}
        <CardBoundary name="Updates"><UpdateCheckCard /></CardBoundary>
        <CardBoundary name="AI & Autonomy"><AIAutonomyCard /></CardBoundary>
        <CardBoundary name="Email"><EmailCard /></CardBoundary>
        <CardBoundary name="Org notifications"><OrgWebhooksCard /></CardBoundary>
        <CardBoundary name="Diagnostics"><DiagnosticsCard /></CardBoundary>
        <CardBoundary name="System"><SystemCard /></CardBoundary>
        <CardBoundary name="Storage"><StorageCard /></CardBoundary>
        <CardBoundary name="Backup & Restore"><BackupCard /></CardBoundary>
        <CardBoundary name="Off-host backups"><BackupDestinationsCard /></CardBoundary>
        <CardBoundary name="VS Code"><VSCodeCard /></CardBoundary>

      </main>
    </div>
  );
};

export default Settings;
