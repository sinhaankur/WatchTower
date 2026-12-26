import { Link } from 'react-router-dom';
import { Github, ArrowRight } from 'lucide-react';
import { useMe } from '@/hooks/queries';

/**
 * ConnectPrompt — the connect-first banner.
 *
 * Why: a user with GitHub-backed sites but no GitHub connection will see their
 * deploys fail (bad/missing PAT). That's the app working correctly, but a wall
 * of red reads as "broken". This reframes it as the one setup step that's left:
 * a single calm, prominent card with ONE action — Connect GitHub.
 *
 * It renders ONLY when it's actually the blocker:
 *   • GitHub is not connected, AND
 *   • the user has at least one GitHub-backed site (otherwise the empty-state
 *     onboarding already guides them).
 *
 * Calm tone (not destructive), one primary CTA, pure theme tokens → correct in
 * light and dark. role="status" so assistive tech announces it after load.
 */
export function ConnectPrompt({ hasGithubSites }: { hasGithubSites: boolean }) {
  const { data: me } = useMe();
  const githubOn = !!me?.is_github_authenticated;

  // Only surface when connecting GitHub is the real next step.
  if (githubOn || !hasGithubSites) return null;

  return (
    <section
      role="status"
      className="relative overflow-hidden rounded-lg border border-accent/30 bg-accent/5 p-5 shadow-retro"
    >
      <div className="flex flex-col sm:flex-row sm:items-center gap-4">
        <span
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-accent/30 bg-accent/10 text-accent"
          aria-hidden
        >
          <Github size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-foreground tracking-tight">
            Connect GitHub to deploy your sites
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Your sites are linked to GitHub repos, but WatchTower isn&rsquo;t connected yet —
            so deploys can&rsquo;t clone or pull. Connect once and they&rsquo;ll build and go live.
          </p>
        </div>
        <Link
          to="/login"
          className="inline-flex shrink-0 items-center gap-1.5 h-10 px-4 rounded-md bg-primary text-primary-foreground text-sm font-semibold shadow-retro hover:bg-primary/90 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          Connect GitHub
          <ArrowRight size={15} strokeWidth={2.5} />
        </Link>
      </div>
    </section>
  );
}

export default ConnectPrompt;
