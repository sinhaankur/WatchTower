import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import apiClient from '@/lib/api';
import { trackEvent } from '@/lib/analytics';
import { Button } from '@/components/ui/button';
import BrandLogo from '@/components/BrandLogo';
import { Spinner } from '@/components/Spinner';

type AuthStatus = {
  oauth?: {
    github_configured?: boolean;
    missing?: string[];
  };
  device_flow?: {
    github_configured?: boolean;
  };
  api_token?: {
    configured?: boolean;
  };
  dev_auth?: {
    allow_insecure?: boolean;
  };
  installation?: {
    owner_mode_enabled?: boolean;
  };
  recommended?: 'oauth' | 'device_flow' | 'api_token';
};

type ContextResponse = {
  user?: {
    name?: string | null;
    email?: string | null;
  };
};

type LoggedInUser = {
  name?: string;
  email?: string;
  isTest?: boolean;
  // Distinguishes which auth method actually completed. Was previously
  // hardcoded as "GitHub" in the success screen, which lied for users
  // who signed in via API token, dev mode, or device flow.
  method?: 'github_oauth' | 'github_device_flow' | 'api_token' | 'guest' | 'dev';
};

// Debug-only affordances (e.g. "Test logged-in success screen") only
// appear in dev builds. Production bundles strip them.
const IS_DEV: boolean = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);

/**
 * Live countdown for the GitHub Device Flow code.
 * GitHub gives a 15-minute window; without a visible timer, users
 * walk away and discover the expiration only at the moment the
 * polling silently fails.
 */
