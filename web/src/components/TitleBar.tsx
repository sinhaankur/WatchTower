import { useEffect, useState } from 'react';
import BrandLogo from './BrandLogo';
import AppLauncher from './AppLauncher';

// Detect Electron environment
const electronAPI = typeof window !== 'undefined' ? (window as any).electronAPI : null;

// Windows/Linux app-menu button. The frameless window has no OS menu bar, so
// this opens the native File/Edit/View/Window/Help menu as a popup, anchored
// just under the button so it reads like a native menu-bar dropdown. macOS
// uses the system menu bar instead and never renders this.
function MenuButton() {
  const openMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    electronAPI?.popupAppMenu(Math.round(r.left), Math.round(r.bottom));
  };
  return (
    <button
      title="Menu"
      aria-label="Open menu"
      onClick={openMenu}
      className="flex items-center justify-center w-9 h-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
        <line x1="2" y1="4" x2="12" y2="4" />
        <line x1="2" y1="7" x2="12" y2="7" />
        <line x1="2" y1="10" x2="12" y2="10" />
      </svg>
    </button>
  );
}

function WinControls({ isMaximized }: { isMaximized: boolean }) {
  return (
    <div
      className="flex items-center h-full"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      {/* Minimize */}
      <button
        title="Minimize"
        onClick={() => electronAPI?.minimize()}
        className="flex items-center justify-center w-11 h-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
        style={{ fontSize: 14 }}
      >
        <svg width="10" height="1" viewBox="0 0 10 1" fill="currentColor">
          <rect width="10" height="1" />
        </svg>
      </button>
      {/* Maximize / Restore */}
      <button
        title={isMaximized ? 'Restore' : 'Maximize'}
        onClick={() => electronAPI?.maximize()}
        className="flex items-center justify-center w-11 h-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
      >
        {isMaximized ? (
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth="1.2">
            <rect x="3" y="1" width="7" height="7" />
            <path d="M1 3v7h7" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2">
            <rect x="0.6" y="0.6" width="8.8" height="8.8" />
          </svg>
        )}
      </button>
      {/* Close */}
      <button
        title="Close"
        onClick={() => electronAPI?.close()}
        className="flex items-center justify-center w-11 h-full text-muted-foreground hover:bg-primary hover:text-white transition-colors"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5">
          <line x1="1" y1="1" x2="9" y2="9" />
          <line x1="9" y1="1" x2="1" y2="9" />
        </svg>
      </button>
    </div>
  );
}

export default function TitleBar() {
  const [isMaximized, setIsMaximized] = useState(false);
  const isMac = electronAPI?.platform === 'darwin';

  useEffect(() => {
    if (!electronAPI) return;
    electronAPI.isMaximized().then(setIsMaximized);
    const cleanup = electronAPI.onMaximizeChange(setIsMaximized);
    return cleanup;
  }, []);

  if (!electronAPI) return null;

  return (
    <div
      className="flex items-center shrink-0 select-none border-b border-border bg-card text-foreground"
      style={{
        height: 36,
        WebkitAppRegion: 'drag',
      } as React.CSSProperties}
    >
      {/* macOS: leave space for traffic lights on the left */}
      {isMac && <div style={{ width: 76 }} />}

      {/* Windows/Linux: app menu (☰) where the OS menu bar would be */}
      {!isMac && <MenuButton />}

      {/* Logo + title */}
      <div className="flex items-center gap-2 px-3" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        <BrandLogo size="sm" />
        <span className="text-sm font-semibold text-foreground" style={{ fontFamily: 'Space Mono, monospace', letterSpacing: '0.03em' }}>
          WatchTower
        </span>
      </div>

      {/* App-grid launcher — quick jump to any section */}
      <AppLauncher />

      {/* Spacer fills the drag region */}
      <div className="flex-1" />

      {/* Windows / Linux window controls on the right */}
      {!isMac && <WinControls isMaximized={isMaximized} />}
    </div>
  );
}
