"""Runtime endpoints for Podman and WatchTower operations."""

from __future__ import annotations

import json
import logging
import os
import re
import signal
import shlex
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, List, Optional

import io
import tarfile

from watchtower._lazy_requests import requests  # lazy: ~19 MB not loaded until used
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

import watchtower
from watchtower.api import util
from watchtower.database import Project, get_db
import socket as _socket

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/runtime", tags=["Runtime"])

ROOT_DIR = Path(__file__).resolve().parents[2]


def _resolve_dev_dir() -> Path:
    # Mirrors the DB-path fallthrough so packaged builds (where ROOT_DIR lives
    # inside a read-only .app bundle) don't try to mkdir into site-packages.
    # Order: explicit data dir → repo-root .dev only if it already exists
    # (dev-clone behaviour) → ~/.watchtower/.dev.
    env_data_dir = os.getenv("WATCHTOWER_DATA_DIR")
    if env_data_dir:
        return Path(env_data_dir).expanduser() / ".dev"
    repo_dev = ROOT_DIR / ".dev"
    if repo_dev.exists():
        return repo_dev
    return Path.home() / ".watchtower" / ".dev"


DEV_DIR = _resolve_dev_dir()
PID_FILE = DEV_DIR / "watchtower-service.pid"
LOG_FILE = DEV_DIR / "watchtower-service.log"
TERMINAL_AUDIT_FILE = DEV_DIR / "terminal-audit.log.enc"
TERMINAL_MAX_OUTPUT = 12000
TERMINAL_MAX_ARGS = 20
TERMINAL_MAX_ARG_LENGTH = 300

try:
    from cryptography.fernet import Fernet
except Exception:  # pragma: no cover - optional import in some envs
    Fernet = None  # type: ignore[assignment]


TERMINAL_ALLOWED_COMMANDS = {
    "docker": {"allow_sudo": True, "must_sudo": False},
    "podman": {"allow_sudo": True, "must_sudo": False},
    "systemctl": {"allow_sudo": True, "must_sudo": True},
    "journalctl": {"allow_sudo": True, "must_sudo": False},
    "tailscale": {"allow_sudo": True, "must_sudo": False},
    "cloudflared": {"allow_sudo": True, "must_sudo": False},
    "nginx": {"allow_sudo": True, "must_sudo": True},
    "ls": {"allow_sudo": False, "must_sudo": False},
    "pwd": {"allow_sudo": False, "must_sudo": False},
    "whoami": {"allow_sudo": False, "must_sudo": False},
    "id": {"allow_sudo": False, "must_sudo": False},
    "uname": {"allow_sudo": False, "must_sudo": False},
    "df": {"allow_sudo": False, "must_sudo": False},
    "free": {"allow_sudo": False, "must_sudo": False},
    "uptime": {"allow_sudo": False, "must_sudo": False},
}


class DomainConnectRequest(BaseModel):
    domain: str = Field(min_length=3)
    subdomain: str = Field(default="app")
    target_host: str = Field(
        default="localhost:3000",
        description="Local service endpoint exposed by cloudflared",
    )


class DatabasePlanRequest(BaseModel):
    provider: str = Field(
        description=(
            "mongodb_atlas | aws_rds_postgres | oracle_freedb | supabase"
        )
    )
    app_name: str = Field(default="watchtower-app")
    db_name: str = Field(default="appdb")
    username: str = Field(default="appuser")
    region: str = Field(default="us-east-1")


class NginxConfigRequest(BaseModel):
    server_name: str = Field(default="app.example.com")
    upstream_host: str = Field(default="127.0.0.1:3000")


class VSCodeOpenRequest(BaseModel):
    path: str = Field(min_length=1, description="Absolute path to open in VS Code")


class TerminalCommandRequest(BaseModel):
    command: str = Field(min_length=1, max_length=1200)
    require_sudo: bool = Field(default=False)
    timeout_seconds: int = Field(default=20, ge=1, le=120)


def _get_terminal_audit_fernet() -> Fernet:
    key = os.getenv("WATCHTOWER_TERMINAL_AUDIT_KEY", "").strip()
    if not key:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "Terminal execution is disabled until WATCHTOWER_TERMINAL_AUDIT_KEY "
                "is configured for encrypted audit logging."
            ),
        )
    if Fernet is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "Terminal execution requires the 'cryptography' package for "
                "encrypted audit logging."
            ),
        )
    try:
        return Fernet(key.encode("utf-8"))
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "WATCHTOWER_TERMINAL_AUDIT_KEY is invalid. Expected a valid "
                "Fernet key (44-char URL-safe base64)."
            ),
        ) from exc


def _truncate_terminal_output(text: str) -> str:
    if len(text) <= TERMINAL_MAX_OUTPUT:
        return text
    suffix = "\n...[output truncated for safety]"
    return text[: TERMINAL_MAX_OUTPUT - len(suffix)] + suffix


# Hand-curated allowlist of short, well-known credential flags. The regex
# below catches the long-form variants (--api-key, --bearer, etc.) — this
# set covers single-letter or non-suffix flags the regex won't match.
_SENSITIVE_SHORT_FLAGS = {"-p", "-P", "-T"}

# A flag whose name ends in PASSWORD/SECRET/TOKEN/KEY/PWD/PASSWD or starts
# with BEARER. Matches "--password", "--api-key", "--bearer-token",
# "-API_TOKEN", "--gh-pat" via PAT, etc. Case-insensitive so YAML-style
# "--Api-Key" is caught too. The optional ``[A-Za-z0-9_-]*`` lets bare
# suffixes like "--password" match (no prefix between dashes and suffix).
_SENSITIVE_FLAG_RE = re.compile(
    r"^--?[A-Za-z0-9_-]*"
    r"(PASSWORD|PASSWD|PWD|SECRET|TOKEN|KEY|BEARER|PAT)$",
    re.IGNORECASE,
)

# Match "FOO_TOKEN=bar", "API_KEY=bar", "password=bar", etc. — anything
# whose key half ends in a credential-y suffix.
_SENSITIVE_KV_RE = re.compile(
    r"^([A-Za-z][A-Za-z0-9_-]*"
    r"(?:PASSWORD|PASSWD|PWD|SECRET|TOKEN|KEY|BEARER|PAT))=",
    re.IGNORECASE,
)


def _redact_sensitive_tokens(args: list[str]) -> list[str]:
    """Drop secrets from a command-line argv before it lands in audit logs.

    Three patterns are redacted:
      1. Known short flags (``-p``) — the *next* token becomes ``***``.
      2. Long-form credential flags matched by ``_SENSITIVE_FLAG_RE``
         (``--api-key``, ``--bearer-token``, etc.) — same: next token
         redacted.
      3. ``KEY=value`` style where the key half ends in a credential
         suffix — the whole token becomes ``KEY=***`` so the key name
         is preserved for triage but the value is gone.
    """
    redact_next = False
    redacted: list[str] = []
    for value in args:
        if redact_next:
            redacted.append("***")
            redact_next = False
            continue
        if value in _SENSITIVE_SHORT_FLAGS or _SENSITIVE_FLAG_RE.match(value):
            redacted.append(value)
            redact_next = True
            continue
        kv_match = _SENSITIVE_KV_RE.match(value)
        if kv_match:
            redacted.append(f"{kv_match.group(1)}=***")
            continue
        redacted.append(value)
    return redacted


def _append_encrypted_terminal_audit(
    fernet: Fernet,
    *,
    user_id: str,
    command: str,
    args: list[str],
    require_sudo: bool,
    exit_code: int,
    success: bool,
) -> None:
    DEV_DIR.mkdir(parents=True, exist_ok=True)
    payload = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "user_id": user_id,
        "command": command,
        "args": _redact_sensitive_tokens(args),
        "require_sudo": require_sudo,
        "exit_code": exit_code,
        "success": success,
    }
    encrypted = fernet.encrypt(
        json.dumps(payload, separators=(",", ":")).encode("utf-8")
    )
    with TERMINAL_AUDIT_FILE.open("ab") as f:
        f.write(encrypted + b"\n")


def _execute_terminal_command(
    payload: TerminalCommandRequest,
    *,
    user_id: str,
) -> dict[str, Any]:
    fernet = _get_terminal_audit_fernet()

    try:
        parts = shlex.split(payload.command.strip(), posix=True)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid command syntax.",
        ) from exc

    if not parts:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Command cannot be empty.",
        )

    command_name = parts[0]
    args = parts[1:]
    policy = TERMINAL_ALLOWED_COMMANDS.get(command_name)
    if not policy:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "Command is not allowed. Only approved operations commands "
                "are permitted."
            ),
        )

    if len(args) > TERMINAL_MAX_ARGS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Too many arguments. Maximum is {TERMINAL_MAX_ARGS}.",
        )

    if any(len(a) > TERMINAL_MAX_ARG_LENGTH for a in args):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                "One or more arguments are too long. "
                f"Maximum argument length is {TERMINAL_MAX_ARG_LENGTH}."
            ),
        )

    if payload.require_sudo and not policy["allow_sudo"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Sudo is not permitted for this command.",
        )

    if policy["must_sudo"] and not payload.require_sudo:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="This command must be run with sudo.",
        )

    final_cmd = [command_name, *args]
    if payload.require_sudo:
        final_cmd = ["sudo", "-n", *final_cmd]

    try:
        result = subprocess.run(
            final_cmd,
            capture_output=True,
            text=True,
            timeout=payload.timeout_seconds,
            cwd=str(ROOT_DIR),
            check=False,
        )
        stdout = _truncate_terminal_output(result.stdout.strip())
        stderr = _truncate_terminal_output(result.stderr.strip())
        success = result.returncode == 0
        _append_encrypted_terminal_audit(
            fernet,
            user_id=user_id,
            command=command_name,
            args=args,
            require_sudo=payload.require_sudo,
            exit_code=result.returncode,
            success=success,
        )
        return {
            "ok": success,
            "command": command_name,
            "args": _redact_sensitive_tokens(args),
            "require_sudo": payload.require_sudo,
            "exit_code": result.returncode,
            "stdout": stdout,
            "stderr": stderr,
        }
    except subprocess.TimeoutExpired as exc:
        _append_encrypted_terminal_audit(
            fernet,
            user_id=user_id,
            command=command_name,
            args=args,
            require_sudo=payload.require_sudo,
            exit_code=124,
            success=False,
        )
        raise HTTPException(
            status_code=status.HTTP_408_REQUEST_TIMEOUT,
            detail="Command timed out.",
        ) from exc
    except FileNotFoundError as exc:
        _append_encrypted_terminal_audit(
            fernet,
            user_id=user_id,
            command=command_name,
            args=args,
            require_sudo=payload.require_sudo,
            exit_code=127,
            success=False,
        )
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Command not found: {command_name}",
        ) from exc


def _command_exists(command: str) -> bool:
    ok, _, _, _ = _run_cmd(["which", command], timeout=3)
    return ok


# Well-known absolute install paths for tools that GUI installers drop
# outside the bare ``/usr/bin`` PATH that systemd / Electron-spawned
# processes inherit. Looked up only when ``which <cmd>`` fails, so a
# normal Homebrew / apt install (already on PATH) costs nothing extra.
def _resolve_tool_path(command: str) -> Optional[str]:
    """Return an absolute path to ``command`` or None if not installed.

    Thin wrapper over the shared resolver (watchtower.tool_resolver), which
    owns the PATH-then-GUI-fallback table. Kept under this name so existing
    call sites in this module don't churn. See tool_resolver for why the
    fallback table exists (macOS GUI bundles aren't on PATH).
    """
    from watchtower.tool_resolver import resolve_tool

    return resolve_tool(command)


def _tool_status(command: str, version_args: list[str]) -> dict[str, Any]:
    resolved = _resolve_tool_path(command)
    if not resolved:
        return {"installed": False, "version": None}
    _, out, err, _ = _run_cmd([resolved, *version_args], timeout=5)
    return {
        "installed": True,
        "version": out or err or "unknown",
    }


