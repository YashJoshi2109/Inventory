/**
 * @sear/ui -- the lab's one design system.
 *
 * Used by the cloud app (frontend/) and the offline ledger (ledger/). Three
 * parts, each with one home:
 *
 *   tailwind-preset.js   colours, fonts, shadows, animations (Tailwind tokens)
 *   src/styles/theme.css CSS variables for light and dark, glass surfaces,
 *                        vendored fonts; imported once by each app's stylesheet
 *   src/                 components (below), consumed as TypeScript source
 *
 * Rules for this package, because the ledger ships it offline:
 *   - no runtime dependency beyond react and lucide-react (both peers);
 *   - no absolute URL, CDN font, analytics or remote asset of any kind;
 *   - no router, store or API client: apps pass state and links in.
 */
export { cn, type ClassValue } from "./cn.ts";
export { toasterProps } from "./toast.ts";

export { Button, type ButtonProps } from "./components/Button.tsx";
export { Card, CardHeader, CardContent, CardFooter } from "./components/Card.tsx";
export { Input } from "./components/Input.tsx";
export { Badge } from "./components/Badge.tsx";
export { Spinner } from "./components/Spinner.tsx";
export {
  Skeleton, SkeletonText, SkeletonKpiCard, SkeletonTableRow, SkeletonCard, SkeletonApp,
} from "./components/Skeleton.tsx";
export { EmptyState } from "./components/EmptyState.tsx";
export { StatCard, type StatCardProps, type StatTone } from "./components/StatCard.tsx";
export { Page, PageHeader, SectionTitle, type PageHeaderProps } from "./components/PageHeader.tsx";
export { Table, THead, TH, TBody, TR, TD } from "./components/Table.tsx";

export { AppShell, ShellBanner, type AppShellProps } from "./shell/AppShell.tsx";
export {
  Sidebar, SidebarBrand, SidebarSection, SidebarItemBody, SidebarButton, CountBadge,
  sidebarItemClassName, sidebarItemStyle, type SidebarItemBodyProps,
} from "./shell/Sidebar.tsx";
export {
  TopBar, TopBarIconButton, ThemeToggle, UserAvatar, type ThemeName,
} from "./shell/TopBar.tsx";
export {
  MobileNav, MobileNavItemBody, MobileNavFabBody, MobileNavButton, mobileNavItemClassName,
} from "./shell/MobileNav.tsx";
