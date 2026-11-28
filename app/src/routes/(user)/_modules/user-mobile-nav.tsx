import { Link, useLocation } from "@tanstack/react-router";
import { LifeBuoyIcon } from "lucide-react";
import type React from "react";
import DashboardLine from "~icons/mingcute/dashboard-3-line";
import WalletLine from "~icons/mingcute/wallet-line";

import { MobileNav, MobileNavItem } from "@/components/app-shell/mobile-nav";
import { usePublicSettings } from "@/components/app-shell/site-notices";
import { m } from "@/paraglide/messages";

/**
 * Floating user portal switcher for narrow screens. A configured support
 * destination becomes the optional third item.
 */
export function UserMobileNav(): React.ReactElement {
  const { pathname } = useLocation();
  const { data } = usePublicSettings();

  const supportHref =
    data?.supportUrl ??
    (data?.supportEmail ? `mailto:${data.supportEmail}` : null);
  const supportIsExternal = Boolean(data?.supportUrl);

  return (
    <MobileNav label={m.user_mobile_nav_label()} columns={supportHref ? 3 : 2}>
      <MobileNavItem
        active={pathname === "/dashboard" || pathname === "/dashboard/"}
        icon={DashboardLine}
        label={m.user_nav_dashboard()}
        render={<Link to="/dashboard" />}
      />

      <MobileNavItem
        active={pathname.startsWith("/dashboard/subscriptions")}
        icon={WalletLine}
        label={m.user_nav_subscriptions()}
        render={<Link to="/dashboard/subscriptions" />}
      />

      {supportHref ? (
        <MobileNavItem
          icon={LifeBuoyIcon}
          label={m.user_nav_get_help()}
          render={
            <a
              href={supportHref}
              {...(supportIsExternal
                ? { target: "_blank", rel: "noopener noreferrer" }
                : {})}
            />
          }
        />
      ) : null}
    </MobileNav>
  );
}
