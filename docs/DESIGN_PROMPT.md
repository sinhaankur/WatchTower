# WatchTower — Design Prompt

A ready-to-use brief for designing/improving **the marketing website, its pages,
and the application UI/UX**. Paste any section into a designer brief, Figma AI,
v0, or a coding agent. Grounded in WatchTower's real product, its established
design language, and 2026 UX research.

---

## 0. The product (so the design is true)

WatchTower turns **a computer you already own** into your personal cloud: deploy
a website from GitHub, with a database, backups, and a private URL — for
**$0/month**. Its one unique thing: **when a deploy breaks, it diagnoses and
fixes itself.** Rootless (Podman), private over Tailscale, no telemetry, fully
open source. It's a **desktop app** (macOS/Linux/Windows) + headless.

**Audience:** developers and homelab/self-hosting enthusiasts — technical, allergic
to marketing fluff, reward responsiveness and honesty.

**One-line positioning:** *Self-hosted Vercel on a computer you already own — and
when a deploy breaks, it fixes itself.*

---

## 1. Design principles (the soul)

1. **Copy the *feel* of Linear, not the feature list.** Win on responsiveness,
   clarity, and craft — not surface area. Every interaction feels instant.
2. **Calm over dense.** Whitespace and one idea per viewport beat data-cramming
   (Linear/Notion, not a legacy admin panel).
3. **Honest, human, specific.** "Please enter a site name." never "Validation
   failed." One verb per action. Prevention over error messages. Never
   over-promise (mark roadmap features as "on the way").
4. **Show, don't tell.** Real product screenshots, real flow diagrams, a live
   self-heal loop — not stock art or abstract blobs.
5. **Trust is earned by proof.** "Don't trust us — verify." No telemetry,
   encrypted secrets, open source, tests + scans. Make it legible.
6. **No AI slop.** Crafted, intentional, real. Custom SVG marks, never emoji for
   brand/UI. If it looks templated, it's wrong.

---

## 2. Visual language (the exact system)

**Theme:** dark, premium, technical — developer-tool gravitas. One surface top to
bottom; sub-pages match the landing (never a light page after a dark one).

**Color tokens (HSL / hex):**
| Token | Value | Use |
|---|---|---|
| Base bg | `#0b1120` (deep slate) | page |
| Raised surface | `#111a2e` | cards, nav, code blocks |
| Second lift | `#16213a` | emphasis blocks |
| Hairline border | `#22304d` | all borders on dark |
| Primary text | `#f1f5f9` | body |
| Secondary text | `#9fb0cc` | sub/meta |
| Tertiary/caption | `#7183a3` | captions |
| **Brand red** (accent/destructive) | `#ef4444` | primary CTAs, errors |
| **Brand yellow** (secondary) | `#fcd34d` | sparing emphasis, the Wt mark |
| Success | `#34d399` | live/healthy |

Accent discipline: **yellow + red are sparing punctuation**, not fills. Status
color always pairs with an icon + text (never color alone).

**Type:**
- Display/body: **DM Sans** (website) / **Inter** (app). Big confident headlines
  (`clamp(2.3rem, 6vw, 3.6rem)`, weight 900, tight letter-spacing −0.03em).
- Mono: **Space Mono** / **JetBrains Mono** — eyebrows, code, labels.

**Shape & depth:** radius 14–16px. Soft low shadows that lift gently on hover —
no hard offsets, no neo-brutalist toy bounce.

**Motion:**
- Ease (default): `cubic-bezier(0.16, 1, 0.3, 1)`
- Spring (deliberate pop): `cubic-bezier(0.34, 1.3, 0.64, 1)`
- Durations: fast 140ms (hover/press), ~300ms enter, ~500ms move.
- Micro-interactions 200–500ms; **never >400ms** for a repeated action.
- GPU-cheap only (`transform`/`opacity`). All motion off under
  `prefers-reduced-motion`.

**The mark:** a yellow rounded square, dark border, red "Wt". Keep it.

---

## 3. The website — pages & what each must do

**Landing (`/`):** one story, top to bottom.
- **Hero:** the positioning line + a real product screenshot (frameless browser
  mock) + a live "self-heal ticker" (deploy failed → diagnosed → fixed → live).
  One primary CTA (Download) + install one-liner. Above the fold = the hook.
