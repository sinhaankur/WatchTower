# WatchTower — Quality Upgrade Plan

**Goal:** bring WatchTower to Tailscale-grade quality so it feels like the best free
self-hosted-deploy app a user can run. **North star for this pass: a new user should
never face a wall of red "failed" deploys — the app should lead them to connect
GitHub/Tailscale, then everything works.**

Status: **PLAN — awaiting approval before building.** (The missing-menu-bar bug is
already fixed in PR #148; this plan covers the follow-on quality work.)

---

## What's actually going on (audit findings — read this first)

Three things the audit established, so we fix the right problems:

1. **The codebase is NOT AI slop.** It has real foundations: an accessible
   `StatusPill` (color + glyph, dark-mode aware, WCAG 1.4.1), a real design-token
   system, and inline failure diagnosis on cards (`diagnoses[p.id].cause`). The
   quality gaps are **specific and local**, not systemic.

2. **The "errors" on the dashboard are the app working correctly.** `test-next-ssr`,
   `hello-node`, `static-live-test` fail because **GitHub is "Not connected"** (bad/
   missing PAT) and some repos have a publish-dir mismatch. WatchTower is *correctly
   diagnosing* real deploy failures. The problem is **presentation**, not logic.

3. **A good Connect flow already exists but is buried.** `ConnectionStatus`
   (`web/src/components/ConnectionStatus.tsx`) shows GitHub + Tailscale with one-tap
   fix actions — but it sits in the sidebar while the main content fills with red.
   The fix is to **make connection the lead action when it's the actual blocker.**

---

## Reference patterns we're matching (researched)

From Tailscale/Linear/Vercel admin UX + SaaS empty/error-state best practice:

- **Four-state machine per view:** loading · error · empty · populated. Never show
  an empty/error state while loading; never show a spinner when data is genuinely
  empty.
- **Never a dead end.** Every empty/error state offers a next action.
- **Translate errors.** Plain-language cause + a retry/fix button; never a raw
  server string or clipped stack trace.
- **One prominent CTA** for first-use ("Connect GitHub to deploy").
- **Tone by context:** errors calm + recovery-oriented; onboarding welcoming.
- **Accessibility:** `role="status"` on state containers, `aria-hidden` on
  decorative icons, WCAG 2.2 target sizes on actions.

Sources:
[Empty states guide](https://kompassify.com/blog/empty-states-guide) ·
[Empty states as onboarding](https://www.72technologies.com/blog/empty-states-as-onboarding-design) ·
[Zero-data screens](https://www.uiuxatlas.com/lessons/ui-patterns/empty-states-and-zero-data-screens/) ·
[SaaS empty-state CRISP](https://www.saascrisp.com/glossary/empty-state)

---

## The plan — prioritized by impact

### P0 — Clear the errors at the source (the north star)

**0.1 Connect-first dashboard banner.** When GitHub is not connected AND there are
failed deploys, the Dashboard leads with ONE calm, prominent card: *"Connect GitHub
to deploy your sites"* + a single **Connect GitHub** button → `/login`. This reframes
the red wall as "one setup step left," not "the app is broken."
*Files:* `pages/Dashboard.tsx`, reuse `ConnectionStatus` logic.

**0.2 Error rows: translated + actionable.** Rework the failed-deploy row
(`pages/Applications.tsx` ~L476) so it: shows the **plain-language cause** (full, not
clipped), names the **likely fix** ("GitHub token expired — reconnect"), and gives a
**primary action** (Reconnect GitHub / Retry deploy / View log) instead of only a
tiny "View log →". Make the card expand for the full message rather than truncating.

**0.3 Distinguish "never deployed" from "failed."** `smoke-target` / `phase2-smoke`
say "never deployed" (neutral/empty tone), not red. Only genuine failures get the
destructive treatment. Enforce the four-state machine on the sites list.

### P1 — Tailscale-grade polish on what's visibly off

**1.1 Fix the `UNKNOWN` version badge** (bottom-left sidebar). Show the real app
version (from `app.getVersion()` / build-time inject) or hide the badge gracefully;
never render the literal string `UNKNOWN`.

**1.2 Status-pill + spacing consistency.** Audit every status badge to route through
`StatusPill` (some are ad-hoc). Tighten row rhythm/alignment on the sites list to a
consistent vertical scale.

**1.3 Empty states with a next action** on each primary list (Sites, Servers,
Databases, Integrations): visual anchor + one-line present-tense headline +
one-sentence explanation + a single CTA. Describe the *populated* state.

### P2 — First-run / "best free app" onboarding

**2.1 Zero-to-first-deploy path.** First launch guides: Connect GitHub → pick a repo
→ deploy, as a single prominent flow (build on `FirstRun.tsx` / `SetupWizard.tsx`).

**2.2 Connection health at a glance.** A compact top-of-dashboard strip: GitHub ●,
Tailscale ●, runtime ● — each with a one-tap fix when amber/red.

---

## Explicitly OUT of scope for this pass
- Backend/deploy-engine logic changes (the diagnostics are correct; we're changing
  presentation).
- The already-shipped menu-bar fix (PR #148).
- "File dump and clearing" — noted, separate follow-up; not in this plan.

## How we verify (test, per the ask)
- `tsc --noEmit` (web) clean + `pnpm/npm lint` clean.
- Build the web dashboard; boot each touched view in the four states (loading/error/
  empty/populated) and confirm no dead ends.
- Screenshot before/after of: Dashboard (disconnected), Applications failed row,
  sidebar version badge.
- Accessibility spot-check: `role="status"`, focus order, target sizes.

## Suggested build order
P0.1 → P0.2 → P0.3 → P1.1 → P1.2 → P1.3 → P2. Each lands as its own commit on
`fix/desktop-menu-bar`'s successor branch (`feat/quality-connect-flow`), shipped via
PR like the rest of the repo.