def _docker_status() -> dict[str, Any]:
    meta = _tool_status("docker", ["--version"])
    if not meta["installed"]:
        return {
            **meta,
            "daemon_available": False,
            "running_containers": 0,
            "sample_containers": [],
        }

    info_ok, _, _, _ = _run_cmd(["docker", "info"], timeout=8)
    ps_ok, ps_out, _, _ = _run_cmd(
        ["docker", "ps", "--format", "json"],
        timeout=10,
    )
    sample_containers: list[dict[str, str]] = []

    if ps_ok and ps_out:
        # docker ps --format json may return:
        #   - one JSON array per invocation (newer Docker / Podman),  or
        #   - one JSON object per line (older Docker)
        raw = ps_out.strip()
        rows: list[Any] = []
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                rows = parsed          # whole-array format
            else:
                rows = [parsed]        # shouldn't happen but handle it
        except json.JSONDecodeError:
            # Fall back to line-by-line
            for line in raw.splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                    if isinstance(obj, dict):
                        rows.append(obj)
                    elif isinstance(obj, list):
                        rows.extend(obj)
                except json.JSONDecodeError:
                    continue

        for row in rows[:5]:
            if not isinstance(row, dict):
                continue
            names = row.get("Names", row.get("Name", "unknown"))
            if isinstance(names, list):
                names = names[0] if names else "unknown"
            sample_containers.append(
                {
                    "name": str(names),
                    "image": row.get("Image", "unknown"),
                    "state": row.get("State", row.get("Status", "unknown")),
                }
            )

    return {
        **meta,
        "daemon_available": info_ok,
        "running_containers": len(sample_containers),
        "sample_containers": sample_containers,
    }


def _tailscale_status() -> dict[str, Any]:
    meta = _tool_status("tailscale", ["version"])
    if not meta["installed"]:
        return {
            **meta,
            "connected": False,
            "ip": None,
            "hostname": None,
        }

    # Use the absolute path resolution so GUI-installer locations
    # (e.g. /Applications/Tailscale.app/...) work even when the spawning
    # process's PATH is minimal.
    tailscale_bin = _resolve_tool_path("tailscale") or "tailscale"
    ip_ok, ip_out, _, _ = _run_cmd([tailscale_bin, "ip", "-4"], timeout=6)
    connected = ip_ok and bool(ip_out.strip())
    status_ok, status_out, _, _ = _run_cmd(
        [tailscale_bin, "status", "--json"],
        timeout=8,
    )

    hostname = None
    if status_ok and status_out:
        try:
            parsed = json.loads(status_out)
            self_data = parsed.get("Self") or {}
            hostname = self_data.get("HostName") or self_data.get("DNSName")
        except json.JSONDecodeError:
            hostname = None

    return {
        **meta,
        "connected": connected,
        "ip": ip_out.splitlines()[0] if connected else None,
        "hostname": hostname,
    }


def _cloudflared_status() -> dict[str, Any]:
    meta = _tool_status("cloudflared", ["--version"])
    if not meta["installed"]:
        return {
            **meta,
            "authenticated": False,
            "tunnels": [],
        }

    # This command can fail if user is not authenticated yet.
    list_ok, list_out, list_err, _ = _run_cmd(
        ["cloudflared", "tunnel", "list", "--output", "json"], timeout=10
    )
    if not list_ok:
        return {
            **meta,
            "authenticated": False,
            "tunnels": [],
            "auth_hint": list_err or "Run 'cloudflared tunnel login' first.",
        }

    tunnels: list[dict[str, str]] = []
    try:
        parsed = json.loads(list_out)
        for row in (parsed if isinstance(parsed, list) else [])[:10]:
            tunnels.append(
                {
                    "id": row.get("id", ""),
                    "name": row.get("name", ""),
                    "status": row.get("status", "unknown"),
                }
            )
    except json.JSONDecodeError:
        tunnels = []

    return {
        **meta,
        "authenticated": True,
        "tunnels": tunnels,
    }


def _coolify_status() -> dict[str, Any]:
    cli = _tool_status("coolify", ["--version"])
    if cli["installed"]:
        return {
            "installed": True,
            "version": cli["version"],
            "source": "coolify-cli",
        }

    # Fallback check: running Coolify container on host.
    docker_ok, docker_ps_out, _, _ = _run_cmd(
        ["docker", "ps", "--format", "json"], timeout=8
    )
    if docker_ok and docker_ps_out:
        raw = docker_ps_out.strip()
        rows: list[Any] = []
        try:
            parsed = json.loads(raw)
            rows = parsed if isinstance(parsed, list) else [parsed]
        except json.JSONDecodeError:
            for line in raw.splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                    rows.extend(obj if isinstance(obj, list) else [obj])
                except json.JSONDecodeError:
                    continue
        for row in rows:
            if not isinstance(row, dict):
                continue
            image = (row.get("Image") or "").lower()
            if "coolify" in image:
                return {
                    "installed": True,
                    "version": "container-running",
                    "source": "docker-container",
                }

    return {
        "installed": False,
        "version": None,
        "source": "not-detected",
    }


def _nginx_status() -> dict[str, Any]:
    meta = _tool_status("nginx", ["-v"])
    if not meta["installed"]:
        return {
            **meta,
            "config_test_ok": False,
            "running": False,
        }

    test_ok, _, test_err, _ = _run_cmd(["nginx", "-t"], timeout=8)
    active = _systemd_status("nginx.service") == "active"
    return {
        **meta,
        "config_test_ok": test_ok,
        "running": active,
        "config_test_output": test_err,
    }


def _database_plan(payload: DatabasePlanRequest) -> dict[str, Any]:
    provider = payload.provider.strip().lower()

    if provider == "mongodb_atlas":
        return {
            "provider": "MongoDB Atlas",
            "id": provider,
            "steps": [
                "Create a free Atlas cluster and database user.",
                "Allow your server IP in Network Access list.",
                "Get SRV URI and store as secret, not plaintext env.",
            ],
            "connection_example": (
                f"mongodb+srv://{payload.username}:<password>@"
                "cluster0.xxxxx.mongodb.net/"
                f"{payload.db_name}?retryWrites=true&w=majority"
            ),
            "env": {
                "MONGODB_URI": "<atlas-srv-uri>",
                "MONGODB_DB_NAME": payload.db_name,
            },
            "notes": [
                "Use podman secrets for MONGODB_URI.",
                "Enable TLS (default for Atlas SRV URLs).",
            ],
        }

    if provider == "aws_rds_postgres":
        return {
            "provider": "AWS RDS PostgreSQL",
            "id": provider,
            "steps": [
                "Create PostgreSQL RDS instance on free-tier eligible class.",
                "Open security group to app subnet or trusted IP only.",
                "Create application database and least-privilege role.",
            ],
            "connection_example": (
                f"postgresql://{payload.username}:<password>@"
                f"<rds-endpoint>.{payload.region}.rds.amazonaws.com:5432/"
                f"{payload.db_name}?sslmode=require"
            ),
            "env": {
                "DATABASE_URL": "<rds-postgres-url>",
                "PGSSLMODE": "require",
            },
            "notes": [
                "Keep backup retention enabled.",
                "Prefer private networking for production.",
            ],
        }

    if provider == "oracle_freedb":
        return {
            "provider": "Oracle FreeDB / Autonomous",
            "id": provider,
            "steps": [
                "Create Oracle cloud free database instance.",
                "Create app user schema and grant minimal permissions.",
                "Download wallet if required by chosen Oracle mode.",
            ],
            "connection_example": (
                "oracle+oracledb://"
                f"{payload.username}:<password>@<host>:1521/?"
                "service_name=<service>"
            ),
            "env": {
                "ORACLE_DSN": "<oracle-dsn>",
                "ORACLE_USER": payload.username,
                "ORACLE_PASSWORD": "<password>",
            },
            "notes": [
                "If wallet auth is required, mount wallet files securely.",
                "Use TLS-enabled endpoint whenever available.",
            ],
        }

    if provider == "supabase":
        return {
            "provider": "Supabase Postgres",
            "id": provider,
            "steps": [
                "Create project in Supabase and wait for database ready.",
                (
                    "Copy pooled Postgres connection string "
                    "from project settings."
                ),
                "Store service role key and DB URL as secrets.",
            ],
            "connection_example": (
                "postgresql://postgres:<password>@"
                "db.<project-ref>.supabase.co:5432/postgres?sslmode=require"
            ),
            "env": {
                "DATABASE_URL": "<supabase-postgres-url>",
                "SUPABASE_URL": "https://<project-ref>.supabase.co",
                "SUPABASE_ANON_KEY": "<anon-key>",
                "SUPABASE_SERVICE_ROLE_KEY": "<service-role-key>",
            },
            "notes": [
                "Use row-level security if client apps connect directly.",
                "Prefer pooled connection endpoint for scale.",
            ],
        }

    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail=(
            "Unsupported provider. Use mongodb_atlas, aws_rds_postgres, "
            "oracle_freedb, or supabase."
        ),
    )


def _nginx_proxy_config(payload: NginxConfigRequest) -> str:
    server_name = payload.server_name.strip()
    upstream = payload.upstream_host.strip()
    lines = [
        "server {",
        "    listen 80;",
        f"    server_name {server_name};",
        "",
        "    location / {",
        f"        proxy_pass http://{upstream};",
        "        proxy_http_version 1.1;",
        "        proxy_set_header Host $host;",
        "        proxy_set_header X-Real-IP $remote_addr;",
        "        proxy_set_header X-Forwarded-For"
        " $proxy_add_x_forwarded_for;",
        "        proxy_set_header X-Forwarded-Proto $scheme;",
        "        proxy_set_header Upgrade $http_upgrade;",
        '        proxy_set_header Connection "upgrade";',
        "    }",
        "}",
    ]
    return "\n".join(lines) + "\n"


def _linux_install_commands() -> dict[str, list[str]]:
    return {
        "podman": [
            "sudo apt update",
            "sudo apt install -y podman",
            "podman --version",
        ],
        "docker": [
            "curl -fsSL https://get.docker.com | sh",
            "sudo usermod -aG docker $USER",
            "docker --version",
        ],
        "coolify": [
            "curl -fsSL https://cdn.coollabs.io/coolify/install.sh | bash",
            "docker ps | grep coolify",
        ],
        "tailscale": [
            "curl -fsSL https://tailscale.com/install.sh | sh",
            "sudo tailscale up",
            "tailscale ip -4",
        ],
        "cloudflared": [
            (
                "curl -L https://github.com/cloudflare/cloudflared/"
                "releases/latest/download/cloudflared-linux-amd64.deb "
                "-o cloudflared.deb"
            ),
            "sudo dpkg -i cloudflared.deb",
            "cloudflared --version",
        ],
        "nginx": [
            "sudo apt update",
            "sudo apt install -y nginx",
            "sudo systemctl enable --now nginx",
            "nginx -v",
        ],
    }


def _mac_install_commands() -> dict[str, list[str]]:
    """Homebrew-based install commands for macOS.

    The previous endpoint returned the Linux/apt commands unconditionally,
    so Mac users following the UI hit a wall of "command not found" errors
    (`apt`, `dpkg`, `usermod`, `systemctl` — none of those exist on Mac).
    """
    return {
        "podman": [
            "brew install podman",
            "podman machine init",
            "podman machine start",
            "podman --version",
        ],
        "docker": [
            "# Docker Desktop has a GUI installer — easier than CLI on Mac:",
            "brew install --cask docker",
            "open -a Docker  # launches Docker Desktop; daemon needs ~30s to come up",
            "docker --version",
        ],
        "coolify": [
            "# Coolify is intended for Linux servers, not local Mac use.",
            "# Install it on a remote node, then add that node to WatchTower.",
            "# See: https://coolify.io/docs/installation",
        ],
        "tailscale": [
            "brew install --cask tailscale",
            "open -a Tailscale  # sign in via the menu bar app",
        ],
        "cloudflared": [
            "brew install cloudflared",
            "cloudflared --version",
        ],
        "nginx": [
            "brew install nginx",
            "brew services start nginx",
            "nginx -v",
        ],
    }


def _windows_install_commands() -> dict[str, list[str]]:
    """winget-based install commands for Windows. Falls back to chocolatey
    where winget doesn't have the package."""
    return {
        "podman": [
            "winget install --id RedHat.Podman",
            "podman machine init",
            "podman machine start",
            "podman --version",
        ],
        "docker": [
            "winget install --id Docker.DockerDesktop",
            "# Launch Docker Desktop from the Start menu; daemon takes ~30s.",
            "docker --version",
        ],
        "coolify": [
            "# Coolify is Linux-only. Install on a remote node and add that node to WatchTower.",
            "# See: https://coolify.io/docs/installation",
        ],
        "tailscale": [
            "winget install --id tailscale.tailscale",
        ],
        "cloudflared": [
            "winget install --id Cloudflare.cloudflared",
            "cloudflared --version",
        ],
        "nginx": [
            "# Easiest: chocolatey (`choco install nginx`)",
            "# Manual: download from https://nginx.org/en/download.html and run nginx.exe",
        ],
    }


def _install_commands_for_host() -> tuple[str, dict[str, list[str]]]:
    """Pick the right install-command set for the host OS."""
    platform = _host_platform()
    if platform == "mac":
        return platform, _mac_install_commands()
    if platform == "windows":
        return platform, _windows_install_commands()
    return platform, _linux_install_commands()