function DeviceFlowCountdown({ started, expiresIn }: { started: number; expiresIn: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const remaining = Math.max(0, Math.floor(expiresIn - (now - started) / 1000));
  const m = Math.floor(remaining / 60);
  const s = String(remaining % 60).padStart(2, '0');
  // Last 60 seconds gets a red highlight so the user knows time's running out.
  const tone = remaining <= 60 ? 'text-destructive font-semibold' : 'text-muted-foreground';
  return (
    <span className={`tabular-nums ${tone}`}>
      {remaining > 0 ? `expires in ${m}:${s}` : 'expired'}
    </span>
  );
}

const Login = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [oidcStatus, setOidcStatus] = useState<{ configured: boolean; provider_name?: string | null } | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  // Other-ways-to-sign-in (guest, dev, API token) collapsed by default
  // so the GitHub button is the unmistakable primary CTA. Earlier UI
  // gave each method a full-width button which made guest mode "take
  // over" and pushed users into the wrong path on first run.
  const [showAdvanced, setShowAdvanced] = useState(false);
  const oauthReady = Boolean(authStatus?.oauth?.github_configured);
  const deviceFlowReady = Boolean(authStatus?.device_flow?.github_configured);

  // Device Flow state
  const [deviceFlow, setDeviceFlow] = useState<null | {
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    device_code: string;
    expires_in: number;
    interval: number;
    started: number;
  }>(null);
  const [devicePolling, setDevicePolling] = useState(false);

  const [loggedInUser, setLoggedInUser] = useState<LoggedInUser | null>(null);

  const resolveNextPath = useCallback(() => {
    const fromState = (location.state as { from?: string } | null)?.from;
    const fromQuery = searchParams.get('next') || undefined;
    const candidate = fromQuery || fromState || '/';
    if (!candidate.startsWith('/') || candidate.startsWith('//')) return '/';
    if (candidate === '/login') return '/';
    return candidate;
  }, [location.state, searchParams]);

  const showSuccessAndRedirect = useCallback((user: LoggedInUser, delayMs = 1600, nextPath?: string) => {
    setLoggedInUser(user);
    const target = nextPath || '/';
    window.setTimeout(() => navigate(target, { replace: true }), delayMs);
  }, [navigate]);

  const resolveUserFromContext = useCallback(async (): Promise<LoggedInUser> => {
    try {
      const resp = await apiClient.get<ContextResponse>('/context');
      const name = resp.data?.user?.name || undefined;
      const email = resp.data?.user?.email || undefined;
      return { name, email };
    } catch {
      return { name: 'Authenticated user' };
    }
  }, []);

  useEffect(() => {
    const testLoginEnabled = searchParams.get('test_login') === '1';
    const nextPath = resolveNextPath();
    if (testLoginEnabled) {
      setLoggedInUser({ name: 'Test User', email: 'test@example.com', isTest: true });
      return;
    }

    // Respect explicit sign-out: if the user just clicked "Sign out", the
    // sentinel sits in localStorage and we DO NOT auto-re-authenticate
    // from VITE_API_TOKEN — that would silently bounce them back to the
    // dashboard and make sign-out feel broken. Sentinel persists until
    // a new sign-in succeeds.
    const explicitlySignedOut = localStorage.getItem('wt:explicitlySignedOut') === '1';

    const hydrateExistingSession = async (token: string) => {
      localStorage.setItem('authToken', token);
      // Hydration counts as a successful sign-in — clear the sign-out
      // sentinel so the next launch can auto-login again.
      localStorage.removeItem('wt:explicitlySignedOut');
      const user = await resolveUserFromContext();
      showSuccessAndRedirect(user, 1800, nextPath);
    };

    if (explicitlySignedOut) {
      // Don't auto-login. The user must click an explicit sign-in button,
      // which clears the sentinel via hydrateExistingSession.
      return;
    }

    // Auto-login: Electron injects VITE_API_TOKEN into the Vite process at launch.
    // If present, store it and go straight to the dashboard.
    const injectedToken = (import.meta as any).env?.VITE_API_TOKEN as string | undefined;
    if (injectedToken && injectedToken.trim()) {
      void hydrateExistingSession(injectedToken.trim());
      return;
    }

    const existing = localStorage.getItem('authToken');
    if (existing) {
      void hydrateExistingSession(existing);
    }
  }, [resolveNextPath, resolveUserFromContext, searchParams, showSuccessAndRedirect]);

  useEffect(() => {
    const loadAuthStatus = async () => {
      setStatusLoading(true);
      try {
        const [resp, oidcResp] = await Promise.all([
          apiClient.get('/auth/status'),
          apiClient.get('/auth/oidc/status').catch(() => null),
        ]);
        const status = resp.data as AuthStatus;
        setAuthStatus(status);
        if (oidcResp) {
          setOidcStatus(oidcResp.data as { configured: boolean; provider_name?: string | null });
        }
      } catch {
        setAuthStatus(null);
      } finally {
        setStatusLoading(false);
      }
    };

    void loadAuthStatus();
  }, [navigate]);

  const continueWithToken = async () => {
    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setError('Enter an API token first.');
      return;
    }

    setLoading(true);
    setError('');
    try {
      localStorage.setItem('authToken', trimmed);
      localStorage.removeItem('wt:explicitlySignedOut');
      const user = await resolveUserFromContext();
      trackEvent('login', { method: 'api_token' });
      showSuccessAndRedirect({ ...user, method: 'api_token' }, 1600, resolveNextPath());
    } catch {
      localStorage.removeItem('authToken');
      // Specific error guidance — the most common cause is users
      // pasting a GitHub PAT (because the field used to be labeled
      // that way). Tell them what shape the token should take.
      setError(
        'Token did not authenticate. This field accepts the server\'s ' +
        '`WATCHTOWER_API_TOKEN` (set when WatchTower was installed) — ' +
        'NOT a GitHub Personal Access Token. If you need GitHub auth, ' +
        'use the "Sign in with GitHub" button above instead.'
      );
      setLoading(false);
    }
  };

  const devAutoLogin = async () => {
    setLoading(true);
    setError('');
    try {
      const devToken = 'dev-' + Math.random().toString(36).slice(2, 10);
      localStorage.setItem('authToken', devToken);
      localStorage.removeItem('wt:explicitlySignedOut');
      const user = await resolveUserFromContext();
      trackEvent('login', { method: 'dev_auto' });
      showSuccessAndRedirect({ ...user, method: 'dev' }, 1600, resolveNextPath());
    } catch {
      localStorage.removeItem('authToken');
      setError('Dev auto-login failed. Check that WATCHTOWER_ALLOW_INSECURE_DEV_AUTH=true on the server.');
      setLoading(false);
    }
  };

  const continueAsGuest = async () => {
    setLoading(true);
    setError('');
    try {
      // The guest endpoint mints a signed session for the shared local
      // "Guest" identity. No GitHub OAuth required, but the server gates
      // privileged operations (remote node creation, etc.) on the
      // is_github_authenticated flag.
      const resp = await apiClient.post<{ token: string; user: { name?: string; email?: string } }>(
        '/auth/guest'
      );
      const token = resp.data?.token;
      if (!token) throw new Error('Guest session token missing');
      localStorage.setItem('authToken', token);
      localStorage.removeItem('wt:explicitlySignedOut');
      trackEvent('login', { method: 'guest' });
      showSuccessAndRedirect(
        { name: resp.data.user?.name ?? 'Guest', email: resp.data.user?.email, method: 'guest' },
        1200,
        resolveNextPath(),
      );
    } catch (e: unknown) {
      localStorage.removeItem('authToken');
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || 'Guest mode is unavailable. Sign in with GitHub or use an API token.');
      setLoading(false);
    }
  };

  const loginWithGitHub = async () => {
    setLoading(true);
    setError('');
    try {
      const redirectUri = `${window.location.origin}/oauth/github/login/callback`;
      const fromState = (location.state as { from?: string } | null)?.from;
      const fromQuery = searchParams.get('next') || undefined;
      const nextPath = fromQuery || fromState || '/';

      const baseUrl = (import.meta as any).env?.VITE_API_URL || '/api';
      const cleanBase = String(baseUrl).replace(/\/+$/, '');

      let loginUrl = `${cleanBase}/auth/github/login`;
      if (!cleanBase.endsWith('/api')) {
        loginUrl = `${cleanBase}/api/auth/github/login`;
      }

      const params = new URLSearchParams({
        redirect_uri: redirectUri,
        next_path: nextPath,
      });
      const oauthUrl = `${loginUrl}?${params.toString()}`;

      // Inside Electron: open a popup BrowserWindow so the main window stays alive.
      const electron = (window as any).electronAPI;
      if (electron?.openOAuth) {
        electron.openOAuth(oauthUrl);
        trackEvent('login', { method: 'github_oauth' });
        setLoading(false);
      } else {
        trackEvent('login', { method: 'github_oauth' });
        window.location.assign(oauthUrl);
      }
    } catch {
      setError('Unable to start GitHub login. Ask your administrator to configure GitHub OAuth on the server, or use Device Flow / API token sign-in below.');
      setLoading(false);
    }
  };

  const loginWithOidc = async () => {
    setLoading(true);
    setError('');
    try {
      const redirectUri = `${window.location.origin}/oauth/oidc/login/callback`;
      const fromState = (location.state as { from?: string } | null)?.from;
      const fromQuery = searchParams.get('next') || undefined;
      const nextPath = fromQuery || fromState || '/';

      const baseUrl = (import.meta as any).env?.VITE_API_URL || '/api';
      const cleanBase = String(baseUrl).replace(/\/+$/, '');
      let loginUrl = `${cleanBase}/auth/oidc/login`;
      if (!cleanBase.endsWith('/api')) {
        loginUrl = `${cleanBase}/api/auth/oidc/login`;
      }

      const params = new URLSearchParams({ redirect_uri: redirectUri, next_path: nextPath });
      const oauthUrl = `${loginUrl}?${params.toString()}`;

      const electron = (window as any).electronAPI;
      if (electron?.openOAuth) {
        electron.openOAuth(oauthUrl);
        trackEvent('login', { method: 'oidc' });
        setLoading(false);
      } else {
        trackEvent('login', { method: 'oidc' });
        window.location.assign(oauthUrl);
      }
    } catch {
      setError('Unable to start SSO login. Ask your administrator to check the OIDC configuration.');
      setLoading(false);
    }
  };

  const startGitHubDeviceFlow = async () => {
    setError('');
    setLoading(true);
    try {
      const resp = await apiClient.post('/auth/github/device/start', {});
      const data = resp.data as {
        user_code: string;
        verification_uri: string;
        verification_uri_complete?: string;
        device_code: string;
        expires_in: number;
        interval: number;
      };
      setDeviceFlow({ ...data, started: Date.now() });
      trackEvent('login', { method: 'github_device_flow_start' });
      // Open the GitHub verification page in the user's REAL browser.
      // Device flow (github.com/login/device) is designed around the browser
      // where you're already signed into GitHub — NOT a fresh in-app popup.
      // (openOAuth opens an Electron popup gated by an origin allowlist, which
      // silently blocked github.com/login/device → "sign-in didn't open the
      // browser". openExternal uses shell.openExternal = the system browser.)
      const url = data.verification_uri_complete || data.verification_uri;
      const electron = (window as any).electronAPI;
      if (electron?.openExternal) {
        void electron.openExternal(url);
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    } catch (e: any) {
      const detail = e?.response?.data?.detail || 'Could not start GitHub Device Flow.';
      setError(detail);
    } finally {
      setLoading(false);
    }
  };

  const cancelDeviceFlow = () => {
    setDeviceFlow(null);
    setDevicePolling(false);
  };

  const copyUserCode = async () => {
    if (!deviceFlow?.user_code) return;
    try {
      await navigator.clipboard.writeText(deviceFlow.user_code);
    } catch {
      // ignore
    }
  };

  // Poll the device flow endpoint while we have an active flow
  useEffect(() => {
    if (!deviceFlow) return;
    let cancelled = false;
    setDevicePolling(true);

    const poll = async () => {
      if (cancelled) return;
      const elapsed = (Date.now() - deviceFlow.started) / 1000;
      if (elapsed > deviceFlow.expires_in) {
        setDevicePolling(false);
        setError('Device code expired. Click "Sign in with GitHub" again.');
        setDeviceFlow(null);
        return;
      }
      try {
        const resp = await apiClient.post('/auth/github/device/poll', {
          device_code: deviceFlow.device_code,
        });
        const data = resp.data as {
          status?: string;
          token?: string;
          interval?: number;
          user?: { name?: string; email?: string };
        };
        if (cancelled) return;
        if (data.status === 'success' && data.token) {
          localStorage.setItem('authToken', data.token);
          localStorage.removeItem('wt:explicitlySignedOut');
          setDevicePolling(false);
          setDeviceFlow(null);
          trackEvent('login', { method: 'github_device_flow_success' });
          showSuccessAndRedirect(
            { name: data.user?.name, email: data.user?.email, method: 'github_device_flow' },
            1400,
            resolveNextPath()
          );
          return;
        }
        if (data.status === 'access_denied') {
          setDevicePolling(false);
          setDeviceFlow(null);
          setError('GitHub authorization was denied.');
          return;
        }
        // authorization_pending or slow_down — wait then poll again
        const wait = (data.status === 'slow_down' && data.interval ? data.interval : deviceFlow.interval) * 1000;
        setTimeout(poll, wait);
      } catch (e: any) {
        if (cancelled) return;
        const detail = e?.response?.data?.detail || 'Polling failed.';
        setError(detail);
        setDevicePolling(false);
        setDeviceFlow(null);
      }
    };

    const t = setTimeout(poll, deviceFlow.interval * 1000);
    return () => {
      cancelled = true;
      clearTimeout(t);
      setDevicePolling(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceFlow?.device_code]);

  // Note: GitHub PAT generation buttons used to live above the API
  // token input. They were misleading (the API token field is for
  // WATCHTOWER_API_TOKEN, NOT for a GitHub PAT) and have been removed.
  // Users who need a GitHub PAT for private-repo access link it from
  // Settings → Integrations after signing in via OAuth/Device Flow.

  // Determine if the server has anything configured at all
  const apiTokenConfigured = Boolean(authStatus?.api_token?.configured);
  const nothingConfigured = !statusLoading && authStatus && !oauthReady && !deviceFlowReady && !apiTokenConfigured && !authStatus?.dev_auth?.allow_insecure;

  return (
    <div className="min-h-screen flex items-center justify-center px-6 bg-transparent">
      <div className="w-full max-w-md rounded-2xl px-8 py-10 text-center border border-border bg-card/95 backdrop-blur-sm shadow-sm fade-in-up">
        {loggedInUser ? (
          <div className="space-y-6 py-8">
            <div className="flex justify-center">
              <div className="w-16 h-16 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center animate-pulse">
                <svg viewBox="0 0 16 16" width="32" height="32" className="fill-emerald-600 dark:fill-emerald-400" aria-hidden="true">
                  <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
                </svg>
              </div>
            </div>
            <div>
              <h2 className="text-2xl font-bold text-foreground mb-2">✓ Logged In</h2>
              <p className="text-sm text-muted-foreground">
                {loggedInUser.name
                  ? `Welcome, ${loggedInUser.name}!`
                  : (() => {
                      // Truthful default: reflect the actual auth method
                      // instead of hardcoding "GitHub" for paths that
                      // weren't (api_token, dev, guest).
                      switch (loggedInUser.method) {
                        case 'github_oauth':
                        case 'github_device_flow':
                          return 'Successfully authenticated with GitHub';
                        case 'api_token':
                          return 'Signed in with API token';
                        case 'guest':
                          return 'Signed in as Guest';
                        case 'dev':
                          return 'Signed in via dev-mode auto-login';
                        default:
                          return 'Authenticated';
                      }
                    })()}
              </p>
              {loggedInUser.email && (
                <p className="text-xs text-muted-foreground mt-1">{loggedInUser.email}</p>
              )}
            </div>
            {loggedInUser.isTest ? (
              <div className="space-y-3">
                <p className="text-xs text-accent bg-accent/10 border border-accent/25 rounded-md px-3 py-2">
                  Test mode enabled. This confirms the post-login success UI without redirect.
                </p>
                <div className="flex gap-2 justify-center">
                  <Button
                    onClick={() => setLoggedInUser(null)}
                    variant="outline"
                    className="rounded-lg"
                  >
                    Back to Sign In
                  </Button>
                  <Button
                    onClick={() => navigate('/', { replace: true })}
                    className="rounded-lg bg-slate-900 hover:bg-slate-800 text-white"
                  >
                    Continue to Dashboard
                  </Button>
                </div>
              </div>
            ) : (
              <div className="text-xs text-muted-foreground">
                Redirecting to dashboard...
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="mb-4 flex justify-center">
              <BrandLogo size="lg" withLabel subtitle="Secure Team Access" />
            </div>
            <h1 className="text-2xl font-semibold mb-2 text-foreground">Sign in to WatchTower</h1>
            <p className="text-sm text-muted-foreground mb-3">
              Use GitHub to authenticate, or enter the server's API token below.
            </p>
            <details className="mb-5 text-left text-xs text-muted-foreground">
              <summary className="cursor-pointer hover:text-foreground/90 text-center">Why does WatchTower need a sign-in?</summary>
              <div className="mt-2 px-2 space-y-1.5 text-muted-foreground">
                <p>WatchTower deploys your projects across machines you own. To do that safely it needs to know <strong>who</strong> triggered each action.</p>
                <p><strong>If you sign in with GitHub:</strong> WatchTower can clone your repos (including private ones if you authorize it later), attribute audit-log entries to your real identity, and deploy under team-scoped permissions.</p>
                <p><strong>If you use the API token:</strong> WatchTower runs locally as the operator who installed the server. Most single-user desktop installs work this way.</p>
                <p>WatchTower never reads or stores your GitHub password. OAuth and Device Flow both happen on github.com, not here.</p>
              </div>
            </details>
            {/* Debug-only affordance — vite strips this in production builds. */}
            {IS_DEV && (
            <div className="mb-4">
              <button
                type="button"
                onClick={() => setLoggedInUser({ name: 'Test User', email: 'test@example.com', isTest: true })}
                className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2"
              >
                Test logged-in success screen
              </button>
            </div>
            )}

        {/* Server-not-configured is a real blocker (no auth method works
            at all), so it stays prominent. The dev-mode + owner-mode
            advisories used to live here as full warning blocks; they're
            now collapsed under "Server status" at the bottom of the
            card so they don't compete with the primary sign-in CTA. */}
        {nothingConfigured && (
            <div className="text-left text-sm mb-5 rounded-lg border border-accent/25 bg-accent/10 px-4 py-3 space-y-1">
            <p className="font-medium text-accent">⚠ Server setup required</p>
            <p className="text-accent text-xs">
              Set <code className="font-mono bg-accent/15 px-1 rounded">WATCHTOWER_API_TOKEN</code> on the server, or configure GitHub OAuth to enable secure team sign-in.
            </p>
            </div>
        )}

        {error && (
            <div className="text-sm text-destructive border border-destructive/30 bg-destructive/10 rounded-lg px-3 py-2.5 mb-4 text-left">
            {error}
            </div>
        )}

        {/* Auth methods */}
        {statusLoading ? (
            <div className="py-6 flex items-center justify-center gap-2 text-muted-foreground text-sm">
            <span className="inline-block w-4 h-4 border-2 border-border border-t-primary rounded-full animate-spin" />
            Checking server…
            </div>
          ) : (
          <>
            {/* GitHub OAuth — PRIMARY auth method */}
            <div className="space-y-3 mb-4">
              {!oauthReady && !deviceFlowReady && (
                  <div className="text-left text-xs rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-blue-600 dark:text-blue-300 mb-3">
                  <p className="font-medium text-blue-700 dark:text-blue-200 mb-1">GitHub sign-in not set up yet</p>
                  <p>
                    Ask your administrator to configure GitHub login on the server.
                    {' '}You can still sign in with the server's API token below in the meantime.
                  </p>
                  <p className="mt-1 text-blue-600">
                    <a
                      href="https://github.com/sinhaankur/WatchTower#github-authentication"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:underline"
                    >
                      Setup guide →
                    </a>
                  </p>
                  </div>
              )}

              {/* Device Flow active panel */}
              {deviceFlow ? (
                <div className="text-left rounded-xl border border-border bg-muted px-4 py-4 space-y-3">
                  <p className="text-sm font-semibold text-foreground">Authorize WatchTower on GitHub</p>
                  <ol className="list-decimal list-inside text-xs text-foreground/90 space-y-1">
                    <li>
                      Your browser should open{' '}
                      <button
                        type="button"
                        onClick={() => {
                          const url = deviceFlow.verification_uri_complete || deviceFlow.verification_uri;
                          const el = (window as any).electronAPI;
                          if (el?.openExternal) void el.openExternal(url);
                          else window.open(url, '_blank', 'noopener,noreferrer');
                        }}
                        className="font-mono text-primary underline underline-offset-2 hover:text-primary/80"
                      >
                        {deviceFlow.verification_uri}
                      </button>
                      {' '}— if not, click it.
                    </li>
                    <li>Enter the code below if it isn’t pre-filled</li>
                    <li>Approve access — this page signs you in automatically</li>
                  </ol>
                  <div className="flex items-center justify-between bg-card border border-border rounded-lg px-4 py-3">
                    <code className="text-2xl font-mono tracking-widest font-bold text-foreground">
                      {deviceFlow.user_code}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copyUserCode()}
                      className="text-xs text-muted-foreground hover:text-foreground underline"
                    >
                      Copy
                    </button>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="inline-block w-3 h-3 border-2 border-border border-t-primary rounded-full animate-spin" />
                    <span className="flex-1">{devicePolling ? 'Waiting for GitHub authorization…' : 'Starting…'}</span>
                    <DeviceFlowCountdown started={deviceFlow.started} expiresIn={deviceFlow.expires_in} />
                  </div>
                  <div className="flex gap-2">
                    <a
                      href={deviceFlow.verification_uri_complete || deviceFlow.verification_uri}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex-1 text-center text-xs bg-slate-900 hover:bg-slate-800 text-white rounded-md px-3 py-2"
                    >
                      Reopen GitHub
                    </a>
                    <button
                      type="button"
                      onClick={cancelDeviceFlow}
                      className="text-xs border border-border hover:bg-muted text-foreground/90 rounded-md px-3 py-2"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <Button
                    onClick={() => {
                      // If neither method is configured, the button is
                      // visually disabled but we still want to surface
                      // *why* — open the setup guide instead of being
                      // a silent no-op (which previously read as "the
                      // button doesn't work").
                      if (!oauthReady && !deviceFlowReady) {
                        window.open(
                          'https://github.com/sinhaankur/WatchTower#github-authentication',
                          '_blank',
                          'noopener,noreferrer',
                        );
                        return;
                      }
                      if (deviceFlowReady) {
                        void startGitHubDeviceFlow();
                      } else {
                        void loginWithGitHub();
                      }
                    }}
                    disabled={loading}
                    className={`w-full rounded-lg gap-2 py-6 text-base font-semibold flex items-center justify-center ${
                      (oauthReady || deviceFlowReady)
                        ? 'bg-slate-900 hover:bg-slate-800 text-white'
                        : 'bg-muted text-foreground/90 hover:bg-border border border-border'
                    }`}
                    title={
                      (oauthReady || deviceFlowReady)
                        ? undefined
                        : 'GitHub OAuth/Device Flow is not configured on this server. Click for setup instructions.'
                    }
                  >
                    {loading ? (
                        <span className="inline-flex items-center gap-2">
                          <Spinner size={16} label="Connecting" />
                          Connecting to GitHub…
                        </span>
                    ) : (
                        <span className="inline-flex items-center gap-2">
                        <svg viewBox="0 0 16 16" width="20" height="20" fill="currentColor" aria-hidden="true">
                          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
                        </svg>
                        <span>{(oauthReady || deviceFlowReady) ? 'Sign in with GitHub' : 'GitHub sign-in not set up — see setup guide'}</span>
                        </span>
                    )}
                  </Button>

                  {/* Generic OIDC / SSO — shown only when the operator has
                      configured a provider (Google, GitLab, Okta, …). Sits
                      right under GitHub as a co-equal primary option. */}
                  {oidcStatus?.configured && (
                    <Button
                      onClick={() => void loginWithOidc()}
                      disabled={loading}
                      className="w-full rounded-lg gap-2 py-6 text-base font-semibold flex items-center justify-center bg-slate-900 hover:bg-slate-800 text-white"
                    >
                      <span className="inline-flex items-center gap-2">
                        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                          <path d="M12 2a10 10 0 100 20 10 10 0 000-20zM2 12h20M12 2a15 15 0 010 20M12 2a15 15 0 000 20" strokeLinecap="round" />
                        </svg>
                        <span>Sign in with {oidcStatus.provider_name || 'SSO'}</span>
                      </span>
                    </Button>
                  )}

                  {(oauthReady || deviceFlowReady) ? (
                    <div className="text-xs text-muted-foreground text-center space-y-1">
                      <p>
                        {deviceFlowReady
                          ? '✓ Click → GitHub gives you a short code to enter'
                          : '✓ Click → browser opens GitHub → returns here automatically'}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Method: <span className="font-medium">{deviceFlowReady ? 'Device Flow' : 'OAuth redirect'}</span>
                        {deviceFlowReady && oauthReady && ' (Device Flow preferred — no callback URL needed)'}
                      </p>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground text-center">
                      To enable: set <code className="font-mono bg-muted px-1 rounded">WATCHTOWER_GITHUB_DEVICE_CLIENT_ID</code> in <code className="font-mono bg-muted px-1 rounded">.env</code>, then restart. Sign in with the API token below in the meantime.
                    </p>
                  )}
                </>
              )}
            </div>

            {/* SECONDARY actions — small text links so they don't
                compete with the GitHub sign-in. Earlier versions made
                "Continue as Guest" and "Quick Dev Login" full-width
                buttons, which caused users to default to those paths
                and then get stuck (guest mode can't deploy to remote
                nodes; dev login should never fire in prod). */}
            <div className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="hover:text-foreground underline underline-offset-2"
              >
                {showAdvanced ? 'Hide other options' : 'Other ways to sign in'}
              </button>
            </div>

            {showAdvanced && (
              <div className="mt-4 pt-4 border-t border-border text-left space-y-4">
                {/* Continue as Guest — small, clearly marked as limited. */}
                <div>
                  <button
                    type="button"
                    onClick={() => void continueAsGuest()}
                    disabled={loading}
                    className="text-sm text-foreground/90 hover:text-destructive underline underline-offset-2 disabled:opacity-50"
                  >
                    Continue as Guest →
                  </button>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    No sign-in. Can browse projects + deploy to localhost only. No remote SSH nodes, no team management, no private repos.
                  </p>
                </div>

                {/* Dev mode — only when the server explicitly opts in. */}
                {!statusLoading && authStatus?.dev_auth?.allow_insecure && (
                  <div>
                    <button
                      type="button"
                      onClick={() => void devAutoLogin()}
                      disabled={loading}
                      className="text-sm text-accent hover:text-accent underline underline-offset-2 disabled:opacity-50"
                    >
                      Quick dev login →
                    </button>
                    <p className="text-xs text-accent mt-0.5">
                      ⚠ Server has <code className="font-mono bg-accent/10 px-1 rounded">WATCHTOWER_ALLOW_INSECURE_DEV_AUTH=true</code>. Skip in production.
                    </p>
                  </div>
                )}

                {/* API token — for headless / CI use. The previous big
                    block of explanation moved into a collapsed details
                    so users who don't need it aren't slowed down. */}
                <div>
                  <label htmlFor="api-token" className="block text-sm font-medium text-foreground/90 mb-1">
                    Sign in with server API token
                  </label>
                  <input
                    id="api-token"
                    type="password"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void continueWithToken()}
                    className="w-full rounded-lg border border-border focus:border-primary focus:ring-1 focus:ring-accent/50 bg-card px-3 py-2 text-sm text-foreground outline-none transition"
                    placeholder="WATCHTOWER_API_TOKEN"
                    autoComplete="current-password"
                  />
                  <Button
                    onClick={() => void continueWithToken()}
                    disabled={loading || !tokenInput.trim()}
                    variant="outline"
                    className="w-full mt-2 rounded-lg text-foreground/90"
                  >
                    {loading ? (
                      <span className="inline-flex items-center gap-2 justify-center">
                        <Spinner size={12} label="Verifying" />
                        Verifying…
                      </span>
                    ) : 'Sign in with API token'}
                  </Button>
                  <details className="mt-1.5 text-xs text-muted-foreground">
                    <summary className="cursor-pointer hover:text-foreground/90">What is this?</summary>
                    <div className="mt-1.5 space-y-1 text-muted-foreground">
                      <p>The <code className="font-mono bg-muted px-1 rounded">WATCHTOWER_API_TOKEN</code> set on the server. <strong>Not</strong> a GitHub PAT.</p>
                      <p>If you installed via <code className="font-mono bg-muted px-1 rounded">./run.sh</code>, the dev token is <code className="font-mono bg-muted px-1 rounded">dev-watchtower-token</code>.</p>
                    </div>
                  </details>
                </div>
              </div>
            )}

            {/* Per-login consent line — every sign-in reaffirms agreement.
                The full documents render in the post-login LegalGate and
                live in legal/ on GitHub. */}
            <p className="mt-4 text-xs text-muted-foreground text-center leading-relaxed">
              By signing in you agree to this installation's{' '}
              <a href="https://github.com/sinhaankur/WatchTower/blob/main/legal/TERMS_OF_USE.md" target="_blank" rel="noopener noreferrer" className="underline hover:text-muted-foreground">Terms of Use</a>,{' '}
              <a href="https://github.com/sinhaankur/WatchTower/blob/main/legal/ACCEPTABLE_USE.md" target="_blank" rel="noopener noreferrer" className="underline hover:text-muted-foreground">Acceptable Use Policy</a>, and{' '}
              <a href="https://github.com/sinhaankur/WatchTower/blob/main/legal/PRIVACY.md" target="_blank" rel="noopener noreferrer" className="underline hover:text-muted-foreground">Privacy Policy</a>.
            </p>

            {/* Server-state advisories tucked at the bottom — surfaced
                so the user can see them, but no longer competing with
                the primary CTA. */}
            {!statusLoading && (authStatus?.dev_auth?.allow_insecure || authStatus?.installation?.owner_mode_enabled) && (
              <details className="mt-5 pt-4 border-t border-border text-left text-xs text-muted-foreground">
                <summary className="cursor-pointer hover:text-foreground/90">Server status</summary>
                <div className="mt-2 space-y-2">
                  {authStatus?.dev_auth?.allow_insecure && (
                    <p className="text-accent">⚠ <strong>Insecure dev mode enabled</strong> — set <code className="font-mono bg-accent/10 px-1 rounded">WATCHTOWER_ALLOW_INSECURE_DEV_AUTH=false</code> in production.</p>
                  )}
                  {authStatus?.installation?.owner_mode_enabled && (
                    <p className="text-blue-500 dark:text-blue-400"><strong>Installation ownership is active.</strong> If this is your machine and you're locked out, ask the owner to invite you — or, if you have shell access, run <code className="font-mono bg-blue-500/15 px-1 rounded">watchtower-deploy reset-installation-owner</code> and the next sign-in claims it.</p>
                  )}
                </div>
              </details>
            )}
          </>
          )}
          </>
        )}
      </div>
    </div>
  );
};

export default Login;
