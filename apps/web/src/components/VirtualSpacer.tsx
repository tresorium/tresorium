import * as React from "react";

/**
 * CSP-clean virtual list spacer that sets height via DOM CSSOM rather than
 * JSX inline `style` attributes.
 */
export function VirtualSpacer({
  heightPx,
}: {
  readonly heightPx: number;
}): React.JSX.Element | null {
  const ref = React.useRef<HTMLDivElement | null>(null);
  React.useLayoutEffect(() => {
    if (ref.current) {
      ref.current.style.height = `${Math.max(0, Math.round(heightPx))}px`;
    }
  }, [heightPx]);
  if (heightPx <= 0) return null;
  return <div ref={ref} aria-hidden="true" className="w-full shrink-0" />;
}