def _run_cmd(
    command: list[str], timeout: int = 10
) -> tuple[bool, str, str, int]:
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=str(ROOT_DIR),
            check=False,
        )
        return (
            result.returncode == 0,
            result.stdout.strip(),
            result.stderr.strip(),
            result.returncode,
        )
    except FileNotFoundError:
        return False, "", f"Command not found: {command[0]}", 127
    except subprocess.TimeoutExpired:
        return False, "", "Command timed out", 124


def _read_pid() -> int | None:
    if not PID_FILE.exists():
        return None
    try:
        return int(PID_FILE.read_text(encoding="utf-8").strip())
    except ValueError:
        return None


def _is_pid_running(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _podman_status() -> dict[str, Any]:
    installed, version_out, _, _ = _run_cmd(["podman", "--version"], timeout=5)
    if not installed:
        return {
            "installed": False,
            "version": None,
            "running_containers": 0,
            "sample_containers": [],
        }

    ps_ok, ps_out, _, _ = _run_cmd(
        ["podman", "ps", "--format", "json"], timeout=10
    )
    containers = []
    if ps_ok and ps_out:
        try:
            containers = json.loads(ps_out)
        except json.JSONDecodeError:
            containers = []

    sample = []
    for row in containers[:5]:
        names = row.get("Names") or []
        sample.append(
            {
                "name": names[0] if names else row.get("Id", "unknown")[:12],
                "image": row.get("Image", "unknown"),
                "state": row.get("State", "unknown"),
            }
        )

    return {
        "installed": True,
        "version": version_out,
        "running_containers": len(containers),
        "sample_containers": sample,
    }


def _systemd_status(service_name: str) -> str:
    ok, out, _, code = _run_cmd(
        ["systemctl", "is-active", service_name], timeout=5
    )
    if ok:
        return out or "active"
    if code == 127:
        return "unavailable"
    return out or "inactive"


def _host_platform() -> str:
    """Return one of 'mac', 'linux', 'windows' for UI dispatch.

    Used by service-control endpoints to decide whether the systemd-based
    code path even applies — everything below the watchdog/service surface
    was originally written assuming Linux+systemd, which silently fails on
    macOS (no systemctl) and Windows (no systemd at all).
    """
    if sys.platform == "darwin":
        return "mac"
    if sys.platform == "win32":
        return "windows"
    return "linux"


# Per-platform message shown when a systemd-only feature is requested on a
# host without systemd. Keep these short and actionable — the UI surfaces
# them verbatim under each card.
_SYSTEMD_PLATFORM_NOTES = {
    "mac": (
        "macOS does not use systemd. WatchTower's auto-restart and auto-update "
        "daemons are intended for Linux server installs. On Mac, your containers "
        "run while the WatchTower app is open."
    ),
    "windows": (
        "Windows does not use systemd. WatchTower's auto-restart and auto-update "
        "daemons are intended for Linux server installs. On Windows, run "
        "WatchTower at startup via Task Scheduler if you need persistent operation."
    ),
}


def _background_status() -> dict[str, Any]:
    pid = _read_pid()
    running = _is_pid_running(pid)
    if not running and PID_FILE.exists():
        PID_FILE.unlink(missing_ok=True)

    log_tail = ""
    if LOG_FILE.exists():
        lines = LOG_FILE.read_text(
            encoding="utf-8", errors="ignore"
        ).splitlines()
        log_tail = "\n".join(lines[-8:])

    return {
        "running": running,
        "pid": pid if running else None,
        "pid_file": str(PID_FILE),
        "log_file": str(LOG_FILE),
        "log_tail": log_tail,
    }


_PORT_RANGE_START = 3000
_PORT_RANGE_END = 4000  # exclusive


def _is_port_free(port: int) -> bool:
    """Race-free port-availability check.

    Bind to 127.0.0.1:port, close immediately. If bind fails (EADDRINUSE
    or similar) the port is taken; if it succeeds it's free at this
    instant. Don't set SO_REUSEADDR — that would make the bind succeed
    against TIME_WAIT sockets and we'd recommend a port that's still
    closing down.
    """
    s = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False
    finally:
        s.close()


def pick_free_port_for_user(db: Session, user_id, excluded: Optional[set] = None) -> Optional[int]:
    """Internal port picker shared by /recommend-port and /auto-fix.

    Walks the project port range, skipping ports that are (a) explicitly
    excluded by the caller, (b) already assigned to one of this user's
    projects, or (c) currently held by some other process. Returns the
    first surviving port, or None if the whole range is occupied.

    Factored out so the autonomous-ops auto-fix path can call it
    directly without re-doing the API request inside the same process.
    """
    excluded_set: set[int] = set(excluded or ())
    rows = (
        db.query(Project.recommended_port)
        .filter(
            Project.owner_id == user_id,
            Project.recommended_port.isnot(None),
        )
        .all()
    )
    for (p,) in rows:
        if p:
            excluded_set.add(int(p))

    for port in range(_PORT_RANGE_START, _PORT_RANGE_END):
        if port in excluded_set:
            continue
        if _is_port_free(port):
            return port
    return None


@router.get("/recommend-port")
async def recommend_port(
    exclude: str = "",
    db: Session = Depends(get_db),
    current_user: dict = Depends(util.get_current_user),
):
    """Pick a free TCP port from 3000-3999 for the wizard's "we'll use
    port X" affordance.

    Selection rules, in order:
      1. Skip ports the caller passes in ``?exclude=3000,3001`` (lets the
         wizard refresh the suggestion when the user dismisses the first).
      2. Skip ports already assigned to one of the caller's projects so two
         projects in the same workspace don't collide on the recommended
         port even before either is deployed.
      3. Skip ports whose ``bind("127.0.0.1", p)`` fails right now.

    The first port that survives all three is returned. The caller (the
    wizard) treats this as a *suggestion* — the source of truth at deploy
    time is whatever ``Project.recommended_port`` was persisted as plus a
    fresh validation, since a port free at create time can be taken at
    deploy time.

    Returns 503 if every port in the range is unavailable.
    """
    excluded: set[int] = set()
    for raw in exclude.split(","):
        raw = raw.strip()
        if not raw:
            continue
        try:
            p = int(raw)
        except ValueError:
            continue
        if 1 <= p <= 65535:
            excluded.add(p)

    user_id = util.canonical_user_id(db, current_user)
    chosen = pick_free_port_for_user(db, user_id, excluded=excluded)
    if chosen is not None:
        return {
            "port": chosen,
            "range_start": _PORT_RANGE_START,
            "range_end": _PORT_RANGE_END - 1,
        }

    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail=(
            f"No free port available in {_PORT_RANGE_START}-{_PORT_RANGE_END - 1}. "
            "Either too many local services are running or the user has assigned "
            "this whole range to other projects."
        ),
    )


@router.get("/nixpacks-status")
async def nixpacks_status(_current_user: dict = Depends(util.get_current_user)):
    """Report whether a usable Nixpacks binary is available to the build
    pipeline.

    The SPA polls this when a deploy starts; if ``available`` is False
    we show an actionable banner ("Local-podman deploys require Nixpacks
    — install via …") rather than letting the build silently fail later.

    ``source`` is one of:
      * ``env`` — picked up via ``WATCHTOWER_NIXPACKS_BIN`` override
      * ``bundled`` — the binary shipped inside the desktop installer
      * ``system`` — found on PATH (dev clone, or user-installed)
      * ``missing`` — none of the above worked

    ``platform_supported`` is False on platforms upstream doesn't build
    binaries for (Windows). Distinguishing "missing on a supported
    platform" from "platform doesn't have it" lets the UI show different
    copy ("Install Nixpacks" vs "Use WSL on Windows").
    """
    from watchtower import build_tools

    resolution = build_tools.find_nixpacks()
    version: Optional[str] = None
    if resolution.path is not None:
        version = build_tools.get_nixpacks_version(resolution.path)

    drift = (
        version is not None
        and version != build_tools.NIXPACKS_EXPECTED_VERSION
    )

    return {
        "available": resolution.path is not None,
        "source": resolution.source,
        "path": str(resolution.path) if resolution.path else None,
        "version": version,
        "expected_version": build_tools.NIXPACKS_EXPECTED_VERSION,
        "version_drift": drift,
        "platform_supported": resolution.platform_supported,
    }


@router.get("/environment")
async def runtime_environment():
    """Return enough state for the SPA to know *which* WatchTower it is.

    Public endpoint so the badge renders even on the login page (where
    knowing "you're hitting the dev clone backend, not the .app" is the
    whole point). No secrets — only paths + flags + version.

    Surfaces:
      * ``env`` — operator-set ``WATCHTOWER_ENV`` (dev | staging | prod);
        defaults to "production" so omitting it doesn't accidentally mark
        a real install as dev.
      * ``mode`` — best-effort guess at *how* the backend was launched
        (desktop-spawned | dev-clone | pipx | wheel | docker), based on
        the process's executable path. Heuristic, but stable enough for
        a badge.
      * ``insecure_dev_auth`` — mirror of the existing flag so the
        badge can warn loudly when set in non-dev installs.
      * Plus version, hostname, db kind, data dir, web-dist source —
        the things you'd ask if a user said "is this the right
        instance?"
    """
    import platform
    import sys
    from pathlib import Path
    import sqlalchemy as _sa

    from watchtower import __version__
    from watchtower.database import engine

    env = os.getenv("WATCHTOWER_ENV", "production").lower()
    insecure_dev_auth = os.getenv("WATCHTOWER_ALLOW_INSECURE_DEV_AUTH", "false").lower() == "true"

    # The Electron desktop app sets WATCHTOWER_LAUNCH explicitly when it spawns
    # this backend — authoritative, so a relocated .app or a dev-spawned Python
    # never falls through to "unknown". Otherwise guess from the exe path.
    launch = os.getenv("WATCHTOWER_LAUNCH", "").strip().lower()
    exe_path = sys.executable.lower()
    if launch:
        mode = launch
    elif "/applications/watchtower.app/" in exe_path:
        mode = "desktop"
    elif "/.local/pipx/" in exe_path:
        mode = "pipx"
    elif "/.venv/" in exe_path or "/venv/" in exe_path:
        mode = "dev-clone"
    elif "/site-packages/" in exe_path:
        mode = "wheel"
    elif Path("/.dockerenv").exists() or os.getenv("KUBERNETES_SERVICE_HOST"):
        mode = "container"
    else:
        mode = "unknown"

    db_url = str(engine.url)
    db_kind = "sqlite" if db_url.startswith("sqlite") else (
        "postgres" if db_url.startswith("postgres") else _sa.make_url(db_url).get_backend_name()
    )
    db_path = None
    if db_url.startswith("sqlite"):
        # Strip sqlite:/// or sqlite:////
        db_path = db_url.split("sqlite:///", 1)[-1]

    web_dist_env = os.getenv("WATCHTOWER_WEB_DIST")
    web_dist_source = "env-override" if web_dist_env else "in-tree"

    return {
        "env": env,
        "mode": mode,
        "version": __version__,
        "insecure_dev_auth": insecure_dev_auth,
        "hostname": platform.node(),
        "platform": platform.platform(terse=True),
        "python": sys.version.split()[0],
        "db": {"kind": db_kind, "path": db_path},
        "web_dist_source": web_dist_source,
    }


@router.get("/status")
async def runtime_status(_current_user: dict = Depends(util.get_current_user)):
    """Summarize local Podman and WatchTower runtime health."""
    podman = _podman_status()
    watchtower_cmd_ok, _, watchtower_cmd_err, _ = _run_cmd(
        [sys.executable, "-m", "watchtower", "--help"], timeout=10
    )

    return {
        "podman": podman,
        "watchtower": {
            "cli_available": watchtower_cmd_ok,
            "cli_error": None if watchtower_cmd_ok else watchtower_cmd_err,
            "systemd_service": _systemd_status("watchtower.service"),
            "appcenter_service": _systemd_status(
                "watchtower-appcenter.service"
            ),
            "background_process": _background_status(),
        },
    }


@router.post("/watchtower/start-background")
async def start_watchtower_background(
    _current_user: dict = Depends(util.get_current_user)
):
    """Start WatchTower updater loop as a detached background process."""
    DEV_DIR.mkdir(parents=True, exist_ok=True)

    existing_pid = _read_pid()
    if _is_pid_running(existing_pid):
        return {
            "status": "already_running",
            "message": (
                "WatchTower background process is already running "
                f"(PID {existing_pid})."
            ),
            "pid": existing_pid,
            "log_file": str(LOG_FILE),
        }

    with LOG_FILE.open("a", encoding="utf-8") as log_file:
        process = subprocess.Popen(  # noqa: S603
            [sys.executable, "-m", "watchtower", "start"],
            cwd=str(ROOT_DIR),
            stdout=log_file,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            env={
                **os.environ,
                "PYTHONUNBUFFERED": "1",
            },
        )

    PID_FILE.write_text(str(process.pid), encoding="utf-8")
    time.sleep(0.8)

    if not _is_pid_running(process.pid):
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=(
                "WatchTower background process failed to start. "
                f"Check log at {LOG_FILE}"
            ),
        )

    return {
        "status": "started",
        "message": "WatchTower background process started.",
        "pid": process.pid,
        "log_file": str(LOG_FILE),
    }


