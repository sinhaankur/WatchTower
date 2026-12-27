import type { StatusTone } from './status-pill';

/**
 * StatusDot — the quiet, Tailscale-style status indicator used across the app:
 * a small colored dot + an optional muted label. Deliberately calm (no boxed
 * badge) so lists read cleanly; the louder {@link StatusPill} is reserved for
 * places that need emphasis.
 *
 * This is the shared home for a pattern that was re-implemented per page with
 * drifting sizes (w-2 vs w-1.5) and colors. One component → one look.
 *
 * Accessibility: the dot is decorative (aria-hidden); the label carries the
 * meaning. When there's no visible label, pass `srLabel` so screen readers
 * still announce the state.
 */

const TONE_DOT: Record<StatusTone, string> = {
  healthy: 'bg-emerald-500',
  running: 'bg-blue-500 anim-pulse-soft',
  warning: 'bg-amber-500',
  error:   'bg-red-500',
  idle:    'bg-muted-foreground/40',
  info:    'bg-blue-400',
};

export function StatusDot({
  tone,
  label,
  srLabel,
  pulse = false,
  className = '',
}: {
  tone: StatusTone;
  /** Visible muted label next to the dot. */
  label?: string;
  /** Screen-reader-only label when there's no visible label. */
  srLabel?: string;
  /** Force a soft pulse (e.g. a healthy-but-live indicator). */
  pulse?: boolean;
  className?: string;
}) {
  const dot = TONE_DOT[tone];
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground ${className}`}>
      <span
        className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${dot} ${pulse ? 'status-pulse' : ''}`}
        aria-hidden="true"
      />
      {label ? <span>{label}</span> : srLabel ? <span className="sr-only">{srLabel}</span> : null}
    </span>
  );
}

export default StatusDot;
