import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { MAIN_NAV_ITEMS, ADVANCED_ITEMS } from '@/lib/nav-items';

/**
 * AppLauncher — a 3×3-grid button in the titlebar that opens a quick-jump grid
 * of every section (the "app grid" affordance). Mirrors the sidebar's nav via
 * the shared MAIN_NAV_ITEMS / ADVANCED_ITEMS, so it's one source of truth.
 *
 * House style: crafted SVG grid mark (no emoji), theme tokens for light+dark,
 * calm. Accessible: the trigger has aria-haspopup/expanded; the popover closes
 * on Escape, on outside click, and after a pick. Lives in the titlebar's
 * no-drag region (the caller sets that).
 */
const GRID_ITEMS = [...MAIN_NAV_ITEMS, ...ADVANCED_ITEMS];

export default function AppLauncher() {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const onClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  const go = (path: string) => { setOpen(false); navigate(path); };

  return (
    <div ref={rootRef} className="relative" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      <button
        type="button"
        title="All sections"
        aria-label="All sections"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center justify-center w-9 h-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors ${open ? 'bg-muted text-foreground' : ''}`}
      >
        {/* 3×3 grid mark */}
        <svg width="15" height="15" viewBox="0 0 15 15" fill="currentColor" aria-hidden>
          {[0, 1, 2].flatMap((row) =>
            [0, 1, 2].map((col) => (
              <circle key={`${row}-${col}`} cx={2.5 + col * 5} cy={2.5 + row * 5} r="1.3" />
            )),
          )}
        </svg>
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Sections"
          className="absolute left-0 top-full mt-1 z-50 w-[292px] rounded-xl border border-border bg-popover shadow-lg p-2"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <div className="grid grid-cols-3 gap-1">
            {GRID_ITEMS.map(({ path, label, Icon }) => (
              <button
                key={path}
                type="button"
                role="menuitem"
                onClick={() => go(path)}
                className="flex flex-col items-center justify-center gap-1.5 rounded-lg px-2 py-3 text-center text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors"
              >
                <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-muted/60 text-foreground">
                  <Icon size={17} />
                </span>
                <span className="text-[11px] font-medium leading-tight">{label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
