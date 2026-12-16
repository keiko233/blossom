"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva } from "class-variance-authority";
import type { ElementType, ReactElement } from "react";

import { cn } from "@/lib/utils";

const mobileNavGridVariants = cva("grid gap-1", {
  defaultVariants: {
    columns: 5,
  },
  variants: {
    columns: {
      2: "grid-cols-2",
      3: "grid-cols-3",
      4: "grid-cols-4",
      5: "grid-cols-5",
      6: "grid-cols-6",
    },
  },
});

export const mobileNavItemVariants = cva(
  [
    "flex min-h-12 min-w-0 flex-col items-center justify-center gap-1 rounded-full px-1 py-1.5",
    "text-[11px] leading-none font-medium outline-none transition-colors duration-150",
    "focus-visible:ring-[3px] focus-visible:ring-ring/24",
    "active:scale-95 motion-reduce:active:scale-100",
  ],
  {
    defaultVariants: {
      active: false,
    },
    variants: {
      active: {
        false: "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        true: "bg-primary/10 text-foreground dark:bg-white/12",
      },
    },
  },
);

export interface MobileNavProps extends Omit<
  React.ComponentProps<"nav">,
  "aria-label"
> {
  label: string;
  columns?: 2 | 3 | 4 | 5 | 6;
}

/**
 * Floating mobile navbar shell. It stays detached from the viewport edges and
 * respects the bottom safe area.
 */
export function MobileNav({
  label,
  columns = 5,
  className,
  children,
  ...props
}: MobileNavProps): ReactElement {
  return (
    <nav
      {...props}
      aria-label={label}
      data-slot="mobile-nav"
      className={cn(
        "fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40",
        "mx-auto max-w-md rounded-full p-1.5 md:hidden",
        "border border-border/80 bg-popover/85 dark:bg-card/85",
        "shadow-lg shadow-black/10 backdrop-blur-xl backdrop-saturate-150",
        "dark:shadow-black/45",
        className,
      )}
    >
      <div className={mobileNavGridVariants({ columns })}>{children}</div>
    </nav>
  );
}

export interface MobileNavItemProps extends useRender.ComponentProps<"a"> {
  active?: boolean;
  icon: ElementType;
  label: string;
}

export function MobileNavItem({
  active = false,
  icon: Icon,
  label,
  className,
  render,
  ...props
}: MobileNavItemProps): ReactElement {
  const defaultProps = {
    "aria-current": active ? ("page" as const) : undefined,
    className: cn(mobileNavItemVariants({ active }), className),
    children: (
      <>
        <Icon aria-hidden="true" className="size-5 shrink-0" />
        <span className="max-w-full truncate">{label}</span>
      </>
    ),
    "data-slot": "mobile-nav-item",
  };

  return useRender({
    defaultTagName: "a",
    props: mergeProps<"a">(defaultProps, props),
    render,
  });
}
