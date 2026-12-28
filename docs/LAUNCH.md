# Launch kit — getting WatchTower its first users

**The honest situation:** WatchTower is a finished, high-quality product with
~0 users (8 stars, 0 downloads, 0 issues as of 2026-12). The problem isn't
quality — it's that nobody has heard of it. This file is the distribution play:
ready-to-post launch copy + the plan.

Companion to [LISTINGS.md](LISTINGS.md) (directory submissions, already underway).

---

## The one thing to get right: the hook

In a crowded market (Coolify ~63k ⭐, Dokploy ~38k), you don't win on breadth.
You win on **the one sentence nobody else can say.** For WatchTower that is:

> **The only self-hosting platform that fixes its own failed deployments.**

Everything else (rootless, ~35 MB footprint, runs on your own PC, private over
Tailscale) is supporting evidence. Lead with self-healing; it's novel, it's
demonstrable, and it's the thing people screenshot.

**One-liner (use everywhere, verbatim):**
> Self-hosted Vercel on a computer you already own — and when a deploy breaks,
> it diagnoses and fixes itself.

---

## Show HN post (copy-paste)

**Title:**
`Show HN: WatchTower – self-hosted deploys that fix themselves when they break`

**Body:**
```
I built WatchTower because every self-hosting tool (Coolify, Dokploy, Umbrel)
lets you deploy from GitHub — but none of them do anything when a deploy
breaks. You still get a wall of CI logs and a 3am debugging session.

WatchTower classifies the failure (port conflict, OOM, registry flake, missing
env var, bad build), and — if you turn autonomy on — applies a safe fix and
retries. Anything it can't fix safely waits in an approval queue with a plain-
English root cause. Autonomy ships OFF; it never acts behind your back.

A few deliberate choices:
- Runs on a computer you already own (laptop, Mac mini, Pi) — not a VPS. $0/mo.
- Rootless (Podman-first), private by default over your own Tailscale tailnet.
- The control plane idles at ~35 MB — the big self-hosted PaaS dashboards want
  ~2 GB before your apps get any.
- No telemetry, ever. Secrets encrypted at rest. Append-only audit log. The
  whole codebase is public — don't trust it, verify it.

It's a desktop app (macOS/Linux/Windows) that bundles Python + the web UI, or
headless via pipx/Docker. Free + open source (Apache-2.0 + ELv2).

Honest about where it's young: it's newer than Coolify, so it's narrower. Blue-
green zero-downtime deploys are on the roadmap, not shipped yet. The AI features
work with any local LLM (Ollama/LM Studio) — no cloud account needed.

Site: https://sinhaankur.github.io/WatchTower/
Repo: https://github.com/sinhaankur/WatchTower
Would genuinely love feedback from people self-hosting on their own hardware.
```

**Timing:** post Tue–Thu, ~8–10am ET (HN's highest-traffic window). Be at the
keyboard for the first 2 hours to answer every comment — engagement in the first
hour is what decides the front page.

---

## r/selfhosted post (copy-paste)

**Title:**
`WatchTower: self-hosted deploys that diagnose and fix their own failures (rootless, runs on your own PC, ~35MB)`

**Body:**
```
r/selfhosted gets a new Coolify alternative every week, so here's the one thing
that's actually different: WatchTower repairs a failed deployment on its own.

When a deploy fails, it classifies the cause and (with autonomy on) applies a
safe fix and retries — port conflicts, OOM, registry flakes, bad env vars. What
it can't fix safely waits in an approval queue with a root-cause writeup.
Autonomy is OFF by default.

The rest of why it might fit your setup:
- Designed for a box you already own, not a rented VPS. Give that spare mini-PC
  a job.
- Rootless Podman (your choice — it auto-detects Docker too), no root daemon.
- Private by default over Tailscale; go public via Cloudflare when you want.
- One-click managed DBs (Postgres/MySQL/Maria/Mongo/Redis) with auto-wired
  connection strings + off-host backups to another device on your tailnet.
- ~35 MB idle control plane. No telemetry. Fully open source.

Desktop app or headless. Free forever (Apache-2.0 + ELv2).

Not affiliated with containrrr/watchtower (the Docker image updater) — different
project, I should probably rename.

Site: https://sinhaankur.github.io/WatchTower/
Repo: https://github.com/sinhaankur/WatchTower

Happy to answer anything — especially interested in what would make you actually
trust an app to auto-fix your deploys.
```

**Timing:** r/selfhosted is active evenings/weekends ET. Flair it appropriately.
Reply to every top comment; the mods and regulars reward genuine engagement.

---

## Before you post (the 30-minute pre-flight)

A launch converts a curious click into a user only if the landing holds up.
Check these first — a broken first impression wastes the one shot:

1. **The hook is above the fold** on the site (it is — the self-healing section).
2. **Download works on every OS** linked in the post — click each release asset.
3. **First-run is smooth** — a fresh install should reach "put a site live" with
   zero confusion. (This is where to spend polish effort — not the tray.)
4. **Don't over-promise.** The post says blue-green is roadmap; keep the site
   honest too (it already tags it "on the way"). An over-promise that bites a
   first user becomes the top comment.
5. **Be ready to say the rename line** — the containrrr/watchtower name clash
   will come up; own it before someone else does.

---

## The compounding, lower-effort channels (after the launch spike)

The HN/Reddit spike fades in 48h; these keep trickling:

- **awesome-selfhosted** — PR already submitted. This is the single best
  evergreen source of self-hosted users; chase the merge.
- **alternativeto.net** — list it as an alternative to Vercel, Coolify, Netlify,
  Heroku. People search these pages with buying intent.
- **Flathub / winget** — in progress (LISTINGS.md). Being in the OS "app store"
  is passive, durable discovery.
- **A 60-second demo video** — the self-heal loop (deploy fails → diagnosed →
  fixed → live) is inherently watchable. Embed it on the site + in the posts.
  (docs/DEMO_SCRIPT.md has the script.)
- **Google Search Console** — submit the site (LISTINGS.md notes it's pending);
  the SEO is already strong, it just needs to be indexed.

---

## What success looks like (so you know if it worked)

Not vanity. A good first launch =
- first **real issues** filed (someone hit a real edge → someone is using it),
- first **non-zero download counts**,
- one or two people who come back and star *after* trying it.

If the launch gets clicks but no returns, the signal is **first-run friction**,
not awareness — and that's the next thing to fix, measurably.
```
