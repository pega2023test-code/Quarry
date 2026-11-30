import type { LucideIcon } from "lucide-react";
import { Building2, CalendarClock, CreditCard, LayoutDashboard, Palette, Settings, ShieldCheck, SlidersHorizontal, Search } from "lucide-react";

/** The app's pages, grouped as in the sidebar. Also gives each page its title icon (PageTitle). Add your own pages here. */
export interface NavItem {
  href: string;
  label: string;
  /** A second, smaller line under the label in the sidebar. */
  sublabel?: string;
  icon: LucideIcon;
}

export const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    title: "App",
    items: [
      { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
      { href: "/quarry", label: "Quarry", sublabel: "Find leads and answers", icon: Search },
      { href: "/quarry/schedules", label: "Schedules", sublabel: "Repeating searches", icon: CalendarClock },
    ],
  },
  {
    title: "Settings",
    items: [
      { href: "/project", label: "Project settings", icon: Settings },
      { href: "/organization", label: "Organization", sublabel: "Team & integrations", icon: Building2 },
      { href: "/billing", label: "Billing", icon: CreditCard },
      { href: "/design", label: "UI kit", icon: Palette },
    ],
  },
];

/** Only platform administrators see these; kept out of NAV_GROUPS so nobody else's sidebar or search lists them. */
export const PLATFORM_NAV_ITEMS: NavItem[] = [
  { href: "/platform", label: "Overview", icon: ShieldCheck },
  { href: "/platform/configurations", label: "Configurations", icon: SlidersHorizontal },
  { href: "/platform/customers", label: "Customers", icon: Building2 },
  { href: "/platform/quarry", label: "Quarry", icon: Search },
];

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);
