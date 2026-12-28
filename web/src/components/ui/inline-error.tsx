import { cn } from '@/lib/utils';

/**
 * InlineError — a form-field error message, bound to its input for a11y.
 *
 * Per the 2026 accessibility consensus: never color alone (icon + text), give
 * the message a stable `id` so the field can reference it via aria-describedby,
 * and set the field's aria-invalid. A visually-hidden "Error:" prefix makes
 * screen readers announce it as an error, not just text.
 *
 * Usage:
 *   <input aria-invalid={!!err} aria-describedby={err ? 'name-err' : undefined} … />
 *   {err && <InlineError id="name-err">Please enter a site name.</InlineError>}
 *
 * The house copy rule: human + specific ("Please enter a site name." not
 * "Validation failed.").
 */
export function InlineError({
  id,
  children,
  className = '',
}: {
  /** Must match the field's aria-describedby. */
  id?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <p
      id={id}
      // Not a live region on its own — the field's aria-invalid + describedby
      // surface it on focus. (Submit-time summaries use InfoBox role="alert".)
      className={cn('mt-1.5 flex items-start gap-1.5 text-xs font-medium text-destructive', className)}
    >
      <span className="sr-only">Error: </span>
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="mt-px shrink-0"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="9" />
        <line x1="12" y1="8" x2="12" y2="13" />
        <line x1="12" y1="16.5" x2="12.01" y2="16.5" />
      </svg>
      <span>{children}</span>
    </p>
  );
}

export default InlineError;