- **How it works** (3 steps), **Self-healing** (the differentiator, dark band,
  a real failed-deploy card screenshot), **Fast & uninterrupted** (CDN + mesh),
  **Everything included** (feature cards), **Comparison table** (WatchTower
  column highlighted; honest footnote), **Trust/security** ("built to be
  verified"), **Install** (every way in), **Pricing** (free forever), **CTA**.

**Sub-pages (all dark, consistent):** `/features` (full capability list, grouped,
Live/Soon tags), `/how-it-works` (architecture + deploy pipeline diagram),
`/compare` (vs Coolify/Dokploy/Umbrel + FAQ schema), `/pricing`, `/blog`.

**SEO on every page:** title + rich description + canonical + OG/Twitter +
`SoftwareApplication`/`FAQPage` JSON-LD + sitemap entry. (Already strong — keep.)

**Design-to-improve list for the site:**
- A 60-second **demo video** of the self-heal loop (inherently watchable) in the
  hero + posts.
- Tighten the hero to one dominant headline + one screenshot (Linear-grade
  restraint).
- Consistent section rhythm (~128px) and whitespace that breathes.

---

## 4. The application — UI/UX improvement brief

**Foundations (keep):** a token system, accessible `StatusPill`/`StatusDot`,
shared `InfoBox`/`InlineError` (tone-driven, icon+text, ARIA roles), tactile
primitives (button press, eased focus), a Tailscale-shaped sidebar (Main group +
"More ▸" for advanced).

**Prioritized UI/UX improvements (highest leverage first):**

1. **Empty-states-as-onboarding.** Every blank list/dashboard teaches: what it's
   for, why it's empty, one clear next action. Offer a **one-click sample** so a
   new user sees the product *full*, not bare. (First-run has this; extend it.)
2. **Perceived performance.** Optimistic UI for cheap/reversible actions
   (start/stop/toggle/rename) — update instantly, roll back on error. Skeletons
   matched to real content dimensions (no layout shift), static under
   reduced-motion. Be *pessimistic* for deploy/delete.
3. **State-transition choreography.** A status dot that *swooshes*
   building→live (house spring curve), not a hard color flip. Makes changes feel
   physical.
4. **Progressive disclosure.** Lead each screen with the one decision; reveal
   detail on demand. Design to working memory (3–5 items; 2-second comprehension;
   one north-star metric top-left).
5. **Consistent feedback.** Route every ad-hoc error/info box through
   `InfoBox`/`InlineError`. Every action gives feedback (toast + inline).
6. **Dark-mode correctness.** Never `bg-foreground` + fixed light text (invisible
   on dark). Every surface uses theme tokens / `dark:` variants.

**Per-screen north stars:**
- **Dashboard:** answer "what do I do next?" in 2 seconds. Stat cards + self-heal
  feed + connect-first banner when GitHub isn't linked.
- **Sites:** failed rows are readable + actionable (plain-language cause + a fix
  button), never a clipped stack trace.
- **Databases / Remote Access:** keep the flow diagrams (they're excellent) —
  make every page this good.
- **Login:** GitHub-first (device flow opens the real browser); correct in both
  themes; OIDC/SSO + API token tucked under "other ways."
- **Menu-bar tray:** a rich styled popover (colored status, hierarchy) like
  LM Studio/Tailscale — not a plain native menu.

---

## 5. Accessibility (non-negotiable)

Never color alone (icon + text). `aria-invalid`/`aria-describedby` on fields.
tone→ARIA role (error/warning `role="alert"`, info/success `role="status"`).
Visible focus rings. WCAG 2.2 target sizes. All motion honors reduced-motion.

---

## 6. A ready-to-paste prompt (for an AI/designer)

> Design [a landing page / the Sites screen / …] for **WatchTower** — a free,
> self-hosted deploy tool that *fixes its own failed deployments*, running on a
> computer you already own. Audience: developers + self-hosters who hate
> marketing fluff and reward craft + speed.
>
> **Visual language:** dark premium/technical — base `#0b1120`, raised surfaces
> `#111a2e`, hairline borders `#22304d`, text `#f1f5f9`/`#9fb0cc`. Brand red
> `#ef4444` for primary CTAs, brand yellow `#fcd34d` for sparing emphasis + the
> "Wt" mark, green `#34d399` for healthy status. Type: DM Sans (big confident
> headlines, weight 900, −0.03em) + Space Mono for labels/code. Radius 14–16px,
> soft shadows, motion ease `cubic-bezier(0.16,1,0.3,1)` at 140–300ms, all off
> under reduced-motion.
>
> **Principles:** copy the *feel* of Linear (instant, calm, crafted); one idea
> per viewport; whitespace that breathes; show real product, not stock art;
> honest human copy; status = icon + color + text (never color alone); custom
> SVG marks, no emoji; absolutely no templated "AI slop."
>
> **For this screen specifically:** [lead with the one decision / north-star
> metric; empty state teaches + offers one action; feedback on every action;
> correct in dark mode]. Deliver it crafted enough that a developer would trust
> it to run unattended on their machine.

---

*Grounded in `UX_PLAYBOOK.md` (web/src/theme), `TAILSCALE_DESIGN_SPEC.md`, the
house standards, and this session's dark design language. Sources for the UX
research are in UX_PLAYBOOK.md.*
