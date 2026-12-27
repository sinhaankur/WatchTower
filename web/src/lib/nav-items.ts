import {
  LayoutDashboard, Globe, Server, Database, Puzzle, Settings as SettingsIcon,
  Layers, Boxes, Radio, Users, ScrollText,
} from 'lucide-react';

/**
 * Navigation items — one source of truth for the sidebar (Layout) and the
 * titlebar app-grid launcher (AppLauncher). Lives in lib/ (not a component
 * file) so sharing these constants doesn't break React Fast Refresh.
 */
export type NavItem = { path: string; label: string; Icon: typeof LayoutDashboard };

// The everyday loop, in the order a new user meets them.
export const MAIN_NAV_ITEMS: NavItem[] = [
  { path: '/',                  label: 'Dashboard',    Icon: LayoutDashboard },
  { path: '/applications',      label: 'Sites',        Icon: Globe },
  { path: '/servers',           label: 'Servers',      Icon: Server },
  { path: '/managed-databases', label: 'Databases',    Icon: Database },
  { path: '/integrations',      label: 'Integrations', Icon: Puzzle },
  { path: '/settings',          label: 'Settings',     Icon: SettingsIcon },
];

// Advanced / occasional surfaces — everything still reachable, just not in the
// first-run field of view.
export const ADVANCED_ITEMS: NavItem[] = [
  { path: '/templates',        label: 'Templates',     Icon: Layers },
  { path: '/services',         label: 'Catalog',       Icon: Puzzle },
  { path: '/local-containers', label: 'Containers',    Icon: Boxes },
  { path: '/remote-access',    label: 'Remote Access', Icon: Radio },
  { path: '/team',             label: 'Team',          Icon: Users },
  { path: '/audit',            label: 'Audit Log',     Icon: ScrollText },
];
