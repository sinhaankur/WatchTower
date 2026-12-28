"""Keyless, best-effort IP → approximate location, for the fleet globe.

Goal: show the operator's machines at their *real* approximate positions on a
globe — truthfully. So:

  * **Keyless** (ip-api.com free tier) — no account, no API key, no telemetry
    dependency. Matches WatchTower's "no cloud account required" ethos.
  * **Private/loopback/Tailscale IPs resolve to None** — they have no public
    geolocation, and claiming one would be a lie. The UI shows these as
    "location unknown", never invents a position.
  * **Cached** in-process (24h) — geolocation is stable and the free tier is
    rate-limited (~45 req/min); we never hammer it.
  * **Fail-open to None** — a lookup error never breaks the nodes list; the
    globe just omits that marker.

This is a *coarse* city-level estimate from a public IP — explicitly an estimate,
surfaced as such. It is not tracking; nothing is stored off-box.
"""
from __future__ import annotations

import ipaddress
import logging
import socket
import time
from typing import Optional, TypedDict

logger = logging.getLogger(__name__)


class GeoLocation(TypedDict):
    lat: float
    lon: float
    city: Optional[str]
    country: Optional[str]


# host -> (resolved GeoLocation|None, fetched_at). None is a cached "no public
# geolocation" (private IP / failed lookup) so we don't retry every request.
_cache: dict[str, tuple[Optional[GeoLocation], float]] = {}
_TTL = 24 * 3600


def _is_public_ip(ip: str) -> bool:
    """True only for a globally-routable address. Private, loopback, link-local,
    and the Tailscale CGNAT range (100.64.0.0/10) all return False — they can't
    be geolocated, and shouldn't be."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return not (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_reserved
        or addr.is_multicast
    )


def _resolve_to_ip(host: str) -> Optional[str]:
    """A node's `host` may be an IP or a hostname. Resolve to an IP string;
    return None if it can't be resolved or isn't a public address."""
    host = (host or "").strip()
    if not host:
        return None
    # Already an IP?
    try:
        ipaddress.ip_address(host)
        return host if _is_public_ip(host) else None
    except ValueError:
        pass
    # Hostname → resolve (best-effort, short timeout).
    try:
        prev = socket.getdefaulttimeout()
        socket.setdefaulttimeout(2.0)
        try:
            ip = socket.gethostbyname(host)
        finally:
            socket.setdefaulttimeout(prev)
        return ip if _is_public_ip(ip) else None
    except Exception:
        return None


def locate(host: str) -> Optional[GeoLocation]:
    """Best-effort approximate location for a node's host. None when the host is
    private/unresolvable or the lookup fails. Cached for 24h."""
    now = time.time()
    cached = _cache.get(host)
    if cached and now - cached[1] < _TTL:
        return cached[0]

    ip = _resolve_to_ip(host)
    if ip is None:
        _cache[host] = (None, now)
        return None

    loc: Optional[GeoLocation] = None
    try:
        import requests  # lazy — keeps module import cheap

        r = requests.get(
            f"http://ip-api.com/json/{ip}",
            params={"fields": "status,lat,lon,city,country"},
            timeout=3,
        )
        data = r.json()
        if data.get("status") == "success" and "lat" in data and "lon" in data:
            loc = GeoLocation(
                lat=float(data["lat"]),
                lon=float(data["lon"]),
                city=data.get("city"),
                country=data.get("country"),
            )
    except Exception as exc:  # pragma: no cover - network best-effort
        logger.debug("geoip lookup failed for %s: %s", ip, exc)

    _cache[host] = (loc, now)
    return loc