@router.post("/watchtower/stop-background")
async def stop_watchtower_background(
    _current_user: dict = Depends(util.get_current_user)
):
    """Stop detached WatchTower updater process started by the runtime API."""
    pid = _read_pid()
    if not _is_pid_running(pid):
        PID_FILE.unlink(missing_ok=True)
        return {
            "status": "not_running",
            "message": "WatchTower background process is not running.",
        }

    os.kill(pid, signal.SIGTERM)
    time.sleep(0.4)
    still_running = _is_pid_running(pid)
    if still_running:
        os.kill(pid, signal.SIGKILL)

    PID_FILE.unlink(missing_ok=True)

    return {
        "status": "stopped",
        "message": "WatchTower background process stopped.",
        "pid": pid,
    }


@router.post("/watchtower/update-now")
async def watchtower_update_now(
    _current_user: dict = Depends(util.get_current_user)
):
    """Run one immediate WatchTower update check and return command output."""
    ok, out, err, code = _run_cmd(
        [sys.executable, "-m", "watchtower", "update-now"], timeout=120
    )
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "message": "Update check failed",
                "exit_code": code,
                "stderr": err,
                "stdout": out,
            },
        )

    return {
        "status": "ok",
        "message": "Update check completed.",
        "stdout": out,
    }


@router.get("/integrations/status")
async def integrations_status(
    _current_user: dict = Depends(util.get_current_user),
):
    """Return host integration readiness for team onboarding."""
    return {
        "podman": _podman_status(),
        "docker": _docker_status(),
        "coolify": _coolify_status(),
        "tailscale": _tailscale_status(),
        "cloudflared": _cloudflared_status(),
        "nginx": _nginx_status(),
    }


@router.get("/integrations/install-commands")
async def integrations_install_commands(
    _current_user: dict = Depends(util.get_current_user),
):
    """Return copy-ready install commands for each supported integration.

    Platform-aware: returns Homebrew commands on macOS, winget on
    Windows, apt on Linux. Previously returned the apt set
    unconditionally, which left Mac/Windows users with `command not
    found` for every step (apt, dpkg, usermod, systemctl).
    """
    platform, commands = _install_commands_for_host()
    return {
        "os": platform,
        "commands": commands,
    }


@router.post("/integrations/domain/connect")
async def integrations_domain_connect(
    payload: DomainConnectRequest,
    _current_user: dict = Depends(util.get_current_user),
):
    """Return guided Cloudflare tunnel commands for a domain/subdomain."""
    domain = payload.domain.strip().lower()
    subdomain = payload.subdomain.strip().lower()
    target = payload.target_host.strip()

    if "." not in domain:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Provide a valid domain, for example: example.com",
        )

    hostname = f"{subdomain}.{domain}"
    tunnel_name = f"watchtower-{subdomain}"

    commands = [
        "cloudflared tunnel login",
        f"cloudflared tunnel create {tunnel_name}",
        f"cloudflared tunnel route dns {tunnel_name} {hostname}",
        (
            "cloudflared tunnel run "
            f"--url http://{target} {tunnel_name}"
        ),
    ]

    return {
        "hostname": hostname,
        "tunnel_name": tunnel_name,
        "target_host": target,
        "commands": commands,
        "notes": [
            (
                "Run cloudflared on the same machine that can reach "
                "your WatchTower app."
            ),
            (
                "Use Cloudflare Zero Trust dashboard to keep "
                "the tunnel always-on as a service."
            ),
            (
                "For production, point the tunnel URL to your reverse "
                "proxy (for example caddy:80)."
            ),
        ],
    }


@router.post("/integrations/database/plan")
async def integration_database_plan(
    payload: DatabasePlanRequest,
    _current_user: dict = Depends(util.get_current_user),
):
    """Return guided setup plan for supported managed database providers."""
    return _database_plan(payload)


@router.post("/integrations/nginx/config")
async def integration_nginx_config(
    payload: NginxConfigRequest,
    _current_user: dict = Depends(util.get_current_user),
):
    """Return sample Nginx reverse proxy config and setup steps."""
    return {
        "server_name": payload.server_name.strip(),
        "upstream_host": payload.upstream_host.strip(),
        "config": _nginx_proxy_config(payload),
        "steps": [
            "Save config under /etc/nginx/sites-available/watchtower.conf",
            "ln -s to sites-enabled and remove default site if needed",
            "Run nginx -t and reload with systemctl reload nginx",
        ],
    }


@router.get("/integrations/vscode/status")
async def vscode_status(
    _current_user: dict = Depends(util.get_current_user),
):
    """Return VS Code CLI availability and host root directory."""
    installed = _command_exists("code")
    version: str | None = None
    if installed:
        ok, out, _, _ = _run_cmd(["code", "--version"], timeout=5)
        if ok and out.strip():
            version = out.strip().splitlines()[0]
    return {
        "installed": installed,
        "version": version,
        "root_dir": str(ROOT_DIR),
        "install_instructions": {
            "linux": (
                "Download VS Code from https://code.visualstudio.com/download "
                "or install via: sudo snap install --classic code"
            ),
            "macos": (
                "Download VS Code from https://code.visualstudio.com/download. "
                "Then open VS Code → Command Palette → 'Shell Command: Install code in PATH'"
            ),
            "windows": "Download VS Code from https://code.visualstudio.com/download",
        },
    }


@router.post("/integrations/vscode/open")
async def vscode_open(
    payload: VSCodeOpenRequest,
    _current_user: dict = Depends(util.get_current_user),
):
    """Open a directory or file in VS Code via the `code` CLI on the server."""
    path = Path(payload.path.strip()).expanduser().resolve()
    if not path.exists():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Path not found: {path}",
        )
    if not _command_exists("code"):
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=(
                "VS Code CLI (`code`) is not installed on this host. "
                "Install VS Code and run 'Shell Command: Install code in PATH'."
            ),
        )
    ok, _, err, _ = _run_cmd(["code", str(path)], timeout=10)
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=err or "Failed to launch VS Code.",
        )
    return {"opened": str(path)}




def _podman_watchdog_status() -> dict[str, Any]:
    """Return whether the Podman auto-restart watchdog is enabled.

    On non-Linux hosts we short-circuit with ``supported: False`` — the
    feature relies on systemd which doesn't exist on Mac/Windows. The UI
    uses the ``platform`` + ``message`` to render appropriate guidance
    instead of a useless "unavailable" toggle.
    """
    platform = _host_platform()
    if platform != "linux":
        return {
            "service": "podman-restart.service",
            "active": False,
            "enabled": False,
            "state": "not-applicable",
            "supported": False,
            "platform": platform,
            "message": _SYSTEMD_PLATFORM_NOTES.get(platform, ""),
        }

    restart_state = _systemd_status("podman-restart.service")
    enabled_ok, enabled_out, _, _ = _run_cmd(
        ["systemctl", "is-enabled", "podman-restart.service"], timeout=5
    )
    return {
        "service": "podman-restart.service",
        "active": restart_state == "active",
        "enabled": enabled_ok and enabled_out.strip() in ("enabled", "enabled-runtime"),
        "state": restart_state,
        "supported": True,
        "platform": platform,
    }


@router.get("/podman/watchdog")
async def get_podman_watchdog(
    _current_user: dict = Depends(util.get_current_user),
):
    """Return Podman watchdog (auto-restart on boot) status."""
    return _podman_watchdog_status()


@router.post("/podman/watchdog/enable")
async def enable_podman_watchdog(
    _current_user: dict = Depends(util.get_current_user),
):
    """Enable podman-restart.service so Podman containers auto-restart on boot.

    Containers must be started with ``--restart=always`` (or ``on-failure``)
    for the service to restart them.  This call also starts the service now.
    """
    platform = _host_platform()
    if platform != "linux":
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=_SYSTEMD_PLATFORM_NOTES.get(platform, "Not supported on this host."),
        )
    ok_enable, _, err_enable, _ = _run_cmd(
        ["sudo", "-n", "systemctl", "enable", "--now", "podman-restart.service"],
        timeout=15,
    )
    if not ok_enable:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=(
                "Failed to enable podman-restart.service. "
                f"Ensure sudo privileges: {err_enable}"
            ),
        )
    return {
        "status": "enabled",
        "message": (
            "podman-restart.service is now enabled and active. "
            "Containers started with --restart=always will auto-restart on boot."
        ),
        "watchdog": _podman_watchdog_status(),
    }


@router.post("/podman/watchdog/disable")
async def disable_podman_watchdog(
    _current_user: dict = Depends(util.get_current_user),
):
    """Disable the Podman watchdog service."""
    platform = _host_platform()
    if platform != "linux":
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=_SYSTEMD_PLATFORM_NOTES.get(platform, "Not supported on this host."),
        )
    ok, _, err, _ = _run_cmd(
        ["sudo", "-n", "systemctl", "disable", "--now", "podman-restart.service"],
        timeout=15,
    )
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=(
                f"Failed to disable podman-restart.service: {err}"
            ),
        )
    return {
        "status": "disabled",
        "message": "podman-restart.service disabled. Containers will not auto-restart on boot.",
        "watchdog": _podman_watchdog_status(),
    }


# ── WatchTower auto-update daemon (watchtower.service) ──────────────────────
# Sibling of the Podman watchdog above. Where podman-restart.service brings
# user containers back after a reboot, watchtower.service keeps them up to
# date (the `watchtower start` poll-pull-restart loop). Same UX shape:
# read status, toggle enable/disable. Configured via config/watchtower.yml
# which has its own GET/PUT endpoints further down.

_WATCHTOWER_SERVICE = "watchtower.service"


def _watchtower_service_status() -> dict[str, Any]:
    platform = _host_platform()
    if platform != "linux":
        return {
            "service": _WATCHTOWER_SERVICE,
            "active": False,
            "enabled": False,
            "state": "not-applicable",
            "installed": False,
            "supported": False,
            "platform": platform,
            "message": _SYSTEMD_PLATFORM_NOTES.get(platform, ""),
        }
    state = _systemd_status(_WATCHTOWER_SERVICE)
    enabled_ok, enabled_out, _, _ = _run_cmd(
        ["systemctl", "is-enabled", _WATCHTOWER_SERVICE], timeout=5
    )
    enabled_value = enabled_out.strip() if enabled_ok else ""
    return {
        "service": _WATCHTOWER_SERVICE,
        "active": state == "active",
        "enabled": enabled_value in ("enabled", "enabled-runtime"),
        "state": state,
        # The unit might not be installed at all (manual `pip install` users
        # never ran the install script). Surface that distinctly so the UI
        # can show "install the unit file" instead of an enable toggle.
        "installed": enabled_value not in ("", "not-found"),
        "supported": True,
        "platform": platform,
    }


@router.get("/watchtower-service/status")
async def get_watchtower_service_status(
    _current_user: dict = Depends(util.get_current_user),
):
    """Status of the watchtower.service systemd unit."""
    return _watchtower_service_status()


@router.post("/watchtower-service/enable")
async def enable_watchtower_service(
    _current_user: dict = Depends(util.get_current_user),
):
    """Enable + start watchtower.service so the auto-update daemon
    runs on boot. Idempotent — calling repeatedly is safe.
    """
    platform = _host_platform()
    if platform != "linux":
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=_SYSTEMD_PLATFORM_NOTES.get(platform, "Not supported on this host."),
        )
    ok, _, err, _ = _run_cmd(
        ["sudo", "-n", "systemctl", "enable", "--now", _WATCHTOWER_SERVICE],
        timeout=20,
    )
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=(
                f"Failed to enable {_WATCHTOWER_SERVICE}. "
                f"Make sure the unit file is installed (run "
                f"scripts/install-watchtower-linux-full.sh once) and that "
                f"the API host has passwordless sudo for systemctl. "
                f"Error: {err}"
            ),
        )
    return {
        "status": "enabled",
        "message": f"{_WATCHTOWER_SERVICE} is enabled and active. "
                   "Auto-update will run on boot.",
        "watchdog": _watchtower_service_status(),
    }


