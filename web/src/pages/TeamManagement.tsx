import { useEffect, useMemo, useState } from 'react';
import apiClient from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type ContextResponse = {
  user: {
    id: string;
    email: string;
    name: string;
  };
  organization: {
    id: string;
    name: string;
  };
  membership?: {
    id: string;
    role: string;
    can_manage_team: boolean;
    can_manage_nodes: boolean;
    can_manage_deployments: boolean;
  };
  installation?: {
    owner_mode_enabled?: boolean;
    is_claimed?: boolean;
    owner_user_id?: string | null;
    owner_login?: string | null;
    is_owner?: boolean;
  };
  github_connection?: {
    connected?: boolean;
    provider?: string | null;
    github_username?: string | null;
    managed_by_user_id?: string | null;
    last_synced?: string | null;
  };
};

type TeamMember = {
  id: string;
  email: string;
  role: 'owner' | 'admin' | 'developer' | 'viewer';
  can_create_projects: boolean;
  can_manage_deployments: boolean;
  can_manage_nodes: boolean;
  can_manage_team: boolean;
  is_active: boolean;
};

type GitHubConnection = {
  id: string;
  provider: 'github_com' | 'github_enterprise';
  github_username: string;
  enterprise_name?: string;
  is_primary: boolean;
  is_active: boolean;
  last_synced?: string;
};

const ROLE_META: Record<TeamMember['role'], { label: string; color: string }> = {
  owner:     { label: 'Owner',     color: 'bg-accent/10 text-accent border-accent/25' },
  admin:     { label: 'Admin',     color: 'bg-purple-50 text-purple-700 border-purple-200' },
  developer: { label: 'Developer', color: 'bg-blue-500/15 text-blue-500 dark:text-blue-400 border-blue-500/30' },
  viewer:    { label: 'Viewer',    color: 'bg-muted text-muted-foreground border-border' },
};

