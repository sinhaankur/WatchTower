import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * InfoBox — the one callout/alert primitive for the app.
 *
 * Replaces ~40 hand-rolled error/info boxes with a single tone-driven component
 * so feedback looks and behaves consistently everywhere. Built to the 2026
 * accessibility consensus:
 *
 *   - Tone drives color + ICON + live-region role together (never color alone).
 *   - A crafted SVG icon per tone (no emoji) — the visual that makes the message
 *     scannable at a glance.
 *   - error/warning announce immediately (role="alert"); info/success are polite
 *     (role="status").
 *   - Dismissible with an accessible close label.
 *
 * Usage:
 *   <InfoBox tone="error" title="Couldn't reach GitHub">Reconnect and retry.</InfoBox>
 *   <InfoBox tone="info">Autonomy is off — fixes wait for your approval.</InfoBox>
 */

export type InfoTone = 'error' | 'warning' | 'success' | 'info';

const TONE: Record<
  InfoTone,
  { wrap: string; icon: string; role: 'alert' | 'status'; glyph: ReactNode }
> = {
  error: {
    wrap: 'border-destructive/30 bg-destructive/10 text-destructive',
    icon: 'text-destructive',
    role: 'alert',
    // Circle with an X — "something broke".
    glyph: (
      <>
        <circle cx="12" cy="12" r="9" />
        <line x1="15" y1="9" x2="9" y2="15" />
        <line x1="9" y1="9" x2="15" y2="15" />
      </>
    ),
  },
  warning: {
    wrap: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    icon: 'text-amber-600 dark:text-amber-400',
    role: 'alert',
    // Triangle with a bang — "heads up before you act".
    glyph: (
      <>
        <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h16.9a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </>
    ),
  },
  success: {
    wrap: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    icon: 'text-emerald-600 dark:text-emerald-400',
    role: 'status',
    // Circle with a check — "done".
    glyph: (
      <>
        <circle cx="12" cy="12" r="9" />
        <polyline points="8.5 12.5 11 15 15.5 9.5" />
      </>
    ),
  },
  info: {
    wrap: 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300',
    icon: 'text-blue-600 dark:text-blue-400',
    role: 'status',
    // Circle with an i — "for your information".
    glyph: (
      <>
        <circle cx="12" cy="12" r="9" />
        <line x1="12" y1="11" x2="12" y2="16" />
        <line x1="12" y1="8" x2="12.01" y2="8" />
      </>
    ),
  },
};

export function InfoBox({
  tone,
  title,
  children,
  onDismiss,
  action,
  className = '',
}: {
  tone: InfoTone;
  /** Short bold headline. Optional — body alone is fine for one-liners. */
  title?: ReactNode;
  children?: ReactNode;
  /** When provided, shows a close button with an accessible label. */
  onDismiss?: () => void;
  /** Optional action affordance (a button/link) rendered under the body. */
  action?: ReactNode;
  className?: string;
}) {
  const t = TONE[tone];
  return (
    <div
      role={t.role}
      className={cn('flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-sm', t.wrap, className)}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn('mt-0.5 shrink-0', t.icon)}
        aria-hidden="true"
      >
        {t.glyph}
      </svg>
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold leading-snug text-foreground">{title}</p>}
        {children && <div className={cn('text-sm', title ? 'mt-0.5 text-muted-foreground' : '')}>{children}</div>}
        {action && <div className="mt-2 flex items-center gap-2 flex-wrap">{action}</div>}
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="shrink-0 -mr-1 -mt-0.5 rounded p-1 text-muted-foreground hover:text-foreground hover:bg-foreground/5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <line x1="5" y1="5" x2="19" y2="19" />
            <line x1="19" y1="5" x2="5" y2="19" />
          </svg>
        </button>
      )}
    </div>
  );
}

export default InfoBox;