@router.post("/watchtower-service/disable")
async def disable_watchtower_service(
    _current_user: dict = Depends(util.get_current_user),
):
    """Stop + disable watchtower.service. Containers will not be
    auto-updated until the service is re-enabled.
    """
    platform = _host_platform()
    if platform != "linux":
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=_SYSTEMD_PLATFORM_NOTES.get(platform, "Not supported on this host."),
        )
    ok, _, err, _ = _run_cmd(
        ["sudo", "-n", "systemctl", "disable", "--now", _WATCHTOWER_SERVICE],
        timeout=20,
    )
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to disable {_WATCHTOWER_SERVICE}: {err}",
        )
    return {
        "status": "disabled",
        "message": f"{_WATCHTOWER_SERVICE} disabled. "
                   "Containers will not be auto-updated until you re-enable.",
        "watchdog": _watchtower_service_status(),
    }


# ── WatchTower auto-update config (watchtower.yml) ──────────────────────────
# The config file the watchtower CLI reads. Until now users had to SSH in
# and edit it by hand. These endpoints expose a curated subset of the
# settings that matter for end-user control: poll interval, dry-run
# mode, image cleanup, and include/exclude container patterns.

import yaml as _yaml  # noqa: E402  (late import — yaml isn't a hot path)


def _config_search_paths() -> list[Path]:
    """Same priority order the CLI uses, plus the user data dir."""
    return [
        Path(p) for p in (
            os.getenv("WATCHTOWER_CONFIG"),
            "/etc/watchtower/watchtower.yml",
            "/opt/watchtower/config/watchtower.yml",
            os.path.join(os.path.expanduser("~"), ".watchtower", "watchtower.yml"),
            "config/watchtower.yml",
            "watchtower.yml",
        ) if p
    ]


def _resolve_config_path() -> Path:
    """Pick the path to read/write the watchtower.yml.

    Priority:
      1. WATCHTOWER_CONFIG env — explicit override always wins (even if
         the file doesn't exist yet, it's the user's intended location).
      2. Existing file at any of the standard search paths.
      3. Default write location: WATCHTOWER_DATA_DIR/watchtower.yml or
         ~/.watchtower/watchtower.yml.
    """
    explicit = os.getenv("WATCHTOWER_CONFIG")
    if explicit:
        return Path(explicit)
    for p in _config_search_paths():
        if p.is_file():
            return p
    # Default write location — mirrors what _ensure_secret_key uses.
    data_dir = Path(
        os.getenv("WATCHTOWER_DATA_DIR")
        or os.path.join(os.path.expanduser("~"), ".watchtower")
    )
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir / "watchtower.yml"


class WatchtowerConfigUpdate(BaseModel):
    """Subset of watchtower.yml that's safe to edit from the UI.

    We don't expose the notifications block here (SMTP creds belong in
    a different flow) or arbitrary YAML keys (would break the loader).
    """
    interval: int = Field(300, ge=30, le=86400)
    monitor_only: bool = False
    cleanup: bool = True
    include: List[str] = []
    exclude: List[str] = []


# `from __future__ import annotations` (top of this module) turns every
# annotation into a string/forward-ref. Pydantic 2.13+ validates FastAPI body
# models more strictly and raises "not fully defined" at request time unless
# the refs are resolved up front. Rebuilding here resolves List[str] etc.
# against this module's namespace once, at import — cheap, explicit, and the
# fix for the 3 config-roundtrip test failures after the fastapi/pydantic bump.
WatchtowerConfigUpdate.model_rebuild()


@router.get("/watchtower/config")
async def get_watchtower_config(
    _current_user: dict = Depends(util.get_current_user),
):
    """Return the current watchtower.yml settings (safe subset)."""
    path = _resolve_config_path()
    cfg: dict[str, Any] = {}
    if path.is_file():
        try:
            cfg = _yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        except Exception as exc:  # pragma: no cover — diagnostic surface
            logger.exception("Failed to parse %s", path)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Could not parse {path}: {exc}",
            )

    wt = cfg.get("watchtower", {}) if isinstance(cfg, dict) else {}
    containers = cfg.get("containers", {}) if isinstance(cfg, dict) else {}
    return {
        "path": str(path),
        "exists": path.is_file(),
        "interval": int(wt.get("interval", 300)),
        "monitor_only": bool(wt.get("monitor_only", False)),
        "cleanup": bool(wt.get("cleanup", True)),
        "include": list(containers.get("include") or []),
        "exclude": list(containers.get("exclude") or []),
    }


@router.put("/watchtower/config")
async def put_watchtower_config(
    data: WatchtowerConfigUpdate,
    _current_user: dict = Depends(util.get_current_user),
):
    """Write the watchtower.yml settings the user just changed.

    Preserves any keys we don't expose (notifications, etc.) by
    round-tripping through the existing file when one exists.
    Triggers a `systemctl restart` if the watchtower.service is
    currently active so the new settings take effect immediately.
    """
    path = _resolve_config_path()

    existing: dict[str, Any] = {}
    if path.is_file():
        try:
            existing = _yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        except Exception:
            existing = {}

    if not isinstance(existing, dict):
        existing = {}
    existing.setdefault("watchtower", {})
    existing.setdefault("containers", {})
    existing["watchtower"]["interval"] = data.interval
    existing["watchtower"]["monitor_only"] = data.monitor_only
    existing["watchtower"]["cleanup"] = data.cleanup
    existing["containers"]["include"] = data.include
    existing["containers"]["exclude"] = data.exclude

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        _yaml.safe_dump(existing, sort_keys=False, default_flow_style=False),
        encoding="utf-8",
    )

    # If the service is running, restart so the new config takes effect.
    # No-op (and silent) if the service isn't installed / isn't running.
    restart_status = "skipped"
    if _systemd_status(_WATCHTOWER_SERVICE) == "active":
        ok, _, _, _ = _run_cmd(
            ["sudo", "-n", "systemctl", "restart", _WATCHTOWER_SERVICE],
            timeout=15,
        )
        restart_status = "restarted" if ok else "restart_failed"

    return {
        "path": str(path),
        "restart": restart_status,
        "config": {
            "interval": data.interval,
            "monitor_only": data.monitor_only,
            "cleanup": data.cleanup,
            "include": data.include,
            "exclude": data.exclude,
        },
    }


@router.get("/terminal/policy")
async def terminal_policy(
    _current_user: dict = Depends(util.get_current_user),
):
    """Expose safe terminal execution policy for the UI."""
    return {
        "enabled": bool(os.getenv("WATCHTOWER_TERMINAL_AUDIT_KEY", "").strip()),
        "encryption_required": True,
        "audit_log": str(TERMINAL_AUDIT_FILE),
        "max_timeout_seconds": 120,
        "allowed_commands": [
            {
                "command": name,
                "allow_sudo": cfg["allow_sudo"],
                "must_sudo": cfg["must_sudo"],
            }
            for name, cfg in sorted(TERMINAL_ALLOWED_COMMANDS.items())
        ],
    }


@router.post("/terminal/execute")
async def terminal_execute(
    payload: TerminalCommandRequest,
    _current_user: dict = Depends(util.get_current_user),
):
    """Execute an allow-listed terminal command with encrypted auditing."""
    user_id = str(_current_user.get("id", "unknown"))
    return _execute_terminal_command(payload, user_id=user_id)


# ── Service control ───────────────────────────────────────────────────────────

ALLOWED_ACTIONS = frozenset({"start", "stop", "restart", "enable", "disable"})

# Maps public service name → control strategy
_SERVICE_MAP: dict[str, dict[str, Any]] = {
    "nginx": {
        "type": "systemd",
        "unit": "nginx.service",
        "actions": {"start", "stop", "restart", "enable", "disable"},
    },
    "tailscale": {
        "type": "hybrid",
        "unit": "tailscaled.service",
        # start/stop use the tailscale CLI; enable/disable use systemd
        "start_cmd": ["tailscale", "up"],
        "stop_cmd": ["tailscale", "down"],
        "actions": {"start", "stop", "enable", "disable"},
    },
    "cloudflared": {
        "type": "systemd",
        "unit": "cloudflared.service",
        "actions": {"start", "stop", "restart", "enable", "disable"},
    },
    "podman": {
        # On Mac/Windows Podman runs in a Linux VM via `podman machine`,
        # not as a host systemd unit. _do_service_control() rewrites the
        # commands per-platform; on Linux it falls back to systemd
        # (podman.socket).
        "type": "podman",
        "unit": "podman.socket",
        "actions": {"start", "stop", "restart"},
    },
    "docker": {
        # Like Podman, Docker on Mac/Win runs as Docker Desktop (a GUI
        # app), not a systemd unit. _control_docker() does the right
        # thing per platform — `open -a Docker` on Mac, `start
        # com.docker.service` on Windows, `sudo systemctl ...` on Linux.
        "type": "docker_engine",
        "unit": "docker.service",
        "actions": {"start", "stop", "restart"},
    },
    "coolify": {
        "type": "docker_container",
        "container": "coolify",
        "actions": {"start", "stop", "restart"},
    },
}


class ServiceControlRequest(BaseModel):
    action: str = Field(description="start | stop | restart | enable | disable")


def _control_systemd(unit: str, action: str) -> tuple[bool, str, list[str]]:
    """Run a sudo systemctl action against a unit.

    Returns ``(ok, message, command)`` where ``command`` is the argv that
    was attempted — surfaced to the UI on failure so users can copy or
    open it in a terminal (since the most common failure here is
    "sudo: a password is required" which the user can resolve interactively).
    """
    cmd = ["sudo", "-n", "systemctl", action, unit]
    ok, _, err, _ = _run_cmd(cmd, timeout=20)
    if ok:
        return True, f"{unit}: {action} succeeded.", cmd
    return False, err or f"systemctl {action} {unit} failed.", cmd


def _control_podman(action: str) -> tuple[bool, str, list[str]]:
    """Start/stop/restart Podman in a platform-aware way.

    On Linux: `sudo systemctl <action> podman.socket` (rootful daemon).
    On Mac/Windows: `podman machine <action>` (the Linux VM that hosts the
    container engine — there is no systemd on the host).

    Idempotency: ``podman machine start`` exits non-zero with
    "already running" if the VM is already up, and ``stop`` does the
    same with "already stopped". For an operations toggle that's the
    desired end state — treat it as success so the UI doesn't
    surface a scary 500 for a no-op.
    """
    platform = _host_platform()
    if platform == "linux":
        return _control_systemd("podman.socket", action)

    machine_action = {"start": "start", "stop": "stop", "restart": "restart"}.get(action)
    if not machine_action:
        return False, f"podman {action} not supported on {platform}.", []
    cmd = ["podman", "machine", machine_action]
    ok, out, err, _ = _run_cmd(cmd, timeout=120)
    if ok:
        return True, (out.strip() or f"podman machine {machine_action} succeeded."), cmd

    err_text = (err or "").strip()
    err_lower = err_text.lower()
    # Idempotency: requested state already in effect → treat as success.
    if action == "start" and "already running" in err_lower:
        return True, "Podman is already running.", cmd
    if action == "stop" and "already stopped" in err_lower:
        return True, "Podman is already stopped.", cmd

    return False, (err_text or f"podman machine {machine_action} failed."), cmd


def _control_docker_engine(action: str) -> tuple[bool, str, list[str]]:
    """Start/stop/restart the Docker engine in a platform-aware way.

    On Mac: `open -a Docker` launches Docker Desktop (no sudo). Stop has
    no clean CLI equivalent in Docker Desktop — we report "use the menu
    bar app to quit" rather than running a fragile `osascript`.
    On Linux: `sudo systemctl <action> docker.service`.
    On Windows: would need `sc.exe` against `com.docker.service`; not
    implemented yet, returns a friendly message.
    """
    platform = _host_platform()
    if platform == "linux":
        return _control_systemd("docker.service", action)

    if platform == "mac":
        if action == "start":
            cmd = ["open", "-a", "Docker"]
            ok, _, err, _ = _run_cmd(cmd, timeout=10)
            if ok:
                return True, "Launching Docker Desktop. The daemon may take 10–30s to come up.", cmd
            return False, (err.strip() or "Failed to launch Docker Desktop."), cmd
        if action in ("stop", "restart"):
            return False, (
                "Docker Desktop on macOS doesn't expose a clean stop/restart CLI. "
                "Use the Docker icon in the menu bar (Quit Docker Desktop / Restart)."
            ), []
    return False, f"Docker {action} on {platform} is not supported by WatchTower yet.", []


