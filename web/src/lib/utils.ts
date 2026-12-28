import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Compose Tailwind class names with conflict resolution.
 *
 * `clsx` handles conditional/array/object class inputs; `twMerge` then
 * dedupes conflicting Tailwind utilities (e.g. `px-2 px-4` → `px-4`) so
 * component variants can be overridden by callers without specificity
 * battles. This is the standard shadcn/Radix `cn` and the foundation the
 * primitive components rely on for composable variants.
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

// Older installs seeded a generic "WatchTower Developer" user row before the
// honest "Local admin" default. Those DB rows persist, so the UI would still
// show the stale placeholder. Normalize it at render time (mirrors the desktop
// tray's cleanIdentityName) so every existing user sees the right name without
// a data migration.
const LEGACY_NAME_PLACEHOLDERS = new Set(['watchtower developer', 'developer']);
export function cleanIdentityName(name: string | null | undefined): string | null {
  if (!name) return null;
  const trimmed = String(name).trim();
  if (LEGACY_NAME_PLACEHOLDERS.has(trimmed.toLowerCase())) return 'Local admin';
  return trimmed || null;
}
