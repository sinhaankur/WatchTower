# WatchTower — Research-Backed Improvement Plan

**Purpose:** a prioritized, evidence-based brief for making WatchTower the best free
self-hosted-deploy app for users. Grounded in (a) the actual codebase, (b) 2026
research on the self-hosted-PaaS market and AI-agent/developer-tool trust, and (c)
the house north star: *clean, crafted, real — never AI slop.*

This is a **plan**, not code. The last section is a ready-to-use **agent prompt**
to execute it.

---

## TL;DR — where WatchTower actually stands

**The differentiator is real and defensible.** The 2026 PaaS market (Coolify ~63k
stars, Dokploy ~38k) is crowded, but **none of them repair a failed deployment** —
WatchTower does. And its self-heal design already matches the *security* best
practices the research says matter most: autonomy **off by default**, an **approval
queue**, **rate-limited guardrails**, a **deterministic classifier** with the LLM used
only to summarize, and **kill switches**. That is exactly the "graduated, earned
autonomy / keep the risky parts deterministic" model the literature prescribes.

**So the gap is not capability or safety — it's adoption UX.** Research is blunt:
*star counts are a proxy for onboarding smoothness.* Developers switch **to** Dokploy
for a cleaner, leaner, faster-onboarding UI; they stay with Coolify for breadth +
community. WatchTower's job is to **win on first-run smoothness and clarity**, and to
**market the self-heal + trust story** it already earns in code.

---

## The three levers (in priority order)

### Lever 1 — First-run smoothness (highest adoption impact)
Research: onboarding smoothness ≈ adoption. The install friction is already low
(desktop app + `run.sh`), so the win is the **first five minutes inside the app.**

- **Zero-to-first-deploy wizard.** A single guided path: Connect GitHub → pick a repo
  → deploy → see it live. (Builds on the existing `FirstRun.tsx` / `SetupWizard.tsx`
  and the new connect-first banner.)
- **Never a dead end** (already started in P0): every empty/error state offers the
  next action. Finish P1.3 empty states on Sites/Servers/Databases/Integrations.
- **Make the "it just works" moment visible.** When a deploy succeeds, celebrate it
  (live URL, copy button, "open") — the research calls post-completion the one place
  to be warm.

### Lever 2 — UI polish to Dokploy/Tailscale grade (retention + credibility)
Dokploy wins day-to-day on "cleaner, leaner, more pleasant." WatchTower's foundation
is good (accessible `StatusPill`, real tokens, Tailscale-shaped tray) — the work is
**consistency**, not a rebuild.

- Finish **P1.2**: route every ad-hoc status badge through `StatusPill`; unify row
  rhythm/spacing on the lists.
- Tighten the **information hierarchy** per screen to "one primary action" (the
  Dashboard already does this well — propagate it).
- Audit for any remaining AI-slop tells (generic copy, loud boxes, clutter) against
  the house standard.

### Lever 3 — Lean into the AI-agent / self-heal story (the 2026 differentiator)
Research: the **agent axis** is where 2026 PaaS competition moved (Dokploy's MCP = 508
tools; Coolify shipped an MCP server). WatchTower has the *better* safety story — tell
it, and extend reach carefully.

- **Surface the trust model in-product**, not just the README: show *why* a fix is
  safe, the approval queue, the audit trail. Trust is low industry-wide (only ~3%
  highly trust AI code) — WatchTower's "propose → preview → apply/revert + deterministic
  execution" is a selling point. Make it legible.
- **MCP / agent-ready API** (watch-carefully, not now): expose read-first, tiered,
  rate-limited tools — matching the "least-privilege, earned autonomy" model the
  codebase already embodies. This is a credible roadmap headline.

---

## Grounded, concrete backlog (maps to the existing P-plan)