def _do_service_control(service: str, action: str) -> dict[str, Any]:
    cfg = _SERVICE_MAP[service]
    allowed = cfg["actions"]

    if action not in allowed:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"Action '{action}' is not supported for '{service}'. "
                f"Allowed: {sorted(allowed)}"
            ),
        )

    svc_type = cfg["type"]
    attempted_cmd: list[str] = []

    if svc_type == "systemd":
        # Pure systemd-only services (nginx, cloudflared). On non-Linux
        # hosts WatchTower has no equivalent control path — short-
        # circuit with a friendly 501 instead of running systemctl and
        # producing a sudo-password error.
        platform = _host_platform()
        if platform != "linux":
            raise HTTPException(
                status_code=status.HTTP_501_NOT_IMPLEMENTED,
                detail={
                    "message": (
                        f"Service control for '{service}' is only available on Linux. "
                        f"On {platform}, manage it through Homebrew (`brew services …`) or "
                        f"the service's native installer."
                    ),
                    "command": "",
                    "needs_terminal": False,
                    "platform": platform,
                },
            )
        ok, msg, attempted_cmd = _control_systemd(cfg["unit"], action)

    elif svc_type == "podman":
        ok, msg, attempted_cmd = _control_podman(action)

    elif svc_type == "docker_engine":
        ok, msg, attempted_cmd = _control_docker_engine(action)

    elif svc_type == "hybrid":
        # start/stop: use native CLI; enable/disable: use systemd
        if action == "start":
            attempted_cmd = list(cfg["start_cmd"])
            ok, _, err, _ = _run_cmd(attempted_cmd, timeout=20)
            msg = f"tailscale up succeeded." if ok else (err or "tailscale up failed.")
        elif action == "stop":
            attempted_cmd = list(cfg["stop_cmd"])
            ok, _, err, _ = _run_cmd(attempted_cmd, timeout=20)
            msg = "tailscale down succeeded." if ok else (err or "tailscale down failed.")
        else:
            ok, msg, attempted_cmd = _control_systemd(cfg["unit"], action)

    elif svc_type == "docker_container":
        container = cfg["container"]
        attempted_cmd = ["docker", action, container]
        ok, _, err, _ = _run_cmd(attempted_cmd, timeout=20)
        msg = f"docker {action} {container} succeeded." if ok else (err or f"docker {action} failed.")

    else:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Unknown service type for '{service}'.",
        )

    if not ok:
        # Surface the attempted command so the UI can offer "Copy" /
        # "Open in Terminal" buttons. The most common failure ("sudo:
        # a password is required") is trivially resolved by running the
        # same command interactively, so we make that the obvious next step.
        needs_sudo = bool(attempted_cmd) and attempted_cmd[0] in {"sudo"}
        cmd_str = " ".join(shlex.quote(p) for p in attempted_cmd) if attempted_cmd else ""
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail={
                "message": msg,
                "command": cmd_str,
                "needs_terminal": needs_sudo or "password is required" in msg.lower(),
                "platform": _host_platform(),
            },
        )

    return {"service": service, "action": action, "ok": True, "message": msg}


@router.post("/services/{service}/control")
async def service_control(
    service: str,
    payload: ServiceControlRequest,
    _current_user: dict = Depends(util.get_current_user),
):
    """Start, stop, restart, enable or disable an integration service.

    Supported services: nginx, tailscale, cloudflared, podman, docker, coolify.
    Supported actions: start, stop, restart, enable, disable (per service).
    """
    if service not in _SERVICE_MAP:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=(
                f"Unknown service '{service}'. "
                f"Supported: {sorted(_SERVICE_MAP)}"
            ),
        )

    action = payload.action.strip().lower()
    if action not in ALLOWED_ACTIONS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"Invalid action '{action}'. "
                f"Allowed: {sorted(ALLOWED_ACTIONS)}"
            ),
        )

    return _do_service_control(service, action)


# ── Update check (GitHub Releases) ──────────────────────────────────────────
# The desktop wrapper has electron-updater, but browser-mode users (and
# self-hosted operators) need a way to see "your version is out of date" too.
# This endpoint queries the public GitHub Releases API and caches the result
# for an hour to stay well under the 60-req/hr unauthenticated rate limit.

_GITHUB_RELEASES_URL = (
    "https://api.github.com/repos/sinhaankur/WatchTower/releases/latest"
)
_UPDATE_CACHE_TTL_SEC = 3600  # 1 hour
_update_cache: dict[str, Any] = {"value": None, "fetched_at": 0.0}
_update_cache_lock = threading.Lock()


def _normalize_version(tag: str) -> str:
    """Strip a leading ``v`` from a GitHub tag like ``v1.4.0`` → ``1.4.0``."""
    return tag[1:] if tag.startswith("v") else tag


def _parse_semver(v: str) -> tuple[int, ...] | None:
    """Coarse semver parse — returns (major, minor, patch) or None if it
    doesn't look like a numeric semver. Pre-release suffixes (``-rc.1``)
    drop to the numeric prefix so a release of ``1.5.0-rc.1`` is still
    treated as 1.5.0 for ordering vs an installed ``1.4.0``."""
    base = v.split("-", 1)[0].split("+", 1)[0]
    parts = base.split(".")
    try:
        return tuple(int(p) for p in parts[:3])
    except ValueError:
        return None


def _fetch_latest_release() -> dict[str, Any] | None:
    try:
        resp = requests.get(
            _GITHUB_RELEASES_URL,
            headers={
                "Accept": "application/vnd.github+json",
                "User-Agent": f"WatchTower/{watchtower.__version__}",
            },
            timeout=5,
        )
    except requests.RequestException as exc:
        logger.info("Update check: GitHub request failed: %s", exc)
        return None
    if resp.status_code != 200:
        logger.info("Update check: GitHub returned %s", resp.status_code)
        return None
    try:
        body = resp.json()
    except ValueError:
        return None
    tag = body.get("tag_name")
    if not isinstance(tag, str) or not tag:
        return None
    return {
        "latest": _normalize_version(tag),
        "tag_name": tag,
        "release_url": body.get("html_url"),
        "published_at": body.get("published_at"),
        "name": body.get("name") or tag,
    }


def _check_for_update(force: bool = False) -> dict[str, Any]:
    current = watchtower.__version__
    now = time.time()
    with _update_cache_lock:
        cached = _update_cache["value"]
        fresh = (now - _update_cache["fetched_at"]) < _UPDATE_CACHE_TTL_SEC
        if cached and fresh and not force:
            latest_info: dict[str, Any] | None = cached
        else:
            latest_info = _fetch_latest_release()
            if latest_info:
                _update_cache["value"] = latest_info
                _update_cache["fetched_at"] = now
            elif not cached:
                # Fetch failed and we have nothing — return a degraded
                # response rather than 5xx so the UI can show "couldn't
                # check" without being noisy.
                return {
                    "current": current,
                    "latest": None,
                    "has_update": False,
                    "release_url": None,
                    "published_at": None,
                    "checked_at": datetime.now(timezone.utc).isoformat(),
                    "error": "Could not reach GitHub to check for updates.",
                }
            else:
                latest_info = cached  # use stale cache on transient failure

    has_update = False
    if latest_info:
        cur = _parse_semver(current)
        latest = _parse_semver(latest_info["latest"])
        if cur is not None and latest is not None:
            has_update = latest > cur
        else:
            has_update = latest_info["latest"] != current

    return {
        "current": current,
        "latest": latest_info["latest"] if latest_info else None,
        "has_update": has_update,
        "release_url": latest_info.get("release_url") if latest_info else None,
        "published_at": (
            latest_info.get("published_at") if latest_info else None
        ),
        "release_name": latest_info.get("name") if latest_info else None,
        "checked_at": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/version")
async def runtime_version(
    force: bool = False,
    _current_user: dict = Depends(util.get_current_user),
):
    """Report the running version and whether a newer GitHub release exists.

    Pass ``?force=true`` to bypass the in-process cache (used by the
    Settings "Check for Updates" button so the user gets a live answer).
    """
    return _check_for_update(force=force)


# ── Server-side self-update ─────────────────────────────────────────────────
# The desktop app auto-updates via electron-updater. Browser-mode and
# self-hosted server installs had no apply path — the "Update" button just
# opened the GitHub release page. This wires the same `./run.sh update`
# flow (git pull + reinstall + frontend rebuild) the desktop dev-clone path
# already uses, then lets run.sh restart the service.
#
# Only works on a SOURCE install (a git checkout that has run.sh). Packaged
# / pip-wheel installs can't self-update this way — they get a clear message
# pointing at their real update channel rather than a confusing failure.
#
# Gated on can_manage_team (org admin). Solo installs satisfy this naturally
# (first user is promoted to OWNER), so it's invisible for desktop users and
# meaningful for teams.

SELF_UPDATE_LOG = DEV_DIR / "self-update.log"
SELF_UPDATE_STATE = DEV_DIR / "self-update.state"


def _self_update_capable() -> tuple[bool, Optional[str]]:
    """Can this install self-update via run.sh? Returns (capable, reason).

    `reason` is a user-facing explanation when not capable. We require a
    git checkout (``.git``) AND an executable ``run.sh`` at ROOT_DIR — the
    same tree the dev clone / source install runs from. A packaged build's
    ROOT_DIR lives inside a read-only bundle or site-packages, so neither
    is present there.
    """
    run_sh = ROOT_DIR / "run.sh"
    git_dir = ROOT_DIR / ".git"
    if not run_sh.is_file():
        return False, (
            "This install isn't a source checkout (no run.sh), so it can't "
            "self-update. Update via your package manager, container image, "
            "or the desktop app's built-in auto-update."
        )
    if not git_dir.exists():
        return False, (
            "This install isn't a git checkout (no .git), so `git pull` "
            "can't run. Re-clone from source or use your package manager to update."
        )
    return True, None


def _read_self_update_state() -> dict[str, Any]:
    """Read the last update run's state. The state file is written by this
    process before spawning, and the spawned `run.sh update` wrapper appends
    its exit status — so the UI can poll across the API restart."""
    try:
        raw = SELF_UPDATE_STATE.read_text(encoding="utf-8").strip()
        if raw:
            return json.loads(raw)
    except (FileNotFoundError, ValueError, OSError):
        pass
    return {"state": "idle"}


class SelfUpdateStatus(BaseModel):
    can_self_update: bool
    reason: Optional[str] = None
    current_version: str
    last_run: dict[str, Any]


@router.get("/self-update/status", response_model=SelfUpdateStatus)
async def self_update_status(
    _current_user: dict = Depends(util.get_current_user),
) -> SelfUpdateStatus:
    """Whether this install can self-update, plus the last run's state.

    The SPA reads `can_self_update` to decide whether the browser-mode
    Update button triggers a server-side update or just opens the release
    page. `last_run` lets it show progress/result after a restart.
    """
    capable, reason = _self_update_capable()
    return SelfUpdateStatus(
        can_self_update=capable,
        reason=reason,
        current_version=watchtower.__version__,
        last_run=_read_self_update_state(),
    )


@router.post("/self-update")
async def self_update(
    request: Request,
    db: Session = Depends(get_db),
    current_user: dict = Depends(util.get_current_user),
):
    """Pull the latest source, reinstall, rebuild the SPA, and restart.

    Runs `bash run.sh update` detached so it survives the API process
    restart that run.sh performs at the end. Returns immediately; the UI
    polls GET /self-update/status to watch progress and confirm the new
    version after the service comes back.

    Admin-gated (can_manage_team). Refuses on non-source installs with an
    actionable message.
    """
    if not _user_can_manage_org_secrets(db, current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Self-update requires can_manage_team permission.",
        )

    capable, reason = _self_update_capable()
    if not capable:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=reason or "This install can't self-update.",
        )

    # Don't allow a second run while one is in flight.
    last = _read_self_update_state()
    if last.get("state") == "running":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An update is already in progress.",
        )

    started_at = datetime.now(timezone.utc).isoformat()
    try:
        DEV_DIR.mkdir(parents=True, exist_ok=True)
        SELF_UPDATE_STATE.write_text(
            json.dumps({
                "state": "running",
                "started_at": started_at,
                "from_version": watchtower.__version__,
            }),
            encoding="utf-8",
        )
    except OSError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Could not write update state: {exc}",
        )

    # Audit before spawning — once run.sh restarts us, this row is the only
    # record of who pushed the button.
    try:
        from watchtower.api import audit as audit_log
        from watchtower.api.enterprise import _ensure_user_org_member
        org_id = None
        try:
            _u, org, _m = _ensure_user_org_member(db, current_user)
            org_id = org.id
        except Exception:  # noqa: BLE001 - org resolution is non-load-bearing
            pass
        audit_log.record_for_user(
            db, current_user,
            action="runtime.self_update",
            entity_type="runtime",
            org_id=org_id,
            request=request,
            extra={"from_version": watchtower.__version__},
        )
        db.commit()
    except Exception:  # noqa: BLE001 - never block the update on audit
        logger.exception("self-update: audit log write failed (continuing)")

    _spawn_self_update()

    return {
        "started": True,
        "message": (
            "Update started. The service will pull the latest version, "
            "rebuild, and restart. This page will reconnect automatically "
            "once it's back."
        ),
        "from_version": watchtower.__version__,
    }


