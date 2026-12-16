"""Lazy accessor for the `requests` library.

`requests` (with urllib3 + charset_normalizer + certifi) costs ~19 MB of RSS
and loads ~165 submodules. Several routers that mount at app-import time only
need it when a specific endpoint fires (GitHub OAuth, Cloudflare DNS, runtime
probes), not at startup. Importing it eagerly in those modules held that 19 MB
resident for the whole process even on an appliance that never hits those paths.

Usage — replace `import requests` with:

    from watchtower._lazy_requests import requests

`requests` here is a lightweight proxy. The real library is imported on first
attribute access (e.g. the first `requests.get(...)`), so call sites are
unchanged and `requests.RequestException` etc. still resolve.
"""
from __future__ import annotations

import importlib
from typing import Any


class _LazyRequests:
    """Proxy that imports the real `requests` module on first attribute use."""

    _real = None

    def _load(self):
        if _LazyRequests._real is None:
            _LazyRequests._real = importlib.import_module("requests")
        return _LazyRequests._real

    def __getattr__(self, name: str) -> Any:
        return getattr(self._load(), name)


requests = _LazyRequests()