| # | Item | Lever | State |
|---|---|---|---|
| P0.1 | Connect-first dashboard banner | 1 | ✅ shipped (PR #149) |
| P0.2 | Readable, actionable failed-deploy rows | 1 | ✅ shipped (PR #149) |
| P0.3 | Distinguish never-deployed vs failed | 2 | ✅ shipped (PR #149) |
| P1.1 | Kill the UNKNOWN env badge | 2 | ✅ shipped (PR #149) |
| — | Tray shows clean identity (not placeholder) | 2 | ✅ shipped (PR #149) |
| P1.2 | Status-pill + spacing consistency sweep | 2 | ☐ next |
| P1.3 | Guided empty states (never a dead end) | 1 | ☐ next |
| P2.1 | Zero-to-first-deploy wizard | 1 | ☐ |
| P2.2 | "Deploy succeeded" celebratory moment | 1 | ☐ |
| P3.1 | In-product trust/why-safe surfacing | 3 | ☐ |
| P3.2 | Agent-ready / MCP read-first API (roadmap) | 3 | ☐ research |

Verification bar for every item (already the house habit): `tsc` clean · `eslint`
clean · `npm run build` · `vitest` + `pytest` green · screenshot before/after · a11y
spot-check (`role="status"`, focus order, target size).

---

## What NOT to do (research-backed guardrails)
- **Don't flip self-heal autonomy on by default.** The literature is unanimous:
  autonomy is *earned*, start shadow/opt-in. WatchTower already does this — keep it.
- **Don't out-feature Coolify.** Its own breadth is cited as friction. WatchTower wins
  on *focus* (self-heal + rootless + clean UX), not surface area.
- **Don't add telemetry to "measure adoption."** No-telemetry is a trust pillar and a
  differentiator; keep it absolute.
- **Don't let the AI write to prod unattended.** Tiered, least-privilege, deterministic
  execution — the model already in place.

---

## Ready-to-use agent prompt (to execute this plan)

> You are improving **WatchTower** (`~/Documents/GitHub/WatchTower`), a free
> self-hosted deploy + database + self-heal control plane (Python backend, React/Vite/
> Tailwind web dashboard in `web/`, Electron desktop in `desktop/`). Read `CLAUDE.md`,
> `QUALITY_PLAN.md`, and `IMPROVEMENT_PLAN.md` first.
>
> **Goal:** make it the best *free* self-hosted-deploy app by winning on first-run
> smoothness and UI polish, while preserving its earned trust model (self-heal
> autonomy stays opt-in; no telemetry; least-privilege agent).
>
> **Work the backlog in `IMPROVEMENT_PLAN.md` in priority order**, one item per
> branch + PR (conventional commits, single canonical author, NO Co-Authored-By).
> Start with **P1.2** (route ad-hoc status badges through `StatusPill`, unify row
> spacing) then **P1.3** (guided empty states — never a dead end: visual anchor +
> present-tense headline + one explanation + one CTA).
>
> **House rules (hard):** clean, crafted, real — never AI slop. Reuse existing hooks/
> components/tokens; don't invent tokens. One primary action per screen. Custom SVG
> marks, no emoji. Accessibility built in (`role="status"`, focus order, WCAG target
> sizes). Motion only if it matches the house ease.
>
> **For every change, verify before PR:** `(cd web && npx tsc --noEmit && npx eslint
> src && npm run build && npx vitest run)` and `python3 -m pytest -q` — all green.
> Show a before/after screenshot. Never mark done on a failing check.

---

## Sources
Self-hosted PaaS market / onboarding-as-adoption:
[wz-it comparison](https://wz-it.com/en/blog/self-hosted-paas-comparison-coolify-dokploy-caprover/) ·
[bex.co: what stars hide](https://bex.co/blog/2026/09/07/coolify-dokploy-caprover-showdown) ·
[OSSAlt Dokploy vs Coolify](https://ossalt.com/guides/dokploy-vs-coolify-self-hosted-paas-2026)

Developer-tool trust + AI-agent autonomy:
[Evil Martians: 6 things dev tools need](https://evilmartians.com/chronicles/six-things-developer-tools-must-have-to-earn-trust-and-adoption) ·
[Agentic dev best practices](https://pauldjohnston.medium.com/agentic-development-best-practices-0e23ab07c1f8) ·
[AI SRE self-healing autonomy model](https://dzone.com/articles/ai-sre-self-healing) ·
[Agentic security best practices 2026](https://withtai.com/knowledge/what_are_the_agentic_security_best_practices_for_2026_that_executives_and_teams_should_actually_follow.php)