def _spawn_self_update() -> None:
    """Spawn `run.sh update` fully detached so it outlives this process.

    run.sh update does git pull + pip install + npm build and then (in
    server modes) the operator's process manager restarts the API. We wrap
    it in a tiny shell that records the exit status to the state file so the
    UI can distinguish 'succeeded' from 'failed' after reconnecting.
    """
    run_sh = ROOT_DIR / "run.sh"
    wrapper = (
        f'set -o pipefail; '
        f'"{run_sh}" update >> "{SELF_UPDATE_LOG}" 2>&1; rc=$?; '
        f'if [ "$rc" -eq 0 ]; then st=succeeded; else st=failed; fi; '
        f'printf \'{{"state":"%s","finished_at":"%s","exit_code":%s}}\' '
        f'"$st" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$rc" > "{SELF_UPDATE_STATE}"'
    )
    # start_new_session detaches from the API's process group so the
    # SIGTERM run.sh sends to port 8000 (to restart us) doesn't also kill
    # the updater mid-flight.
    subprocess.Popen(  # noqa: S603 - fixed argv, no user input in the command
        ["/bin/bash", "-c", wrapper],
        cwd=str(ROOT_DIR),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


# ── Local node auto-config ──────────────────────────────────────────────────
# Powers the "Use This PC as a Server" LocalNode page. Without this, users
# have to know off the top of their head: which deploy path to use, the
# right reload command for their init system, the right profile for their
# hardware. The existing form has *some* defaults (per-OS deploy path) but
# everything else is blank. This endpoint probes the local host and
# returns a fully-pre-filled config so the user just clicks "Register".

import platform as _platform
import socket as _socket


def _detect_local_profile() -> dict:
    """Light/Standard/Full based on detected CPU + RAM."""
    try:
        cpus = os.cpu_count() or 1
    except Exception:
        cpus = 1
    ram_gb = 0
    try:
        # /proc/meminfo on Linux; falls back gracefully on macOS/Windows.
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    ram_gb = int(line.split()[1]) / (1024 * 1024)
                    break
    except (OSError, ValueError):
        pass

    if cpus >= 4 and ram_gb >= 4:
        chosen = "full"
        concurrency = 4
    elif cpus >= 2 and ram_gb >= 2:
        chosen = "standard"
        concurrency = 2
    else:
        chosen = "light"
        concurrency = 1
    return {
        "id": chosen,
        "concurrency": concurrency,
        "detected_cpus": cpus,
        "detected_ram_gb": round(ram_gb, 1),
    }


def _detect_reload_command(detected: dict[str, dict]) -> str:
    """Pick the most appropriate reload command from what's installed."""
    # Prefer Podman if installed (project's primary container runtime).
    if detected.get("podman", {}).get("installed"):
        return "systemctl --user restart watchtower-agent.service || podman generate kube"
    if detected.get("docker", {}).get("installed"):
        return "sudo systemctl restart docker || docker compose restart"
    # Fall back to a generic systemd unit name; harmless if the unit
    # doesn't exist — the deployer will just get a clean error.
    return "sudo systemctl restart watchtower-agent"


def _detect_deploy_path(os_type: str) -> str:
    if os_type == "windows":
        return "C:\\WatchTower\\agent"
    if os_type == "darwin":
        return "/usr/local/var/watchtower/agent"
    # Linux / other Unix
    return os.path.join(os.path.expanduser("~"), ".watchtower", "agent")


def _suggest_node_name() -> str:
    try:
        host = _socket.gethostname() or "this-pc"
    except Exception:
        host = "this-pc"
    return f"{host}-local"


@router.get("/local-node/suggest-config")
async def local_node_suggest_config(
    _current_user: dict = Depends(util.get_current_user),
):
    """Return a fully-pre-filled "Use This PC as a Server" config.

    The LocalNode page calls this on mount and uses every field as the
    default form value. Probes the local host in two ways:
      * `_detect_local_profile()` → resource-class (Light/Standard/Full)
      * `_podman_status()` / `_docker_status()` → container runtime →
        appropriate reload command
    Anything the probe can't determine falls back to a sensible default.
    """
    os_type = _platform.system().lower()  # 'linux' | 'darwin' | 'windows'
    detected = {
        "podman": _podman_status(),
        "docker": _docker_status(),
    }
    profile = _detect_local_profile()
    return {
        "os_type": os_type,
        "node_name": _suggest_node_name(),
        "deploy_path": _detect_deploy_path(os_type),
        "user": "SYSTEM" if os_type == "windows" else os.getenv("USER", "watchtower"),
        "host": "127.0.0.1",
        "port": 22,
        # SSH key isn't actually used for the local-loopback case but the
        # OrgNode model still requires the field. Send a sentinel that
        # clearly signals "not used" rather than a believable-looking
        # path that would confuse anyone debugging later.
        "ssh_key_path": "none" if os_type == "windows" else "~/.ssh/id_rsa",
        "reload_command": _detect_reload_command(detected),
        "profile_id": profile["id"],
        "max_concurrent_deployments": profile["concurrency"],
        "is_primary": True,
        "detected": {
            "podman_installed": detected["podman"].get("installed", False),
            "docker_installed": detected["docker"].get("installed", False),
            "cpus": profile["detected_cpus"],
            "ram_gb": profile["detected_ram_gb"],
        },
    }


# ── Active deployment count (sidebar badge) ─────────────────────────────────
# Powers the live "in flight" count next to Applications in the nav.
# Lives on /api/runtime/ instead of /api/projects/ to avoid colliding
# with the existing /{project_id} catch-all path on the projects router.

@router.get("/active-deployments")
async def active_deployments_count(
    db: Session = Depends(get_db),
    current_user: dict = Depends(util.get_current_user),
):
    """Count of deployments in non-terminal states across all projects
    the caller owns. Polled every 8s by the SPA's sidebar badge."""
    from watchtower.database import Deployment, DeploymentStatus, Project

    user_id = util.canonical_user_id(db, current_user)
    in_flight_states = (
        DeploymentStatus.PENDING,
        DeploymentStatus.BUILDING,
        DeploymentStatus.DEPLOYING,
    )
    count = (
        db.query(Deployment)
        .join(Project)
        .filter(Project.owner_id == user_id)
        .filter(Deployment.status.in_(in_flight_states))
        .count()
    )
    return {"active": count}


# ── Backup / restore ─────────────────────────────────────────────────────────
# Closes gap #10 from the gap-analysis snapshot. Without this, losing
# ~/.watchtower/secret.key — through a backup-tape restore that misses
# the dotfile, an accidental rm, a fresh OS install — silently destroys
# every encrypted credential on the system (GitHub PATs, SSH keys,
# environment variable values). The DB still works but those columns
# are unrecoverable ciphertext.
#
# v1: export only. Restore is documented as a manual recovery flow in
# the README — do it while WatchTower is stopped, replace the files in
# place, restart. Live restore would need a coordinated process exit
# and atomic file swap; the safety/UX tradeoff isn't worth shipping in
# v1 given how rare restore is vs how disaster-prone botched restore
# can be.

def _resolve_data_dir() -> Path:
    """Same data-dir resolution used by _ensure_secret_key. Centralised
    here so backup export looks at exactly the path the rest of the app
    persists secrets to."""
    return Path(
        os.getenv("WATCHTOWER_DATA_DIR")
        or os.path.join(os.path.expanduser("~"), ".watchtower")
    )


def _resolve_sqlite_db_path() -> Optional[Path]:
    """If the active DATABASE_URL points at a SQLite file, return its
    Path. None otherwise (Postgres install — backup needs a different
    flow we don't ship in v1)."""
    from watchtower.database import DATABASE_URL

    if not DATABASE_URL.startswith("sqlite:"):
        return None
    # sqlite:///absolute/path or sqlite:///relative/path
    raw = DATABASE_URL.split("sqlite:///", 1)[-1]
    return Path(raw) if raw else None


def _user_can_manage_org_secrets(db: Session, current_user: dict) -> bool:
    """Authorisation gate for backup export. The tarball contains every
    encrypted secret on the system — only an org admin
    (can_manage_team=True) should be allowed to download it.

    Single-user / first-user installs satisfy this naturally: the
    bootstrap path in enterprise._ensure_user_org_member promotes the
    first member to TeamRole.OWNER with can_manage_team=True. So this
    gate is invisible for solo desktop users and meaningful for
    multi-user teams.
    """
    from watchtower.database import TeamMember

    user_id = util.canonical_user_id(db, current_user)
    if user_id is None:
        return False
    privileged = (
        db.query(TeamMember)
        .filter(
            TeamMember.user_id == user_id,
            TeamMember.is_active == True,  # noqa: E712
            TeamMember.can_manage_team == True,  # noqa: E712
        )
        .first()
    )
    return privileged is not None


@router.get("/backup/export")
async def backup_export(
    db: Session = Depends(get_db),
    current_user: dict = Depends(util.get_current_user),
):
    """Stream a tar.gz of the WatchTower credential set.

    Contents:
      - secret.key (Fernet encryption key — the master key for every
        encrypted column in the DB)
      - watchtower.db (SQLite database with all projects, deployments,
        encrypted env vars, encrypted GitHub PATs, encrypted SSH keys)

    The tarball is built in memory (the credential set is small —
    typically under 5 MB even for established installs) and streamed
    to the client with Content-Disposition: attachment.

    503 if the install uses Postgres (backup needs pg_dump, not in
    v1 scope). 404 if neither file exists yet (fresh install with no
    state to back up).

    The file IS the credential set. Tell the user explicitly to store
    it securely — we surface a "contains credentials" warning in the
    UI before the download starts.
    """
    if not _user_can_manage_org_secrets(db, current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Backup export requires can_manage_team permission.",
        )

    data_dir = _resolve_data_dir()
    secret_key_path = data_dir / "secret.key"
    db_path = _resolve_sqlite_db_path()

    if db_path is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "This install uses a non-SQLite database. Use your "
                "database's native backup tool (e.g. pg_dump) and back "
                "up secret.key separately. In-app backup is SQLite-only "
                "in v1."
            ),
        )

    files_to_include: list[tuple[str, Path]] = []
    if secret_key_path.is_file():
        files_to_include.append(("secret.key", secret_key_path))
    if db_path.is_file():
        files_to_include.append(("watchtower.db", db_path))

    if not files_to_include:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=(
                "No backup-able state found. This is a fresh install — "
                "there's nothing to back up yet. Once you create a "
                "project or sign in via GitHub, the backup endpoint "
                "will return your credential set."
            ),
        )

    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        for arcname, path in files_to_include:
            tar.add(str(path), arcname=arcname)
    buffer.seek(0)

    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    filename = f"watchtower-backup-{timestamp}.tar.gz"

    return StreamingResponse(
        buffer,
        media_type="application/gzip",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            # Cache-Control: no-store keeps the tarball out of any
            # intermediary caches (corporate proxies, browser HTTP
            # cache). The credential set should NEVER be cached.
            "Cache-Control": "no-store",
        },
    )


@router.get("/backup/status")
async def backup_status(
    db: Session = Depends(get_db),
    current_user: dict = Depends(util.get_current_user),
):
    """Surface whether the backup endpoint is usable for this install.
    Lets the SPA decide whether to show the Download Backup button or
    a "Postgres install — use pg_dump" hint instead. Doesn't expose the
    actual data dir path (that's available via /api/runtime/diagnostic
    if needed)."""
    db_path = _resolve_sqlite_db_path()
    data_dir = _resolve_data_dir()
    secret_key_exists = (data_dir / "secret.key").is_file()
    db_file_exists = bool(db_path and db_path.is_file())

    return {
        "supported": db_path is not None,
        "reason_unsupported": (
            None if db_path is not None else "non_sqlite_database"
        ),
        "has_secret_key": secret_key_exists,
        "has_database_file": db_file_exists,
        "ready_for_backup": secret_key_exists or db_file_exists,
        "can_export": _user_can_manage_org_secrets(db, current_user),
    }


# ── System resource metrics ───────────────────────────────────────────────────

def _read_proc_meminfo() -> dict[str, int]:
    """Parse /proc/meminfo into a kB dict. Linux only."""
    result: dict[str, int] = {}
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2:
                    key = parts[0].rstrip(":")
                    result[key] = int(parts[1])
    except OSError:
        pass
    return result


