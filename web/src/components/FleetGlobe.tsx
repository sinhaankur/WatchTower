import { useEffect, useRef, useState } from 'react';
import apiClient from '@/lib/api';

/**
 * FleetGlobe — your machines, plotted at their real approximate locations.
 *
 * A dependency-free orthographic globe (graticule grid, no coastline data
 * needed) with markers from GET /orgs/{org}/nodes/geo. Locations are a coarse,
 * keyless geoip estimate of each node's public IP (watchtower/geoip.py) —
 * honest: private/Tailscale nodes have no public location and are listed as
 * "location unknown" below the globe, never plotted at a made-up spot.
 *
 * Projection is hand-rolled (sphere→screen) so the app gains no d3/topojson
 * weight. Drag to spin; gentle idle auto-spin (off under reduced-motion).
 */

type GeoNode = {
  id: string;
  name: string;
  status: string;
  located: boolean;
  lat: number | null;
  lon: number | null;
  city: string | null;
  country: string | null;
};

const W = 320;
const H = 320;
const R = 128; // globe radius in px
const DEG = Math.PI / 180;

// Rotate a lon/lat by [lambda (yaw), phi (pitch)] and project orthographically.
// Returns screen [x, y] + whether the point faces the viewer (front hemisphere).
function project(lon: number, lat: number, rotLon: number, rotPhi: number): [number, number, boolean] {
  const l = (lon + rotLon) * DEG;
  const p = lat * DEG;
  // point on unit sphere
  const x = Math.cos(p) * Math.sin(l);
  let y = Math.sin(p);
  let z = Math.cos(p) * Math.cos(l);
  // pitch rotation around X axis
  const ph = rotPhi * DEG;
  const y2 = y * Math.cos(ph) - z * Math.sin(ph);
  const z2 = y * Math.sin(ph) + z * Math.cos(ph);
  y = y2; z = z2;
  return [W / 2 + x * R, H / 2 - y * R, z >= 0];
}

export default function FleetGlobe({ orgId }: { orgId: string }) {
  const [nodes, setNodes] = useState<GeoNode[]>([]);
  const [rot, setRot] = useState<[number, number]>([0, -12]);
  const dragging = useRef(false);
  const last = useRef<[number, number]>([0, 0]);
  const autoSpin = useRef(true);
  const reduceMotion = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    apiClient.get<{ nodes: GeoNode[] }>(`/orgs/${orgId}/nodes/geo`)
      .then((r) => { if (!cancelled) setNodes(r.data.nodes || []); })
      .catch(() => { /* non-fatal: globe shows empty */ });
    return () => { cancelled = true; };
  }, [orgId]);

  // Idle auto-spin.
  useEffect(() => {
    if (reduceMotion) return;
    let raf = 0;
    const tick = () => {
      if (autoSpin.current && !dragging.current) {
        setRot((r) => [r[0] + 0.25, r[1]]);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [reduceMotion]);

  const located = nodes.filter((n) => n.located && n.lat != null && n.lon != null);
  const unlocated = nodes.filter((n) => !n.located);

  // Graticule meridians + parallels as polylines (front hemisphere only).
  const lines: string[] = [];
  for (let lon = -180; lon < 180; lon += 30) {
    const pts: string[] = [];
    for (let lat = -90; lat <= 90; lat += 6) {
      const [x, y, front] = project(lon, lat, rot[0], rot[1]);
      if (front) pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    if (pts.length > 1) lines.push(pts.join(' '));
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const pts: string[] = [];
    for (let lon = -180; lon <= 180; lon += 6) {
      const [x, y, front] = project(lon, lat, rot[0], rot[1]);
      if (front) pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    if (pts.length > 1) lines.push(pts.join(' '));
  }

  const onDown = (e: React.PointerEvent) => {
    dragging.current = true; autoSpin.current = false;
    last.current = [e.clientX, e.clientY];
    (e.target as Element).setPointerCapture?.(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    if (!dragging.current) return;
    const dx = e.clientX - last.current[0];
    const dy = e.clientY - last.current[1];
    last.current = [e.clientX, e.clientY];
    setRot((r) => [r[0] + dx * 0.4, Math.max(-90, Math.min(90, r[1] - dy * 0.4))]);
  };
  const onUp = () => { dragging.current = false; };

  const dotColor = (status: string) =>
    status === 'healthy' || status === 'online' ? '#34d399'
      : status === 'degraded' ? '#fbbf24' : '#64748b';

  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-semibold text-foreground">Your fleet</h3>
        <span className="text-xs text-muted-foreground">{located.length} located · drag to spin</span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full max-w-[320px] mx-auto block touch-none cursor-grab active:cursor-grabbing"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerLeave={onUp}
        role="img"
        aria-label={`A globe showing ${located.length} of your machines at their approximate locations.`}
      >
        {/* ocean disc */}
        <circle cx={W / 2} cy={H / 2} r={R} fill="hsl(var(--muted))" opacity={0.5} />
        {/* graticule */}
        {lines.map((pts, i) => (
          <polyline key={i} points={pts} fill="none" stroke="hsl(var(--border))" strokeWidth={1} opacity={0.7} />
        ))}
        {/* globe outline */}
        <circle cx={W / 2} cy={H / 2} r={R} fill="none" stroke="hsl(var(--border))" strokeWidth={1.5} />
        {/* machine markers (front hemisphere only) */}
        {located.map((n) => {
          const [x, y, front] = project(n.lon!, n.lat!, rot[0], rot[1]);
          if (!front) return null;
          return (
            <g key={n.id}>
              <circle cx={x} cy={y} r={6} fill={dotColor(n.status)} opacity={0.25} />
              <circle cx={x} cy={y} r={3} fill={dotColor(n.status)}>
                <title>{n.name} — {n.city || ''}{n.city && n.country ? ', ' : ''}{n.country || ''}</title>
              </circle>
            </g>
          );
        })}
      </svg>
      {unlocated.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground text-center">
          {unlocated.length} machine{unlocated.length === 1 ? '' : 's'} on a private/Tailscale
          address — location unknown (not plotted).
        </p>
      )}
      <p className="mt-1 text-[11px] text-muted-foreground/70 text-center">
        Approximate — a coarse estimate from each machine’s public IP.
      </p>
    </div>
  );
}
