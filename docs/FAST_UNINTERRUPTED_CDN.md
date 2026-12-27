# Fast & Uninterrupted — the CDN, multi-device & multi-tenant story

**Status:** design brief (2026-12-27). Grounds the "how do we make serving fast
and never interrupted" question in what already exists, names the one real gap,
and gives the plan. Companion to [CDN_STRATEGY.md](CDN_STRATEGY.md).

---

## The promise, in one line

> Host from a computer you already own — and have it serve **fast everywhere**
> and **never blink**, even while it redeploys or the box briefly drops.

A home PC is single-homed, bandwidth-limited, and sometimes offline. Three
things make that origin behave like a real cloud: an **edge CDN** (fast,
offloaded), **zero-downtime cutover** (never interrupted on deploy), and the
**multi-device mesh** (never interrupted when a box dies). Two of the three are
already built; this brief closes the gap in the middle.

---

## What's already true (don't rebuild)

| Capability | Where | State |
|---|---|---|
| Edge CDN per user domain (Cloudflare `proxied`) | `cloudflare_dns.sync_a_record` + persisted `cloudflare_proxied` | ✅ built |
| Purge edge cache on **every** deploy (incl. redeploy-same-IP) | `builder.py` §"Auto-purge" | ✅ built |
| Immutable-asset cache contract (hashed assets forever, HTML never) | `api/__init__.py`, tested | ✅ built |
| nginx reverse proxy in front of each site | `_apply_nginx_proxy_on_node` | ✅ built |
| Live multi-node membership (SWIM gossip) + failover | `mesh.py`, `failover.py` | ✅ built |
| Multi-tenant data model (`org_id` isolation, per-org encrypted secrets) | `database.py`, throughout | ✅ built (single-owner mode on desktop) |

So "fast" is largely **solved**: the edge serves cached assets close to every
visitor, the origin serves each asset once, and the cache contract means zero
revalidation round-trips. The gap is **"never interrupted."**

---

## The one real gap: the deploy interruption window

Today a deploy to a node does (`builder.py` `_deploy_to_one_node`):

```
podman stop <cname>   →   podman rm <cname>   →   podman run <new>
```

Between `stop` and the new container passing health, **the site is down** — a
few seconds of 502s. For a static site it's brief; for an app it's the whole
cold-start. That is the interruption.

### Fix: blue-green cutover behind the nginx proxy

The reverse proxy already in front of each site is exactly the lever. Instead
of stop-then-start:

1. **Start the new container alongside the old** on a fresh internal name/port
   (`<cname>-next`). Old one keeps serving.
2. **Health-check the new one** (HTTP 200 on `/`, with a timeout) — reuse the
   existing post-deploy health probe so a 404/500 build never goes live.
3. **Flip the nginx upstream** from old → new (rewrite the one `proxy_pass`
   line + `nginx -s reload`, which is itself graceful — in-flight requests
   finish on the old worker).
4. **Stop + rm the old container** only after the swap.

Result: **zero dropped requests.** No `stop` before the replacement is proven
healthy. This also strengthens self-heal: a bad deploy never takes the site
down because the old one stays up until the new one is confirmed good — a safe,
reversible cutover, which is the autonomy model the project already follows.

### The CDN makes even the swap invisible

Layer the edge on top and the already-tiny window disappears for visitors:

- **`stale-while-revalidate` / "Always Online"** — Cloudflare can serve the
  last-good cached page while the origin is momentarily unreachable, so a
  visitor mid-cutover (or mid-box-reboot) still gets a page. Enable it for
  proxied sites; it's the edge-side complement to blue-green.
- **Purge is already correct** — the new bytes invalidate the edge the moment
  the swap completes, so nobody is served stale *after* a successful deploy.

Fast (edge) + uninterrupted (blue-green at origin, serve-stale at edge) — the
two halves meet.

---

## Non-interrupted across *devices* (the mesh half)

The same promise, one layer up. `mesh.py` already tracks who's up in real time
and `failover.py` promotes a standby. To make multi-device serving seamless:

- **Health-aware DNS / LB** — when the mesh marks a node DEAD, steer the domain
  (Cloudflare record or LB pool) to a healthy node automatically. The CDN's
  serve-stale covers the seconds in between.
- **Smart placement (roadmap)** — the mesh knows node health + load; deploy
  placement can schedule onto the healthiest/closest node instead of a fixed
  one. This is the "decentralized deploy placement over the same fabric" the
  roadmap names.

---

## Multi-tenant, done safely

The model is already org-scoped. To run *multiple* users on one server:

- **Turn on owner-mode + role checks** at the API so every query is filtered by
  `org_id` — tenant A can never see tenant B. The audit log + per-org encrypted
  secrets already assume this.
- **Edge isolation** — never a blanket "cache everything" CDN rule (it would
  cache `/api/*` and leak one tenant's data to another). The origin cache
  contract is the guardrail; the CDN must *honour* origin headers, not override.
  (Already called out in CDN_STRATEGY §2.)

---

## Plan (small, independently shippable, in order)

1. **Blue-green cutover** in `_deploy_to_one_node` (start-health-swap-stop). The
   single highest-value step; removes the only real downtime. *(biggest win)*
2. **Enable `stale-while-revalidate` / Always Online** for proxied domains —
   one flag on the edge; masks the box briefly dropping.
3. **Health-aware domain steering** on mesh DEAD → re-point to a healthy node.
4. **Smart deploy placement** over the mesh (roadmap).
5. **Multi-tenant enforcement** pass (owner-mode + `org_id` filter audit).

Each lands as its own branch + PR, verified (`pytest` + web checks green) before
merge — the house habit.

---

## The story (for the site / GitHub page)

Three sentences, three proofs:

> **Your site, served fast everywhere.** A free Cloudflare edge sits in front —
> your home uplink serves each asset once; the edge serves it to the world.
>
> **It never blinks when you ship.** Deploys are blue-green: the new version is
> started and health-checked *before* the old one steps aside, so not a single
> request is dropped — and the edge serves the last-good page if the box is
> mid-swap.
>
> **It never blinks when a machine dies.** Your devices form a live mesh; if one
> drops, another is already serving, and the edge covers the seconds between.

Fast because of the edge. Uninterrupted because nothing is ever torn down before
its replacement is proven — at the container, and across your machines.