def _read_macos_meminfo() -> dict[str, int]:
    """Approximate the /proc/meminfo keys we use, in kB, on macOS.

    Zero-dependency: hw.memsize via sysctl + page counts via vm_stat. We only
    populate the keys the endpoint actually reads (MemTotal / MemAvailable /
    MemFree / Cached), so the shared endpoint logic stays platform-agnostic.
    """
    result: dict[str, int] = {}
    try:
        total_bytes = int(
            subprocess.run(
                ["sysctl", "-n", "hw.memsize"],
                capture_output=True, text=True, timeout=2,
            ).stdout.strip()
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return result

    page_size = 4096
    pages: dict[str, int] = {}
    try:
        out = subprocess.run(
            ["vm_stat"], capture_output=True, text=True, timeout=2
        ).stdout
        for line in out.splitlines():
            m = re.match(r"Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)", line)
            if m:
                page_size = int(m.group(1))
                continue
            km = re.match(r"(.+?):\s+(\d+)\.", line)
            if km:
                pages[km.group(1).strip()] = int(km.group(2))
    except (OSError, subprocess.SubprocessError):
        pass

    def pg_kb(key: str) -> int:
        return pages.get(key, 0) * page_size // 1024

    total_kb = total_bytes // 1024
    free_kb = pg_kb("Pages free")
    # "available" on macOS ≈ free + inactive + speculative (reclaimable without swap).
    available_kb = free_kb + pg_kb("Pages inactive") + pg_kb("Pages speculative")
    # File-backed pages behave like Linux cache (freed on demand).
    cached_kb = pg_kb("File-backed pages")

    result["MemTotal"] = total_kb
    result["MemFree"] = free_kb
    result["MemAvailable"] = min(available_kb, total_kb)
    result["Cached"] = cached_kb
    return result


def _read_meminfo() -> dict[str, int]:
    """System memory as a kB dict, cross-platform (Linux /proc, macOS sysctl)."""
    mi = _read_proc_meminfo()
    if mi.get("MemTotal"):
        return mi
    if sys.platform == "darwin":
        return _read_macos_meminfo()
    return mi


def _process_rss_kb() -> int:
    """Return this process's RSS in kB via /proc/self/status (Linux) or 0."""
    try:
        with open("/proc/self/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1])
    except OSError:
        pass
    # macOS: ps reports RSS in kB for our own PID — accurate, zero-dep.
    if sys.platform == "darwin":
        try:
            out = subprocess.run(
                ["ps", "-o", "rss=", "-p", str(os.getpid())],
                capture_output=True, text=True, timeout=2,
            ).stdout.strip()
            if out:
                return int(out)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    # Last-resort fallback via resource module (ru_maxrss: bytes on macOS, kB on Linux).
    try:
        import resource as _resource
        rss = _resource.getrusage(_resource.RUSAGE_SELF).ru_maxrss
        return rss // 1024 if sys.platform == "darwin" else rss
    except Exception:
        return 0


# Cumulative CPU snapshot from the previous metrics call, so we can compute a
# non-blocking process-CPU% over the gap between polls (like psutil's stateful
# mode). The UI polls every few seconds; that gap IS the measurement window.
_cpu_sample_lock = threading.Lock()
_last_cpu_sample: tuple[float, float] | None = None  # (cpu_seconds, monotonic_wall)


def _cpu_percent() -> tuple[float, float]:
    """(process_cpu_percent, system_cpu_percent), non-blocking.

    Dependency-free. Process CPU is the os.times() CPU-second delta since the
    previous call divided by the wall-clock gap and the core count, so one fully
    busy core on an N-core box reads 100/N — the "share of the whole machine"
    model the UI shows. The first call after startup has no prior sample and
    returns 0.0 for the process (correct: no interval to measure yet). System
    CPU comes from the 1-minute load average, portable across macOS/Linux.
    """
    global _last_cpu_sample
    ncpu = os.cpu_count() or 1

    proc_pct = 0.0
    try:
        t = os.times()
        cpu_seconds = t.user + t.system
        now = time.monotonic()
        with _cpu_sample_lock:
            prev = _last_cpu_sample
            _last_cpu_sample = (cpu_seconds, now)
        if prev is not None:
            busy = cpu_seconds - prev[0]
            wall = max(now - prev[1], 1e-6)
            proc_pct = round(min(max(busy, 0.0) / wall / ncpu * 100.0, 100.0), 1)
    except Exception:
        proc_pct = 0.0

    try:
        load1 = os.getloadavg()[0]
        sys_pct = round(min(load1 / ncpu * 100.0, 100.0), 1)
    except (OSError, AttributeError):
        sys_pct = 0.0

    return proc_pct, sys_pct


@router.get("/metrics/system")
async def system_metrics(_current_user: dict = Depends(util.get_current_user)):
    """Live RAM + CPU usage for the host and the WatchTower process.

    Cross-platform and dependency-free: Linux reads /proc, macOS falls back to
    sysctl/vm_stat/ps. CPU is sampled over a short interval (see _cpu_percent).
    """
    mi = _read_meminfo()

    total_kb = mi.get("MemTotal", 0)
    available_kb = mi.get("MemAvailable", 0)
    free_kb = mi.get("MemFree", 0)
    buffers_kb = mi.get("Buffers", 0)
    cached_kb = mi.get("Cached", 0) + mi.get("SReclaimable", 0) - mi.get("Shmem", 0)
    used_kb = total_kb - available_kb
    swap_total_kb = mi.get("SwapTotal", 0)
    swap_free_kb = mi.get("SwapFree", 0)
    swap_used_kb = swap_total_kb - swap_free_kb

    process_rss_kb = _process_rss_kb()
    proc_cpu_pct, sys_cpu_pct = _cpu_percent()
    ncpu = os.cpu_count() or 1

    def kb_to_mb(kb: int) -> float:
        return round(kb / 1024, 1)

    return {
        "ram": {
            "total_mb": kb_to_mb(total_kb),
            "used_mb": kb_to_mb(used_kb),
            "available_mb": kb_to_mb(available_kb),
            "free_mb": kb_to_mb(free_kb),
            "buffers_mb": kb_to_mb(buffers_kb),
            "cached_mb": kb_to_mb(max(0, cached_kb)),
            "percent_used": round(used_kb / total_kb * 100, 1) if total_kb else 0,
        },
        "swap": {
            "total_mb": kb_to_mb(swap_total_kb),
            "used_mb": kb_to_mb(swap_used_kb),
            "free_mb": kb_to_mb(swap_free_kb),
            "percent_used": round(swap_used_kb / swap_total_kb * 100, 1) if swap_total_kb else 0,
        },
        "cpu": {
            "count": ncpu,
            "system_percent": sys_cpu_pct,
            "process_percent": proc_cpu_pct,
        },
        "process": {
            "rss_mb": kb_to_mb(process_rss_kb),
            "cpu_percent": proc_cpu_pct,
            "label": "WatchTower API",
        },
    }


# ── One-click tool install ───────────────────────────────────────────────────


class ToolInstallStatus(BaseModel):
    tool: str
    can_install: bool
    reason: Optional[str] = None
    last_run: dict[str, Any]


@router.get("/tools/{tool}/install/status", response_model=ToolInstallStatus)
async def tool_install_status(
    tool: str,
    _current_user: dict = Depends(util.get_current_user),
) -> ToolInstallStatus:
    """Whether *tool* can be installed in one click here, plus the last run's
    state so the UI can show progress/result and fall back to copy-paste
    recipes when unattended install isn't possible."""
    from watchtower import tool_installer
    ok, reason = tool_installer.can_install(tool)
    return ToolInstallStatus(
        tool=tool,
        can_install=ok,
        reason=reason,
        last_run=tool_installer.read_state(tool),
    )


@router.post("/tools/{tool}/install")
async def tool_install(
    tool: str,
    request: Request,
    db: Session = Depends(get_db),
    current_user: dict = Depends(util.get_current_user),
):
    """Install *tool* via the host package manager as a detached background
    job. Returns immediately; poll GET .../install/status for progress.

    Admin-gated (can_manage_team) — installing software on the host is an
    operator action. Argv is a fixed allowlist (no user input), never a shell.
    """
    if not _user_can_manage_org_secrets(db, current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Installing tools requires can_manage_team permission.",
        )

    from watchtower import tool_installer
    try:
        state = tool_installer.start_install(tool)
    except ValueError as exc:
        # not auto-installable, or already running
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    try:
        from watchtower.api import audit as audit_log
        from watchtower.api.enterprise import _ensure_user_org_member
        org_id = None
        try:
            _u, org, _m = _ensure_user_org_member(db, current_user)
            org_id = org.id
        except Exception:  # noqa: BLE001
            pass
        audit_log.record_for_user(
            db, current_user,
            action="runtime.tool_install",
            entity_type="runtime",
            org_id=org_id,
            request=request,
            extra={"tool": tool},
        )
        db.commit()
    except Exception:  # noqa: BLE001 - never block the install on audit
        logger.exception("tool-install: audit log write failed (continuing)")

    return {"started": True, "tool": tool, "last_run": state}


# ── Storage / build-cache management ──────────────────────────────────────────
# Build clones + package-manager caches accumulate under WATCHTOWER_BUILD_DIR
# and can grow to gigabytes over time. These endpoints let the user see that
# usage and reclaim it from Settings without touching the shell — the app data
# (DB, keys, backups) is never affected.

def _dir_size_bytes(path) -> int:
    """Total size of a directory tree in bytes. Missing dir → 0."""
    from pathlib import Path as _Path

    root = _Path(path)
    if not root.exists():
        return 0
    total = 0
    for p in root.rglob("*"):
        try:
            if p.is_file() and not p.is_symlink():
                total += p.stat().st_size
        except OSError:
            continue  # races / permission — skip, don't fail the whole scan
    return total


def _human_size(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024:
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} TB"


@router.get("/storage")
async def storage_usage(_current_user: dict = Depends(util.get_current_user)):
    """Report reclaimable build-cache usage so the SPA can show + offer to clear it.

    Reports the build workspace/cache tree under WATCHTOWER_BUILD_DIR. App data
    (~/.watchtower: DB, keys, backups) is deliberately NOT included — it is not
    reclaimable and must never be offered for deletion here.
    """
    from watchtower import builder

    base = builder.BUILD_BASE
    workspaces = builder.BUILD_BASE / "workspaces"
    caches = builder.BUILD_BASE / "caches"

    ws_bytes = _dir_size_bytes(workspaces)
    cache_bytes = _dir_size_bytes(caches)
    total = _dir_size_bytes(base)  # includes locks + anything else under base

    return {
        "build_dir": str(base),
        "reclaimable_bytes": total,
        "reclaimable_human": _human_size(total),
        "breakdown": [
            {"label": "Repo clones", "path": str(workspaces), "bytes": ws_bytes, "human": _human_size(ws_bytes)},
            {"label": "Package caches", "path": str(caches), "bytes": cache_bytes, "human": _human_size(cache_bytes)},
        ],
    }


@router.post("/storage/clear")
async def storage_clear(
    request: Request,
    include_caches: bool = False,
    db: Session = Depends(get_db),
    current_user: dict = Depends(util.get_current_user),
):
    """Delete build clones (and optionally package caches) to reclaim disk.

    Only ever touches paths under WATCHTOWER_BUILD_DIR. Repo clones are always
    safe to remove — they are re-fetched on the next deploy. Package caches make
    the next build slower to re-download, so they are opt-in (``include_caches``).
    App data is never touched.
    """
    import shutil
    from watchtower import builder

    base = builder.BUILD_BASE.resolve()
    targets = [builder.BUILD_BASE / "workspaces"]
    if include_caches:
        targets.append(builder.BUILD_BASE / "caches")

    freed = 0
    removed = []
    for target in targets:
        # Defence-in-depth: never delete anything that isn't strictly inside
        # the resolved build base (guards against symlink / env-var surprises).
        try:
            resolved = target.resolve()
        except OSError:
            continue
        if not str(resolved).startswith(str(base) + "/") and resolved != base:
            logger.warning("storage_clear: refusing to delete out-of-base path %s", resolved)
            continue
        if not resolved.exists():
            continue
        size = _dir_size_bytes(resolved)
        try:
            shutil.rmtree(resolved)
            resolved.mkdir(parents=True, exist_ok=True)  # recreate the empty dir
            freed += size
            removed.append(target.name)
        except OSError as exc:
            logger.warning("storage_clear: could not remove %s: %s", resolved, exc)

    try:
        from watchtower.api import audit as audit_log
        from watchtower.api.enterprise import _ensure_user_org_member

        _u, org, _m = _ensure_user_org_member(db, current_user)
        audit_log.record_for_user(
            db, current_user,
            action="runtime.storage_clear",
            entity_type="runtime",
            org_id=org.id if org else None,
            request=request,
            extra={"removed": removed, "freed_bytes": freed, "include_caches": include_caches},
        )
        db.commit()
    except Exception:  # noqa: BLE001 - never block the clear on audit
        logger.exception("storage_clear: audit log write failed (continuing)")

    return {"cleared": removed, "freed_bytes": freed, "freed_human": _human_size(freed)}
