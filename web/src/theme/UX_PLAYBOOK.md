# WatchTower UX Playbook

A research-backed guide for making the app *feel* excellent — not more features,
better **experience**. Companion to `TAILSCALE_DESIGN_SPEC.md` (visual tokens);
this is about behavior, flow, and perceived quality.

Grounded in 2026 UX research (sources at the end) and in WatchTower's own code,
so each principle has a concrete "here's where it applies."

---

## The north star

> **Copy the *feel* of Linear, not the feature list.** Win on responsiveness and
> clarity, not surface area.

Linear loads in <200ms, view transitions <100ms, and every action feels
zero-latency — through optimistic UI, skeleton states, and aggressive caching.
That *feel* is a design decision, not just engineering. It's exactly what makes
a daily-use tool loved.

---

## 1. Empty states are the onboarding (invest here FIRST)

New users spend more time on blank dashboards/lists than on any modal or tour.
A blank "Nothing here yet" wastes your best onboarding real estate.

**Rule:** every empty state teaches — tell the user *what it's for*, *why it's
empty*, and *one clear next action*. Ideally show the product *full* (a sample)
instead of bare.

**WatchTower:** the shared `EmptyState` (mascot + headline + CTA) is good — keep
routing every list through it (done: Sites, Servers, Databases). The biggest win
left: **FirstRun should offer a one-click sample deploy** so a user with no repo
still reaches a live site — "the product full instead of bare." *(The template
catalog's sample repo must actually exist and be public first — it currently
points at a missing repo.)*

## 2. Speed to first value — defer the gate, teach by doing

The account/connection gate is the single largest funnel drop-off. Let people
*touch* the product before asking for more.

**WatchTower:** correctly lets you deploy locally **without** GitHub connected
(GitHub is optional, framed as an action not a status). Keep that. Never turn an
optional connection into a blocking wall. The connect-first banner is the right
pattern — surface it only when connection is the *actual* blocker.

## 3. Progressive disclosure — show what the current task needs

42% fewer form errors when fields reveal progressively vs. all-at-once. Serve
beginners and power users at once: a focused view now, a clear path to more.

**WatchTower:** the sidebar already does this (Main group visible, Advanced under
"More ▸"). Apply the same to dense screens: lead with the one decision, reveal
detail on demand. The SetupWizard's step model is right — don't flatten it into
one overwhelming form.

## 4. Design to working memory (3–5 items)

A good dashboard answers the user's primary question in **2 seconds**. Lead with
one north-star metric (top-left), group related info, reveal detail on click.

**WatchTower:** the Dashboard's stat cards + the System Resources panel do this
well. Keep each screen's "what do I do next?" obvious within one glance; resist
adding a 6th competing element to any row.

## 5. Perceived performance — the lever design owns

Perceived speed ≠ actual speed, and it's the one you control. Timing thresholds
(Nielsen): <0.1s feels instant; <1s feels continuous; >1s feels sluggish.

- **Optimistic UI** for cheap, reversible, near-certain actions (toggle a setting,
  start/stop a container, rename): update the UI *immediately*, roll back on
  error. TanStack pattern: snapshot in `onMutate`, write optimistic value,
  restore on error. **Opportunity:** WatchTower uses react-query but barely any
  optimistic updates — start/stop/toggle are prime candidates.
- **Be pessimistic** for consequential/validated writes (deploy, delete, anything
  a user would screenshot). "Looked saved, then wasn't" is worse than a 400ms
  wait.
- **Skeletons** matched to the *real* content dimensions (a 120px card → a 120px
  skeleton, zero layout shift). WatchTower already uses `<Skeleton>` in 10
  files — ensure each matches the final layout and respects reduced-motion
  (static, no shimmer). *Note: the skeleton-vs-spinner win is contested; what's
  not contested is that a correctly-sized skeleton prevents layout shift.*

## 6. Microinteractions — tactile, not decorative

A trigger+feedback pair on every action, so software feels alive and dependable
(users double-tap when nothing visibly reacts). Timing: **200–500ms**; never over
400ms for an action a power user repeats (it feels like being "held hostage").

**WatchTower:** the tactile primitives (button press, eased focus) are in — this
is the foundation. Next: choreograph *state transitions* (a status dot that
*swooshes* from "building" → "live", not a hard color flip) with the house
spring curve, not linear/ease-out (which "feels mechanical in 2026").

## 7. Accessibility is a guardrail, not an add-on

- **Never color alone** — icon + text carry meaning (the new `InfoBox`/
  `InlineError` enforce this).
- **Reduced-motion** honored everywhere (skeletons static, animations off).
- **GPU-cheap motion only** — animate `transform`/`opacity`, never `width`/`top`/
  `margin` (those trigger layout every frame → jank).

---

## The prioritized "make it feel great" backlog

1. **FirstRun one-click sample deploy** (empty-state-as-onboarding) — biggest
   activation lever. *(Fix the missing sample repo first.)*
2. **Optimistic UI** on start/stop/toggle/rename — instant feel, low risk.
3. **State-transition choreography** — the status dot "swoosh" on deploy phases,
   house spring curve.
4. **Skeleton correctness pass** — match real dimensions, reduced-motion static.
5. **Roll `InfoBox`/`InlineError`** across the ~40 hand-rolled boxes — consistent
   feedback lowers cognitive load (users don't relearn the visual language).

Each ships as its own small PR, verified green.

---

## Sources
Onboarding / empty states / progressive disclosure / dashboards:
[SaaS onboarding 2026](https://www.saasui.design/blog/saas-onboarding-flows-that-actually-convert-2026) ·
[Empty states that convert](https://usertourkit.com/blog/empty-states-that-convert-onboarding-design-patterns) ·
[Dev-tool onboarding handbook](https://usertourkit.com/blog/user-onboarding-handbook) ·
[Cognitive load in dev tools](https://nimbusai.dev/blog/design-cognitive-load) ·
[Working memory & dashboards](https://pageperson.org/blog/pageperson-blog-0-working-memory-and-dashboard-layout-patterns/)

Perceived performance / microinteractions / Linear:
[Perceived performance](https://www.hesham.us/design-for-developers/perceived-performance) ·
[Skeleton screens nuance](https://x078.com/en/articles/micro-interactions-skeleton-screens-perceived-speed-ux-2026/) ·
[Functional microinteractions (TanStack optimistic pattern)](https://www.buildmvpfast.com/blog/micro-interactions-saas-state-feedback-framer-motion-2026) ·
[Linear design breakdown](https://www.925studios.co/blog/linear-design-breakdown-saas-ui-2026)
