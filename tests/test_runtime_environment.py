"""Tests for GET /api/runtime/environment — specifically the ``mode`` signal
that drives the sidebar's env badge.

The badge must never show a meaningless "UNKNOWN": when the Electron desktop
app spawns the backend it sets WATCHTOWER_LAUNCH=desktop, which is authoritative
over the exe-path heuristic.
"""
from __future__ import annotations

from fastapi.testclient import TestClient


def test_environment_is_public(anon_client: TestClient):
    # Public by design so the badge renders even on the login page.
    r = anon_client.get("/api/runtime/environment")
    assert r.status_code == 200
    body = r.json()
    assert "mode" in body and "env" in body and "version" in body


def test_launch_env_is_authoritative_over_path_heuristic(
    client: TestClient, monkeypatch
):
    # Desktop app sets this explicitly; it must win so a relocated .app or a
    # dev-spawned Python never falls through to "unknown".
    monkeypatch.setenv("WATCHTOWER_LAUNCH", "desktop")
    r = client.get("/api/runtime/environment")
    assert r.status_code == 200
    assert r.json()["mode"] == "desktop"


def test_env_defaults_to_production(client: TestClient, monkeypatch):
    # Omitting WATCHTOWER_ENV must not mark a real install as dev.
    monkeypatch.delenv("WATCHTOWER_ENV", raising=False)
    r = client.get("/api/runtime/environment")
    assert r.status_code == 200
    assert r.json()["env"] == "production"
