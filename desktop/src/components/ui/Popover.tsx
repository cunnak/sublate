import * as PopoverPrimitive from "@radix-ui/react-popover";
import type { ReactElement, ReactNode } from "react";

export interface PopoverProps {
  trigger: ReactElement;
  children: ReactNode;
  triggerTestId?: string;
  contentTestId?: string;
  contentClassName?: string;
  align?: "start" | "center" | "end";
  sideOffset?: number;
}

export function Popover({
  trigger,
  children,
  triggerTestId,
  contentTestId,
  contentClassName,
  align = "start",
  sideOffset = 6,
}: PopoverProps) {
  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger asChild data-testid={triggerTestId}>
        {trigger}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          className={["wb-popover__content", contentClassName].filter(Boolean).join(" ")}
          align={align}
          sideOffset={sideOffset}
          data-testid={contentTestId}
        >
          {children}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