const TeamManagement = () => {
  const [orgId, setOrgId] = useState('');
  const [orgName, setOrgName] = useState('');
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [connections, setConnections] = useState<GitHubConnection[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<TeamMember['role']>('developer');
  const [loading, setLoading] = useState(false);
  const [offlineMode, setOfflineMode] = useState(false);
  const [pageError, setPageError] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionSuccess, setActionSuccess] = useState('');
  const [inviting, setInviting] = useState(false);
  const [context, setContext] = useState<ContextResponse | null>(null);
  const [canManageTeam, setCanManageTeam] = useState(false);
  const [currentUserEmail, setCurrentUserEmail] = useState('');
  const [updatingMember, setUpdatingMember] = useState<string | null>(null);
  const [removingMember, setRemovingMember] = useState<string | null>(null);
  const [lastInvite, setLastInvite] = useState<{ url: string; email: string; emailSent: boolean } | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);

  const ownerCount = useMemo(() => members.filter((m) => m.role === 'owner').length, [members]);

  const refreshData = async (currentOrgId: string) => {
    try {
      const [membersResp, connectionsResp] = await Promise.all([
        apiClient.get(`/orgs/${currentOrgId}/team-members`),
        apiClient.get(`/orgs/${currentOrgId}/github-connections`),
      ]);
      setMembers(membersResp.data as TeamMember[]);
      setConnections(connectionsResp.data as GitHubConnection[]);
    } catch {
      // non-fatal
    }
  };

  const loadContext = async () => {
    setLoading(true);
    setPageError('');
    setOfflineMode(false);
    try {
      const ctxResp = await apiClient.get('/context');
      const context = ctxResp.data as ContextResponse;
      setContext(context);
      setOrgId(context.organization.id);
      // Normalize the legacy "WatchTower Developer Organization" placeholder
      // (the org name was auto-derived from the old default user name).
      setOrgName(
        context.organization.name.replace(/^WatchTower Developer\b/, 'Local admin'),
      );
      setCurrentUserEmail(context.user.email);
      setCanManageTeam(context.membership?.can_manage_team ?? true);
      await refreshData(context.organization.id);
    } catch {
      setOfflineMode(true);
      setPageError('Could not connect to the WatchTower server. Check that the API is running and your API token is configured.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadContext();
    // Initial page bootstrap should run once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const inviteMember = async () => {
    if (!orgId || !email.trim()) return;
    setInviting(true);
    setActionError('');
    setActionSuccess('');
    setLastInvite(null);
    setInviteCopied(false);
    try {
      const resp = await apiClient.post(`/orgs/${orgId}/team-members`, {
        email,
        role,
        can_create_projects: true,
        can_manage_deployments: role === 'owner' || role === 'admin',
        can_manage_nodes: role === 'owner' || role === 'admin',
        can_manage_team: role === 'owner' || role === 'admin',
      });
      const body = resp.data as { invitation_url?: string; email_sent?: boolean };
      const invitedEmail = email;
      setEmail('');
      setRole('developer');
      if (body?.invitation_url) {
        setLastInvite({ url: body.invitation_url, email: invitedEmail, emailSent: !!body.email_sent });
      }
      setActionSuccess(
        body?.email_sent
          ? `Invitation email sent to ${invitedEmail}.`
          : `Invite ready for ${invitedEmail} — copy the secure link below to share it.`,
      );
      await refreshData(orgId);
    } catch (err: any) {
      const detail = err?.response?.data?.detail;
      setActionError(detail || 'Failed to invite member. Check the email address and try again.');
    } finally {
      setInviting(false);
    }
  };

  const copyInviteUrl = async () => {
    if (!lastInvite) return;
    try {
      await navigator.clipboard.writeText(lastInvite.url);
      setInviteCopied(true);
      window.setTimeout(() => setInviteCopied(false), 2000);
    } catch {
      // Some browsers block clipboard in non-secure contexts; the textbox stays
      // selectable so the admin can manually copy.
    }
  };

  const updateMemberRole = async (memberId: string, newRole: TeamMember['role']) => {
    setUpdatingMember(memberId);
    setActionError('');
    setActionSuccess('');
    try {
      await apiClient.put(`/team-members/${memberId}`, { role: newRole });
      setActionSuccess('Role updated.');
      await refreshData(orgId);
    } catch {
      setActionError('Failed to update role. Check your permissions.');
    } finally {
      setUpdatingMember(null);
    }
  };

  const deactivateMember = async (memberId: string, memberEmail: string) => {
    if (!window.confirm(`Remove ${memberEmail} from the team?`)) return;
    setRemovingMember(memberId);
    setActionError('');
    setActionSuccess('');
    try {
      await apiClient.delete(`/team-members/${memberId}`);
      setActionSuccess(`${memberEmail} has been removed.`);
      await refreshData(orgId);
    } catch (err: any) {
      const detail = err?.response?.data?.detail;
      setActionError(detail || 'Failed to remove member.');
    } finally {
      setRemovingMember(null);
    }
  };

  const startOAuth = async (provider: 'github_com' | 'github_enterprise') => {
    if (!orgId) return;
    setActionError('');
    try {
      const redirectUri = `${window.location.origin}/oauth/github/callback`;
      const resp = await apiClient.get('/github/oauth/start', {
        params: { org_id: orgId, provider, redirect_uri: redirectUri },
      });
      window.location.href = (resp.data as { authorize_url: string }).authorize_url;
    } catch {
      setActionError('GitHub OAuth setup failed. Ensure GITHUB_OAUTH_CLIENT_ID/GITHUB_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET/GITHUB_CLIENT_SECRET are set on the server.');
    }
  };

  const [patToken, setPatToken] = useState('');
  const [patUsername, setPatUsername] = useState('');
  const [patEnterpriseUrl, setPatEnterpriseUrl] = useState('');
  const [patProvider, setPatProvider] = useState<'github_com' | 'github_enterprise'>('github_com');
  const [savingPat, setSavingPat] = useState(false);

  const savePat = async () => {
    if (!orgId || !patToken.trim() || !patUsername.trim()) {
      setActionError('GitHub username and personal access token are both required.');
      return;
    }
    setSavingPat(true);
    setActionError('');
    setActionSuccess('');
    try {
      await apiClient.post(`/orgs/${orgId}/github-connections`, {
        provider: patProvider,
        github_username: patUsername.trim(),
        github_access_token: patToken.trim(),
        enterprise_url: patProvider === 'github_enterprise' ? patEnterpriseUrl.trim() || undefined : undefined,
        enterprise_name: patProvider === 'github_enterprise' ? patEnterpriseUrl.trim() || undefined : undefined,
        is_primary: connections.length === 0,
      });
      setActionSuccess('Personal access token saved. Private repository deploys will now authenticate with this token.');
      setPatToken('');
      setPatUsername('');
      setPatEnterpriseUrl('');
      await refreshData(orgId);
    } catch (err: any) {
      const detail = err?.response?.data?.detail;
      setActionError(
        detail
          ? `Could not save token: ${detail}`
          : 'Could not save token. The server may need WATCHTOWER_SECRET_KEY configured to encrypt secrets, or you may not have admin permissions.',
      );
    } finally {
      setSavingPat(false);
    }
  };

  const removeConnection = async (connectionId: string, label: string) => {
    if (!window.confirm(`Remove the GitHub connection for ${label}?`)) return;
    setActionError('');
    setActionSuccess('');
    try {
      await apiClient.delete(`/github-connections/${connectionId}`);
      setActionSuccess(`Removed connection for ${label}.`);
      await refreshData(orgId);
    } catch {
      setActionError('Failed to remove connection.');
    }
  };

  return (
    <div className="flex-1 overflow-auto">
      <header className="electron-card-solid electron-divider border-b sticky top-0 z-10 backdrop-blur-sm">
        <div className="px-4 sm:px-6 lg:px-8 py-4 flex items-center justify-between">
          <div>
            <h1 className="text-base font-semibold text-foreground">Team</h1>
            <p className="text-xs text-muted-foreground mt-0.5">
              {loading ? 'Loading…' : orgName ? `Organization: ${orgName}` : offlineMode ? 'Server offline — showing cached data' : ''}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {offlineMode && (
              <Button variant="outline" onClick={() => void loadContext()} className="text-sm">
                ↺ Retry
              </Button>
            )}
            {!offlineMode && (
              <button
                onClick={() => { void loadContext(); }}
                disabled={loading}
                className="px-3 py-1.5 rounded-lg border border-border text-xs text-muted-foreground hover:bg-muted disabled:opacity-50"
              >
                {loading ? 'Loading…' : 'Refresh'}
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="px-8 py-6 space-y-6 max-w-4xl">

        {context?.installation?.owner_mode_enabled && (
          <div className="rounded-md border border-blue-500/30 bg-blue-500/15 px-4 py-3">
            <p className="text-sm font-medium text-blue-600 dark:text-blue-300">Installation ownership is enabled</p>
            <p className="text-xs text-blue-600 dark:text-blue-300 mt-1">
              {context.installation.is_owner
                ? 'You are the installation owner. You control node governance and GitHub application connectivity.'
                : `This installation is owned by ${context.installation.owner_login || 'another user'}. Node and team access must be granted by owner/admin.`}
            </p>
          </div>
        )}

        {pageError && (
          <div className="flex items-start gap-3 border border-accent/25 bg-accent/10 rounded-md px-4 py-3">
            <span className="text-amber-500 mt-0.5">⚠</span>
            <div>
              <p className="text-sm font-medium text-accent">Connection issue</p>
              <p className="text-sm text-accent mt-0.5">{pageError}</p>
            </div>
          </div>
        )}

        {actionSuccess && (
          <div className="flex items-center gap-2 border border-emerald-500/30 bg-emerald-500/10 rounded-md px-4 py-3">
            <span className="text-green-500">✓</span>
            <p className="text-sm text-emerald-600 dark:text-emerald-400">{actionSuccess}</p>
          </div>
        )}

        {actionError && (
          <div className="flex items-start gap-2 border border-destructive/30 bg-destructive/10 rounded-md px-4 py-3">
            <span className="text-red-500 mt-0.5">✗</span>
            <p className="text-sm text-destructive">{actionError}</p>
          </div>
        )}

        {lastInvite && (
          <div className={`border rounded-md px-4 py-3 space-y-2 ${
            lastInvite.emailSent ? 'border-emerald-500/30 bg-emerald-500/10' : 'border-accent/25 bg-accent/10'
          }`}>
            {lastInvite.emailSent ? (
              <p className="text-sm text-emerald-600 dark:text-emerald-400">
                <span className="font-medium">Invitation emailed to {lastInvite.email}.</span>{' '}
                They can also use this link:
              </p>
            ) : (
              <p className="text-sm text-accent">
                <span className="font-medium">Invite ready for {lastInvite.email}.</span>{' '}
                Email auto-send isn't set up yet — copy this secure link and send it however you like
                (Slack, iMessage, etc.). It's tied to their email, so only they can accept it.
              </p>
            )}
            <div className="flex items-center gap-2">
              <Input
                readOnly
                value={lastInvite.url}
                onFocus={(e) => e.currentTarget.select()}
                className="font-mono text-xs bg-card"
              />
              <Button type="button" variant="outline" onClick={copyInviteUrl}>
                {inviteCopied ? '✓ Copied' : 'Copy link'}
              </Button>
            </div>
            {!lastInvite.emailSent && (
              <p className="text-xs text-accent">
                Tired of copying links?{' '}
                <a href="/settings" className="underline font-medium hover:text-accent">
                  Set up email in Settings
                </a>{' '}
                and future invitations send themselves.
              </p>
            )}
          </div>
        )}

        <div className="grid md:grid-cols-2 gap-5">
          {/* Invite */}
          <Card className="electron-card rounded-xl shadow-none">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Invite a Team Member</CardTitle>
              <CardDescription>Send an invite by email and choose their access level.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <Label htmlFor="invite_email">Email address</Label>
                <Input id="invite_email" type="email" value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void inviteMember()}
                  className="mt-1.5 rounded-md"
                  placeholder="engineer@example.com" />
              </div>
              <div>
                <Label htmlFor="invite_role">Role</Label>
                <select id="invite_role" value={role}
                  onChange={(e) => setRole(e.target.value as TeamMember['role'])}
                  className="mt-1.5 w-full border border-border rounded-md h-10 px-3 text-sm bg-card text-foreground focus:outline-none focus:ring-2 focus:ring-accent/50">
                  <option value="developer">Developer — can create projects & deploy</option>
                  <option value="viewer">Viewer — read-only access</option>
                  <option value="admin">Admin — manage nodes, team & deployments</option>
                  <option value="owner">Owner — full access</option>
                </select>
              </div>
              <Button onClick={() => void inviteMember()}
                disabled={inviting || offlineMode || !orgId || !email.trim() || !canManageTeam}
                className="w-full rounded-lg border border-border bg-primary hover:bg-primary/90 text-primary-foreground font-semibold shadow-retro disabled:opacity-40 disabled:shadow-none">
                {inviting ? 'Sending invite…' : offlineMode ? 'Server offline' : !canManageTeam ? 'No permission to invite' : 'Send Invite'}
              </Button>
              {!email.trim() && !inviting && (
                <p className="text-xs text-muted-foreground text-center">Enter an email address to enable the invite.</p>
              )}
            </CardContent>
          </Card>

          {/* GitHub Connections */}
          <Card className="electron-card rounded-xl shadow-none">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">GitHub Application Connections</CardTitle>
              <CardDescription>Connect a managed GitHub application account so WatchTower can securely sync repositories.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {context?.github_connection?.connected ? (
                <div className="rounded-md border border-emerald-500/30 bg-emerald-500/15 px-3 py-2">
                  <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                    Connected as @{context.github_connection.github_username || 'github-user'}
                  </p>
                  <p className="text-xs text-emerald-500 dark:text-emerald-400 mt-0.5">
                    Provider: {context.github_connection.provider === 'github_enterprise' ? 'GitHub Enterprise' : 'GitHub.com'}
                  </p>
                </div>
              ) : (
                <div className="rounded-md border border-accent/25 bg-accent/10 px-3 py-2">
                  <p className="text-xs font-medium text-accent">No managed GitHub application is connected yet.</p>
                  <p className="text-xs text-accent mt-0.5">Connect one now to keep repository access managed and auditable.</p>
                </div>
              )}

              <div className="flex flex-col gap-2">
                <Button onClick={() => void startOAuth('github_com')}
                  disabled={loading || !orgId || offlineMode}
                  className="w-full rounded-lg border border-border bg-primary hover:bg-primary/90 text-primary-foreground font-semibold shadow-retro disabled:opacity-40 disabled:shadow-none text-sm">
                  Connect GitHub.com App
                </Button>
                <Button onClick={() => void startOAuth('github_enterprise')}
                  disabled={loading || !orgId || offlineMode}
                  variant="outline" className="w-full text-sm">
                  Connect GitHub Enterprise instead
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">You'll be redirected to GitHub to authorize access.</p>

              <details className="border-t border-dashed border-border pt-3 mt-3">
                <summary className="text-xs font-semibold text-foreground/90 cursor-pointer hover:text-foreground">
                  Or paste a Personal Access Token instead
                </summary>
                <div className="space-y-2 mt-2">
                <div>
                  <p className="text-xs text-muted-foreground">
                    The fastest way to enable private repository deploys. Token is encrypted at rest and only used to
                    clone your repos. Required scopes: <code className="text-xs">repo</code>.
                    {' '}
                    <a
                      href="https://github.com/settings/tokens/new?scopes=repo&description=WatchTower"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-blue-600 hover:underline"
                    >
                      Generate one →
                    </a>
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={patProvider}
                    onChange={(e) => setPatProvider(e.target.value as 'github_com' | 'github_enterprise')}
                    className="text-xs border border-border rounded-md h-9 px-2 bg-card text-foreground focus:outline-none focus:ring-1 focus:ring-accent/50"
                  >
                    <option value="github_com">GitHub.com</option>
                    <option value="github_enterprise">GitHub Enterprise</option>
                  </select>
                  <Input
                    placeholder="GitHub username"
                    value={patUsername}
                    onChange={(e) => setPatUsername(e.target.value)}
                    className="text-xs h-9 rounded-md"
                  />
                </div>
                {patProvider === 'github_enterprise' && (
                  <Input
                    placeholder="https://github.your-company.com"
                    value={patEnterpriseUrl}
                    onChange={(e) => setPatEnterpriseUrl(e.target.value)}
                    className="text-xs h-9 rounded-md"
                  />
                )}
                <Input
                  type="password"
                  placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
                  value={patToken}
                  onChange={(e) => setPatToken(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void savePat()}
                  className="text-xs h-9 rounded-md font-mono"
                  autoComplete="new-password"
                />
                <Button
                  onClick={() => void savePat()}
                  disabled={savingPat || offlineMode || !orgId || !patToken.trim() || !patUsername.trim()}
                  className="w-full bg-slate-900 text-white hover:bg-slate-800 rounded-lg text-sm h-9 disabled:opacity-40"
                >
                  {savingPat ? 'Saving…' : 'Save Personal Access Token'}
                </Button>
                </div>
              </details>

              {connections.length === 0 && !loading && (
                <div className="py-4 text-center border border-dashed border-border rounded-lg">
                  <p className="text-xs text-muted-foreground">No GitHub accounts connected yet.</p>
                </div>
              )}
              <div className="space-y-2">
                {connections.map((conn) => (
                  <div key={conn.id} className="electron-card-solid rounded-md px-3 py-2.5 flex items-center justify-between">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-foreground truncate" title={`@${conn.github_username}`}>@{conn.github_username}</p>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {conn.provider === 'github_enterprise' ? (conn.enterprise_name ?? 'GitHub Enterprise') : 'GitHub.com'}
                        {conn.is_primary && <span className="ml-2 text-blue-600">· Primary</span>}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`text-xs px-2 py-0.5 border rounded-full ${conn.is_active ? 'bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 border-emerald-500/30' : 'bg-muted text-muted-foreground border-border'}`}>
                        {conn.is_active ? 'Active' : 'Inactive'}
                      </span>
                      <button
                        onClick={() => void removeConnection(conn.id, `@${conn.github_username}`)}
                        className="text-xs px-2 py-1 rounded border border-destructive/30 text-destructive hover:bg-destructive/10 transition-colors"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Members list */}
        <Card className="electron-card rounded-xl shadow-none">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Team Members</CardTitle>
            <CardDescription>
              {loading ? 'Loading members…' : `${members.length} member${members.length !== 1 ? 's' : ''} · ${ownerCount} owner${ownerCount !== 1 ? 's' : ''}`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && members.length === 0 && (
              <div className="py-10 text-center border border-dashed border-border rounded-lg">
                <p className="text-sm font-medium text-muted-foreground">It's just you so far</p>
                <p className="text-xs text-muted-foreground mt-1">Invite a teammate with the form above — they'll get an email (or a link you can share).</p>
              </div>
            )}
            <div className="space-y-2">
              {members.map((member) => {
                const roleMeta = ROLE_META[member.role];
                const isCurrentUser = member.email === currentUserEmail;
                const canEdit = canManageTeam && !isCurrentUser;
                return (
                  <div key={member.id} className={`electron-card-solid rounded-md px-4 py-3 flex items-center justify-between gap-3 ${isCurrentUser ? 'ring-1 ring-blue-200' : ''}`}>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm font-semibold text-foreground truncate" title={member.email}>{member.email}</p>
                        {isCurrentUser && (
                          <span className="text-xs px-1.5 py-0.5 rounded border border-blue-500/30 bg-blue-500/15 text-blue-500 dark:text-blue-400 shrink-0">You</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                        {canEdit ? (
                          <select
                            value={member.role}
                            onChange={(e) => void updateMemberRole(member.id, e.target.value as TeamMember['role'])}
                            disabled={updatingMember === member.id}
                            className={`text-xs border rounded-full px-2 py-0.5 cursor-pointer focus:outline-none focus:ring-1 focus:ring-accent/50 disabled:opacity-50 ${roleMeta.color}`}
                          >
                            {(['owner', 'admin', 'developer', 'viewer'] as TeamMember['role'][]).map((r) => (
                              <option key={r} value={r}>{ROLE_META[r].label}</option>
                            ))}
                          </select>
                        ) : (
                          <span className={`text-xs px-2 py-0.5 border rounded-full ${roleMeta.color}`}>{roleMeta.label}</span>
                        )}
                        {member.can_create_projects && (
                          <span className="text-xs px-1.5 py-0.5 rounded border border-border bg-muted text-muted-foreground">Projects</span>
                        )}
                        {member.can_manage_deployments && (
                          <span className="text-xs px-1.5 py-0.5 rounded border border-border bg-muted text-muted-foreground">Deploy</span>
                        )}
                        {member.can_manage_nodes && (
                          <span className="text-xs px-1.5 py-0.5 rounded border border-border bg-muted text-muted-foreground">Nodes</span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`text-xs px-2 py-0.5 border rounded-full ${member.is_active ? 'bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 border-emerald-500/30' : 'bg-muted text-muted-foreground border-border'}`}>
                        {member.is_active ? 'Active' : 'Inactive'}
                      </span>
                      {canEdit && member.is_active && (
                        <button
                          onClick={() => void deactivateMember(member.id, member.email)}
                          disabled={removingMember === member.id}
                          className="text-xs px-2 py-1 rounded border border-destructive/30 text-destructive hover:bg-destructive/10 disabled:opacity-50 transition-colors"
                        >
                          {removingMember === member.id ? '…' : 'Remove'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      </main>
    </div>
  );
};

export default TeamManagement;
