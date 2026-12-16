# syntax=docker/dockerfile:1.7
# --platform=$BUILDPLATFORM pins the web-builder stage to the native build
# host's architecture (amd64 on GitHub Actions). web/dist is just static
# HTML/CSS/JS — platform-independent — so there's no reason to run `npm
# ci` inside QEMU-emulated arm64. Without this pin, `docker buildx build
# --platform linux/amd64,linux/arm64 .` runs the entire web-builder
# under arm64 emulation, where npm postinstall scripts that download
# native binaries (esbuild, swc, sharp) stall forever on emulated
# network calls. v1.14.3's `WatchTower Deployer / build-and-push` job
# hung for 3 hours on `RUN npm ci --legacy-peer-deps` for exactly this
# reason. With BUILDPLATFORM the same step finishes in ~30s. The final
# `COPY --from=web-builder` below brings the same dist/ output into
# both amd64 and arm64 runtime images.
FROM --platform=$BUILDPLATFORM node:20-alpine AS web-builder

WORKDIR /web
COPY web/package*.json ./
# BuildKit cache mount preserves npm's download cache across builds — even
# when a dependency change invalidates this layer, the tarballs we already
# pulled stay on disk and the next install is offline-fast.
#
# The explicit musl-rollup install after `npm ci` works around npm bug #4828
# (https://github.com/npm/cli/issues/4828): with a cached /root/.npm, `npm ci`
# can skip materialising a platform-specific OPTIONAL dependency even when it's
# in the lockfile. On alpine (musl) that leaves rollup unable to find its native
# binary — "Cannot find module @rollup/rollup-linux-x64-musl" — and `vite build`
# dies. Force-installing the musl binary (no-save, so the lockfile is untouched)
# guarantees it's present. If npm ci already placed it, this is a fast no-op.
RUN --mount=type=cache,target=/root/.npm \
    npm ci --prefer-offline --no-audit --no-fund \
    && npm install --no-save --prefer-offline --no-audit --no-fund @rollup/rollup-linux-x64-musl
COPY web/ ./
RUN npm run build


FROM python:3.12-slim-bookworm

LABEL org.opencontainers.image.title="WatchTower" \
    org.opencontainers.image.description="WatchTower deployment control plane with Podman and App Center workflows" \
    org.opencontainers.image.source="https://github.com/sinhaankur/WatchTower"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# apt-get upgrade pulls the patched Debian point-releases for base-image
# packages (bsdutils/libc-bin/libmount1/...) that Trivy flags as new CVEs
# are disclosed against python:3.12-slim-bookworm. Without it the image
# drifts red on the Container Scan gate purely from upstream disclosures,
# even when our own deps are clean.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    curl \
    git \
    rsync \
    openssh-client \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . /app
COPY --from=web-builder /web/dist /app/web/dist

# BuildKit cache mount keeps pip's wheel cache across builds. pyproject's
# `dynamic = ["version"]` (read from watchtower/__init__.py) means we
# can't cleanly separate dep install from package install, but the cache
# mount means a code-only change re-runs the install step against an
# already-warm wheel cache instead of redownloading every dep over the
# network. The cache itself never lands in the final image.
#
# `[all]` pulls every optional extra (fabric/openai/redis/rq). The image is
# the full-feature deployment target — it runs the RQ worker service, does
# SSH deploys, and powers the AI agent — so unlike a lean PyPI install it
# wants everything. (PyPI / pipx consumers get the lean default; see
# pyproject.toml [project.optional-dependencies].)
# Upgrade pip + setuptools + wheel first, then install the app. The stray
# base-image setuptools (70.3.0, CVE-2025-47273) is replaced by >=78.1.1.
# NOTE on the urllib3/msgpack/setuptools findings Trivy reports: these live in
# pip's VENDORED tree (pip/_vendor/*.dist-info) — pip bundles its own copies and
# imports them at runtime, so they must NOT be deleted (that breaks pip itself).
# Upgrading to current pip brings its vendor tree forward; any residual vendored
# metadata is excluded from the scan via skip-dirs in security-scan.yml, since
# it's not part of the app's importable dependency surface.
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --upgrade 'pip>=25.2' 'setuptools>=78.1.1' wheel \
    && pip install '.[all]'

# ── Run as a non-root user ──────────────────────────────────────────────────
# A deployment control plane that terminates a public web server, does
# SSH-out, and shells subprocesses should not run as root — a container
# escape or an RCE in any dependency then owns UID 0. Create an unprivileged
# `watchtower` user and hand it the two paths the app writes to at runtime:
#   - /data  → DB + Fernet secret key + backups (WATCHTOWER_DATA_DIR)
#   - /builds → git clones + build artifacts (WATCHTOWER_BUILD_DIR)
# Pinning these to owned, absolute paths (instead of the user's $HOME) keeps
# writes working regardless of how home resolves for a numeric UID, and makes
# them the obvious volume mount points for persistence.
RUN groupadd --system watchtower \
    && useradd --system --gid watchtower --home-dir /home/watchtower --create-home watchtower \
    && mkdir -p /data /builds \
    && chown -R watchtower:watchtower /data /builds /app

ENV WATCHTOWER_HOST=0.0.0.0 \
    WATCHTOWER_PORT=8000 \
    WATCHTOWER_DATA_DIR=/data \
    WATCHTOWER_BUILD_DIR=/builds

VOLUME ["/data"]

USER watchtower

EXPOSE 8000

# Readiness (/ready) verifies the DB is reachable, not just that the process
# is up (/health). The container HEALTHCHECK uses /ready so an image with a
# broken DB connection is reported unhealthy instead of falsely green.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8000/ready || exit 1

CMD ["watchtower-deploy", "serve", "--host", "0.0.0.0", "--port", "8000"]
