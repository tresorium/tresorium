import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Inbox,
  LayoutPanelLeft,
  Loader2,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Palette,
  PanelTop,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import {
  Collapsible as RadixCollapsible,
  Dialog as RadixDialog,
  RadioGroup as RadixRadioGroup,
  Select as RadixSelect,
  Switch as RadixSwitch,
  Tabs as RadixTabs,
} from "radix-ui";
import * as React from "react";
export {
  formatBpsAsPercentage,
  formatDecimalForInput,
  formatHumanDateRange,
  formatMinorForInput,
  formatMoney,
  getCurrencyMinorDigits,
  getLocaleDecimalSeparator,
  parseLocaleDecimalToMinor,
  parsePercentageToBps,
} from "./formatMoney.js";

export type UiThemeId =
  | "emerald"
  | "cobalt"
  | "swiss"
  | "nordic"
  | "terminal"
  | "organic";

export type UiColorMode = "light" | "dark" | "system";
export type UiLayoutVariant = "sidebar" | "top-nav";
export type UiMotionMode = "full" | "reduced" | "off";
export type UiNavMode = "simple" | "full";
export const UI_MOTION_MODES: readonly UiMotionMode[] = [
  "full",
  "reduced",
  "off",
] as const;
export {
  UI_LOCALE_IDS,
  UI_LOCALE_OPTIONS,
  canRenderLocaleNativeScript,
  formatUiLocaleOptionText,
  type UiLocaleId,
  type UiLocaleOption,
} from "./localeOptions.js";
import {
  UI_LOCALE_OPTIONS,
  formatUiLocaleOptionText,
  type UiLocaleId,
} from "./localeOptions.js";

export const UI_THEME_IDS: readonly UiThemeId[] = [
  "emerald",
  "cobalt",
  "swiss",
  "nordic",
  "terminal",
  "organic",
] as const;

export const UI_COLOR_MODES: readonly UiColorMode[] = [
  "light",
  "dark",
  "system",
] as const;

export const UI_LAYOUT_VARIANTS: readonly UiLayoutVariant[] = [
  "sidebar",
  "top-nav",
] as const;

export interface DocumentAppearance {
  readonly theme: UiThemeId;
  readonly colorMode: UiColorMode;
  readonly layout: UiLayoutVariant;
  readonly locale?: UiLocaleId;
  readonly motionMode?: UiMotionMode;
}

let systemColorSchemeCleanup: (() => void) | null = null;

function resolveEffectiveColorMode(colorMode: UiColorMode): "light" | "dark" {
  if (colorMode === "light" || colorMode === "dark") {
    return colorMode;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

export function applyDocumentAppearance(appearance: DocumentAppearance): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute("data-theme", appearance.theme);
  root.setAttribute("data-color-mode", appearance.colorMode);
  root.setAttribute(
    "data-resolved-color-mode",
    resolveEffectiveColorMode(appearance.colorMode),
  );
  root.setAttribute("data-layout", appearance.layout);
  if (appearance.motionMode) {
    root.setAttribute("data-motion", appearance.motionMode);
  }
  if (appearance.locale) {
    root.setAttribute("lang", appearance.locale);
  }

  systemColorSchemeCleanup?.();
  systemColorSchemeCleanup = null;

  if (
    appearance.colorMode === "system" &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      root.setAttribute(
        "data-resolved-color-mode",
        mq.matches ? "dark" : "light",
      );
    };
    mq.addEventListener("change", sync);
    systemColorSchemeCleanup = () => mq.removeEventListener("change", sync);
  }
}

function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

/* ==========================================================================
   Tresorium BrandMark — Approved Emerald Neo Vault-Arch + T Monogram
   Adapts accent gradient cleanly via CSS custom properties per theme.
   ========================================================================== */
export interface BrandMarkProps {
  readonly size?: number;
  readonly className?: string;
  readonly label?: string;
  readonly decorative?: boolean;
}

export function BrandMark({
  size = 36,
  className,
  label = "Tresorium",
  decorative = false,
}: BrandMarkProps): React.JSX.Element {
  const uid = React.useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const bgGradId = `tresorium-bg-${uid}`;
  const sheenGradId = `tresorium-sheen-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? true : undefined}
      className={cn("shrink-0", className)}
      data-testid="tresorium-brand-mark"
    >
      <defs>
        <linearGradient
          id={bgGradId}
          x1="8"
          y1="6"
          x2="56"
          y2="58"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="var(--brand-grad-start, #34D399)" />
          <stop offset="52%" stopColor="var(--brand-grad-mid, #10B981)" />
          <stop offset="100%" stopColor="var(--brand-grad-end, #059669)" />
        </linearGradient>
        <linearGradient
          id={sheenGradId}
          x1="12"
          y1="8"
          x2="48"
          y2="38"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="56" height="56" rx="16" fill={`url(#${bgGradId})`} />
      <rect
        x="4"
        y="4"
        width="56"
        height="56"
        rx="16"
        fill={`url(#${sheenGradId})`}
      />
      <path
        d="M19 20.5H45V27H35.5V46.5H28.5V27H19V20.5Z"
        fill="var(--brand-ink, #042F2E)"
      />
      <rect
        x="28.5"
        y="15.5"
        width="7"
        height="3"
        rx="1.5"
        fill="var(--brand-highlight, #A7F3D0)"
      />
    </svg>
  );
}

/* ==========================================================================
   Button, Card & Badge Primitives
   ========================================================================== */
export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: "primary" | "secondary" | "ghost" | "danger";
  readonly size?: "sm" | "md" | "lg";
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    { variant = "primary", size = "md", type = "button", className, ...props },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "tr-btn",
          `tr-btn-${variant}`,
          `tr-btn-${size}`,
          className,
        )}
        {...props}
      />
    );
  },
);

export interface CardProps extends React.HTMLAttributes<HTMLElement> {
  readonly as?: "section" | "div" | "article";
}

export function Card({
  as = "section",
  className,
  children,
  ...props
}: CardProps): React.JSX.Element {
  const Component = as;
  return (
    <Component className={cn("tr-card", className)} {...props}>
      {children}
    </Component>
  );
}

export function CardHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return <div className={cn("mb-4 space-y-1", className)} {...props} />;
}

export function CardTitle({
  className,
  ...props
}: React.HTMLAttributes<HTMLHeadingElement>): React.JSX.Element {
  return (
    <h2
      className={cn("tr-heading text-base font-bold tracking-tight", className)}
      {...props}
    />
  );
}

export function CardDescription({
  className,
  ...props
}: React.HTMLAttributes<HTMLParagraphElement>): React.JSX.Element {
  return <p className={cn("tr-muted text-xs leading-relaxed", className)} {...props} />;
}

export function CardContent({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return <div className={cn("space-y-4", className)} {...props} />;
}

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  readonly variant?: "default" | "accent" | "warn" | "danger" | "outline";
}

export function Badge({
  variant = "default",
  className,
  ...props
}: BadgeProps): React.JSX.Element {
  return (
    <span className={cn("tr-badge", `tr-badge-${variant}`, className)} {...props} />
  );
}

/* ==========================================================================
   Radix UI Accessible Primitives: Dialog, Select, Switch
   ========================================================================== */
export const Dialog = RadixDialog.Root;
export const DialogTrigger = RadixDialog.Trigger;
export const DialogClose = RadixDialog.Close;

export interface DialogContentProps
  extends React.ComponentPropsWithoutRef<typeof RadixDialog.Content> {
  readonly closeLabel?: string;
}

export function DialogContent({
  className,
  children,
  closeLabel = "Close",
  ...props
}: DialogContentProps): React.JSX.Element {
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className="tr-dialog-overlay" />
      <RadixDialog.Content
        className={cn("tr-dialog-content", className)}
        {...props}
      >
        {children}
        <RadixDialog.Close
          aria-label={closeLabel}
          className="tr-btn tr-btn-ghost tr-btn-sm absolute top-4 right-4 h-8 w-8 p-0"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </RadixDialog.Close>
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}

export function DialogHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return <div className={cn("mb-4 pr-8 space-y-1", className)} {...props} />;
}

export function DialogTitle({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof RadixDialog.Title>): React.JSX.Element {
  return (
    <RadixDialog.Title
      className={cn("tr-heading text-lg font-bold", className)}
      {...props}
    />
  );
}

export function DialogDescription({
  className,
  ...props
}: React.ComponentPropsWithoutRef<
  typeof RadixDialog.Description
>): React.JSX.Element {
  return (
    <RadixDialog.Description
      className={cn("tr-muted text-sm", className)}
      {...props}
    />
  );
}

export function DialogFooter({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return (
    <div
      className={cn(
        "mt-6 flex flex-wrap items-center justify-end gap-2",
        className,
      )}
      {...props}
    />
  );
}

export const Select = RadixSelect.Root;
export const SelectGroup = RadixSelect.Group;
export const SelectValue = RadixSelect.Value;

export function SelectTrigger({
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<
  typeof RadixSelect.Trigger
>): React.JSX.Element {
  return (
    <RadixSelect.Trigger
      className={cn("tr-select-trigger", className)}
      {...props}
    >
      <span className="truncate text-left">{children}</span>
      <RadixSelect.Icon asChild>
        <ChevronDown className="h-4 w-4 shrink-0 opacity-70" aria-hidden="true" />
      </RadixSelect.Icon>
    </RadixSelect.Trigger>
  );
}

export function getCspNonce(): string | undefined {
  if (typeof document === "undefined") return undefined;
  return (
    document
      .querySelector('meta[name="csp-nonce"]')
      ?.getAttribute("content") ?? undefined
  );
}

export function SelectContent({
  className,
  children,
  position = "popper",
  sideOffset = 4,
  collisionPadding = 8,
  sticky = "always",
  ...props
}: React.ComponentPropsWithoutRef<
  typeof RadixSelect.Content
>): React.JSX.Element {
  return (
    <RadixSelect.Portal>
      <RadixSelect.Content
        position={position}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        sticky={sticky}
        className={cn("tr-select-content", className)}
        {...props}
      >
        <RadixSelect.Viewport
          nonce={getCspNonce()}
          className="p-1 max-h-64 overflow-y-auto"
        >
          {children}
        </RadixSelect.Viewport>
      </RadixSelect.Content>
    </RadixSelect.Portal>
  );
}

export function SelectLabel({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof RadixSelect.Label>): React.JSX.Element {
  return (
    <RadixSelect.Label
      className={cn(
        "tr-muted px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider",
        className,
      )}
      {...props}
    />
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof RadixSelect.Item>): React.JSX.Element {
  return (
    <RadixSelect.Item className={cn("tr-select-item", className)} {...props}>
      <RadixSelect.ItemText>{children}</RadixSelect.ItemText>
      <RadixSelect.ItemIndicator>
        <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
      </RadixSelect.ItemIndicator>
    </RadixSelect.Item>
  );
}

export function Switch({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof RadixSwitch.Root>): React.JSX.Element {
  return (
    <RadixSwitch.Root className={cn("tr-switch", className)} {...props}>
      <RadixSwitch.Thumb className="tr-switch-thumb" />
    </RadixSwitch.Root>
  );
}

/* Radix Tabs (keyboard-accessible roving focus, mobile-safe scroll strip) */
export const Tabs = RadixTabs.Root;

export function TabsList({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof RadixTabs.List>): React.JSX.Element {
  return (
    <RadixTabs.List className={cn("tr-tabs-list", className)} {...props} />
  );
}

export function TabsTrigger({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof RadixTabs.Trigger>): React.JSX.Element {
  return (
    <RadixTabs.Trigger className={cn("tr-tabs-trigger", className)} {...props} />
  );
}

export function TabsContent({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof RadixTabs.Content>): React.JSX.Element {
  return (
    <RadixTabs.Content className={cn("tr-tabs-content", className)} {...props} />
  );
}

/* Radix Collapsible */
export const Collapsible = RadixCollapsible.Root;
export const CollapsibleTrigger = RadixCollapsible.Trigger;
export const CollapsibleContent = RadixCollapsible.Content;

const ARROW_NAV_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
]);

interface RadioGroupBridgeContextValue {
  readonly arrowNavRef: React.MutableRefObject<boolean>;
  readonly selectValue: (value: string) => void;
}

const RadioGroupBridgeContext =
  React.createContext<RadioGroupBridgeContextValue | null>(null);

export function RadioGroup({
  className,
  onValueChange,
  onKeyDownCapture,
  onPointerDownCapture,
  ...props
}: React.ComponentPropsWithoutRef<
  typeof RadixRadioGroup.Root
>): React.JSX.Element {
  const arrowNavRef = React.useRef(false);
  const arrowResetTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  React.useEffect(() => {
    return () => {
      if (arrowResetTimerRef.current !== null) {
        clearTimeout(arrowResetTimerRef.current);
      }
    };
  }, []);

  const selectValue = React.useCallback(
    (nextValue: string) => {
      onValueChange?.(nextValue);
    },
    [onValueChange],
  );

  const bridgeValue = React.useMemo<RadioGroupBridgeContextValue>(
    () => ({ arrowNavRef, selectValue }),
    [selectValue],
  );

  return (
    <RadioGroupBridgeContext.Provider value={bridgeValue}>
      <RadixRadioGroup.Root
        className={cn(className)}
        onValueChange={onValueChange}
        onKeyDownCapture={(event) => {
          if (arrowResetTimerRef.current !== null) {
            clearTimeout(arrowResetTimerRef.current);
            arrowResetTimerRef.current = null;
          }
          if (ARROW_NAV_KEYS.has(event.key)) {
            arrowNavRef.current = true;
            // RovingFocusGroup moves focus via setTimeout(..., 0); keep flag alive across keyup
            arrowResetTimerRef.current = setTimeout(() => {
              arrowNavRef.current = false;
              arrowResetTimerRef.current = null;
            }, 100);
          } else {
            arrowNavRef.current = false;
          }
          onKeyDownCapture?.(event);
        }}
        onPointerDownCapture={(event) => {
          arrowNavRef.current = false;
          onPointerDownCapture?.(event);
        }}
        {...props}
      />
    </RadioGroupBridgeContext.Provider>
  );
}

export function RadioGroupItem({
  className,
  onFocus,
  value,
  ...props
}: React.ComponentPropsWithoutRef<
  typeof RadixRadioGroup.Item
>): React.JSX.Element {
  const bridge = React.useContext(RadioGroupBridgeContext);

  return (
    <RadixRadioGroup.Item
      value={value}
      className={cn("tr-option-tile", className)}
      onFocus={(event) => {
        if (bridge?.arrowNavRef.current) {
          bridge.arrowNavRef.current = false;
          bridge.selectValue(value);
        }
        onFocus?.(event);
      }}
      {...props}
    />
  );
}

/* ==========================================================================
   StatePanel — Explicit loading, empty, and error UI states
   ========================================================================== */
export interface TechNoteProps {
  readonly summary?: string;
  readonly children: React.ReactNode;
  readonly className?: string;
  readonly testId?: string;
}

/**
 * Progressive technical disclosure (`<details>`, collapsed by default) that keeps
 * cryptographic, RLS, statutory, and formula details accessible to auditors and
 * power users without cluttering primary consumer surfaces.
 */
export function TechNote({
  summary = "Technical details",
  children,
  className,
  testId,
}: TechNoteProps): React.JSX.Element {
  return (
    <details
      data-testid={testId}
      className={cn(
        "group rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]/70 bg-[var(--tr-surface-2)]/60 px-3 py-2 text-xs text-[var(--tr-fg-muted)]",
        className,
      )}
    >
      <summary className="flex min-h-[44px] cursor-pointer select-none items-center font-medium text-[var(--tr-fg-subtle)] transition hover:text-[var(--tr-fg)] md:min-h-[24px]">
        {summary}
      </summary>
      <div className="mt-2 space-y-1.5 leading-relaxed text-[var(--tr-fg-muted)]">
        {children}
      </div>
    </details>
  );
}

export interface StatePanelProps {
  readonly state: "loading" | "empty" | "error";
  readonly title: string;
  readonly description?: string;
  readonly action?: React.ReactNode;
  readonly illustration?: React.ReactNode;
  readonly testId?: string;
  readonly className?: string;
}

export function StatePanel({
  state,
  title,
  description,
  action,
  illustration,
  testId,
  className,
}: StatePanelProps): React.JSX.Element {
  const isError = state === "error";
  const isLoading = state === "loading";

  return (
    <div
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      aria-busy={isLoading ? true : undefined}
      data-testid={testId}
      className={cn(
        "tr-card flex flex-col items-center justify-center gap-3 py-8 text-center",
        isError && "border-[var(--tr-danger)] bg-[var(--tr-danger-soft)]",
        className,
      )}
    >
      {illustration && !isError ? (
        <div className="flex items-center justify-center">{illustration}</div>
      ) : (
        <div
          className={cn(
            "flex h-11 w-11 items-center justify-center rounded-full",
            isError
              ? "bg-[var(--tr-danger-soft)] text-[var(--tr-danger-fg)]"
              : "bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]",
          )}
        >
          {isLoading ? (
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
          ) : isError ? (
            <AlertTriangle className="h-5 w-5" aria-hidden="true" />
          ) : (
            <Inbox className="h-5 w-5" aria-hidden="true" />
          )}
        </div>
      )}
      <div className="max-w-md space-y-1">
        <p
          className={cn(
            "tr-heading text-sm font-bold",
            isError && "text-[var(--tr-danger-fg)]",
          )}
        >
          {title}
        </p>
        {description ? (
          <p
            className={cn(
              "text-xs leading-relaxed",
              isError ? "text-[var(--tr-danger-fg)]" : "tr-muted",
            )}
          >
            {description}
          </p>
        ) : null}
      </div>
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

/* ==========================================================================
   AppShell — Responsive Sidebar / Top-Nav Shell (adapted from @shadcn/dashboard-01)
   ========================================================================== */
export interface AppShellNavItem {
  readonly id: string;
  readonly label: string;
  readonly href?: string;
  readonly icon?: React.ReactNode;
  readonly badge?: string;
  readonly testId?: string;
  readonly group?: string;
  readonly groupLabel?: string;
  readonly groupCollapsible?: boolean;
  readonly subgroup?: string;
  readonly subgroupLabel?: string;
}

export interface AppShellMobileDockSlot {
  readonly id: string;
  readonly label: string;
  readonly href?: string;
  readonly icon: React.ReactNode;
  readonly testId: string;
  readonly isFab?: boolean;
  readonly active?: boolean;
  readonly onClick: () => void;
}

export interface AppShellQuickAction {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly icon: React.ReactNode;
  readonly testId?: string;
  readonly onSelect: () => void;
}

export interface AppShellLabels {
  readonly skipToContent?: string;
  readonly navigationLabel?: string;
  readonly menuLabel?: string;
  readonly appearanceButton?: string;
  readonly appearanceTitle?: string;
  readonly appearanceDescription?: string;
  readonly themeSection?: string;
  readonly modeSection?: string;
  readonly layoutSection?: string;
  readonly motionSection?: string;
  readonly saveAppearance?: string;
  readonly savingAppearance?: string;
  readonly appearanceSaveError?: string;
  readonly cancel?: string;
  readonly close?: string;
  readonly signOut?: string;
  readonly languageToggle?: string;
  readonly commandPaletteButton?: string;
  readonly commandPaletteShortcut?: string;
  readonly navModeSimple?: string;
  readonly navModeFull?: string;
  readonly navModeSwitchLabel?: string;
  readonly quickAddTitle?: string;
  readonly quickAddDescription?: string;
  readonly modeLabels?: Readonly<Record<UiColorMode, string>>;
  readonly layoutLabels?: Readonly<Record<UiLayoutVariant, string>>;
  readonly themeLabels?: Readonly<Record<UiThemeId, string>>;
  readonly motionLabels?: Readonly<Record<UiMotionMode, string>>;
}

export interface AppShellProps {
  readonly brandTitle?: string;
  readonly brandSubtitle?: string;
  readonly navItems: readonly AppShellNavItem[];
  readonly activeNavId: string;
  readonly onNavigate: (id: string) => void;
  readonly onNavPrefetch?: (id: string) => void;
  readonly navMode?: UiNavMode;
  readonly onNavModeChange?: (mode: UiNavMode) => Promise<void> | void;
  readonly collapsedGroups?: ReadonlySet<string>;
  readonly onToggleGroup?: (groupKey: string) => void;
  readonly renderActiveNavPill?: () => React.ReactNode;
  readonly theme: UiThemeId;
  readonly colorMode: UiColorMode;
  readonly layout: UiLayoutVariant;
  readonly motionMode?: UiMotionMode;
  readonly previewLayout?: UiLayoutVariant;
  readonly locale: UiLocaleId;
  readonly onAppearanceSave?: (next: {
    readonly theme: UiThemeId;
    readonly colorMode: UiColorMode;
    readonly layout: UiLayoutVariant;
    readonly motionMode?: UiMotionMode;
    readonly locale?: UiLocaleId;
  }) => Promise<void> | void;
  readonly onAppearancePreview?: (
    next: {
      readonly theme: UiThemeId;
      readonly colorMode: UiColorMode;
      readonly layout: UiLayoutVariant;
      readonly motionMode?: UiMotionMode;
      readonly locale?: UiLocaleId;
    } | null,
    originEvent?: MouseEvent | null,
  ) => void;
  readonly onLocaleChange?: (locale: UiLocaleId) => Promise<void> | void;
  readonly hideHeaderLocaleToggle?: boolean;
  readonly onOpenCommandPalette?: () => void;
  readonly userSummary?: { readonly name: string; readonly email: string };
  readonly onSignOut?: () => Promise<void> | void;
  readonly sidebarFooter?: React.ReactNode;
  readonly headerExtra?: React.ReactNode;
  readonly mobileHeaderExtra?: React.ReactNode;
  readonly mobileDockSlots?: readonly AppShellMobileDockSlot[];
  readonly mobileQuickActions?: readonly AppShellQuickAction[];
  readonly mobileQuickSheetOpen?: boolean;
  readonly onMobileQuickSheetOpenChange?: (open: boolean) => void;
  readonly mobileMenuOpen?: boolean;
  readonly onMobileMenuOpenChange?: (open: boolean) => void;
  readonly labels?: AppShellLabels;
  readonly children: React.ReactNode;
}

const DEFAULT_THEME_LABELS: Readonly<Record<UiThemeId, string>> = {
  emerald: "Emerald Neo",
  cobalt: "Cobalt Glass",
  swiss: "Swiss Private Bank",
  nordic: "Nordic Quiet",
  terminal: "Fintech Pro",
  organic: "Organic Craft",
};

const DEFAULT_MODE_LABELS: Readonly<Record<UiColorMode, string>> = {
  light: "Light",
  dark: "Dark",
  system: "System",
};

const DEFAULT_LAYOUT_LABELS: Readonly<Record<UiLayoutVariant, string>> = {
  sidebar: "Sidebar",
  "top-nav": "Top nav",
};

const DEFAULT_MOTION_LABELS: Readonly<Record<UiMotionMode, string>> = {
  full: "Full",
  reduced: "Reduced",
  off: "Off",
};

export function AppShell({
  brandTitle = "Tresorium",
  brandSubtitle,
  navItems,
  activeNavId,
  onNavigate,
  onNavPrefetch,
  navMode,
  onNavModeChange,
  collapsedGroups,
  onToggleGroup,
  renderActiveNavPill,
  theme,
  colorMode,
  layout,
  motionMode = "full",
  previewLayout,
  locale,
  onAppearanceSave,
  onAppearancePreview,
  onLocaleChange,
  hideHeaderLocaleToggle = false,
  onOpenCommandPalette,
  userSummary,
  onSignOut,
  sidebarFooter,
  headerExtra,
  mobileHeaderExtra,
  mobileDockSlots,
  mobileQuickActions,
  mobileQuickSheetOpen,
  onMobileQuickSheetOpenChange,
  mobileMenuOpen: controlledMobileMenuOpen,
  onMobileMenuOpenChange,
  labels,
  children,
}: AppShellProps): React.JSX.Element {
  const [isDesktop, setIsDesktop] = React.useState<boolean>(() =>
    typeof window === "undefined" || typeof window.matchMedia !== "function"
      ? true
      : window.matchMedia("(min-width: 768px)").matches,
  );
  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(min-width: 768px)");
    const update = (e: MediaQueryListEvent | MediaQueryList) => {
      setIsDesktop(e.matches);
    };
    update(mql);
    mql.addEventListener("change", update);
    return () => {
      mql.removeEventListener("change", update);
    };
  }, []);

  const [internalMobileMenuOpen, setInternalMobileMenuOpen] = React.useState(false);
  const mobileMenuOpen = controlledMobileMenuOpen ?? internalMobileMenuOpen;
  const setMobileMenuOpen = React.useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(mobileMenuOpen) : next;
      setInternalMobileMenuOpen(resolved);
      onMobileMenuOpenChange?.(resolved);
    },
    [mobileMenuOpen, onMobileMenuOpenChange],
  );

  const mobileMenuTriggerRef = React.useRef<HTMLButtonElement | null>(null);
  const mobileDrawerRef = React.useRef<HTMLDivElement | null>(null);
  const mobileCloseBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const wasMobileMenuOpenRef = React.useRef(false);

  React.useEffect(() => {
    const isDrawerOpen = mobileMenuOpen && !isDesktop;
    if (!isDrawerOpen) {
      if (wasMobileMenuOpenRef.current) {
        wasMobileMenuOpenRef.current = false;
        mobileMenuTriggerRef.current?.focus();
      }
      return;
    }
    wasMobileMenuOpenRef.current = true;
    document.body.classList.add("tr-scroll-lock");
    const focusTimer = window.requestAnimationFrame(() => {
      mobileCloseBtnRef.current?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileMenuOpen(false);
        return;
      }
      if (event.key === "Tab" && mobileDrawerRef.current) {
        const focusable = Array.from(
          mobileDrawerRef.current.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !mobileDrawerRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !mobileDrawerRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      document.body.classList.remove("tr-scroll-lock");
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileMenuOpen, isDesktop, setMobileMenuOpen]);

  const [internalQuickSheetOpen, setInternalQuickSheetOpen] = React.useState(false);
  const quickSheetOpen = mobileQuickSheetOpen ?? internalQuickSheetOpen;
  const setQuickSheetOpen = React.useCallback(
    (next: boolean) => {
      setInternalQuickSheetOpen(next);
      onMobileQuickSheetOpenChange?.(next);
    },
    [onMobileQuickSheetOpenChange],
  );

  const [appearanceOpen, setAppearanceOpen] = React.useState(false);
  const [draftTheme, setDraftTheme] = React.useState<UiThemeId>(theme);
  const [draftMode, setDraftMode] = React.useState<UiColorMode>(colorMode);
  const [draftLayout, setDraftLayout] = React.useState<UiLayoutVariant>(layout);
  const [draftMotion, setDraftMotion] = React.useState<UiMotionMode>(motionMode);
  const [draftLocale, setDraftLocale] = React.useState<UiLocaleId>(locale);
  const [savingAppearance, setSavingAppearance] = React.useState(false);
  const [appearanceError, setAppearanceError] = React.useState<string | null>(
    null,
  );
  const lastPointerEventRef = React.useRef<MouseEvent | null>(null);

  React.useEffect(() => {
    if (!appearanceOpen) {
      setDraftTheme(theme);
      setDraftMode(colorMode);
      setDraftLayout(layout);
      setDraftMotion(motionMode);
      setDraftLocale(locale);
    }
  }, [appearanceOpen, theme, colorMode, layout, motionMode, locale]);

  const themeLabels = labels?.themeLabels ?? DEFAULT_THEME_LABELS;
  const modeLabels = labels?.modeLabels ?? DEFAULT_MODE_LABELS;
  const layoutLabels = labels?.layoutLabels ?? DEFAULT_LAYOUT_LABELS;
  const motionLabels = labels?.motionLabels ?? DEFAULT_MOTION_LABELS;

  const handleAppearanceOpenChange = (open: boolean) => {
    setAppearanceOpen(open);
    setAppearanceError(null);
    if (open) {
      setDraftTheme(theme);
      setDraftMode(colorMode);
      setDraftLayout(layout);
      setDraftMotion(motionMode);
      setDraftLocale(locale);
    } else {
      setDraftTheme(theme);
      setDraftMode(colorMode);
      setDraftLayout(layout);
      setDraftMotion(motionMode);
      setDraftLocale(locale);
      onAppearancePreview?.(null);
    }
  };

  const updateDraft = (
    next: Partial<{
      theme: UiThemeId;
      colorMode: UiColorMode;
      layout: UiLayoutVariant;
      motionMode: UiMotionMode;
      locale: UiLocaleId;
    }>,
  ) => {
    const merged = {
      theme: next.theme ?? draftTheme,
      colorMode: next.colorMode ?? draftMode,
      layout: next.layout ?? draftLayout,
      motionMode: next.motionMode ?? draftMotion,
      locale: next.locale ?? draftLocale,
    };
    setAppearanceError(null);
    setDraftTheme(merged.theme);
    setDraftMode(merged.colorMode);
    setDraftLayout(merged.layout);
    setDraftMotion(merged.motionMode);
    setDraftLocale(merged.locale);
    onAppearancePreview?.(merged, lastPointerEventRef.current);
  };

  const handleSaveAppearance = async () => {
    setAppearanceError(null);
    setSavingAppearance(true);
    try {
      await onAppearanceSave?.({
        theme: draftTheme,
        colorMode: draftMode,
        layout: draftLayout,
        motionMode: draftMotion,
        locale: draftLocale,
      });
      setAppearanceOpen(false);
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : (labels?.appearanceSaveError ??
            "Could not save appearance preferences.");
      setAppearanceError(message);
    } finally {
      setSavingAppearance(false);
    }
  };

  const effectiveLayout = appearanceOpen
    ? draftLayout
    : (previewLayout ?? layout);

  const hasCustomPill = Boolean(renderActiveNavPill);

  const isPlainLeftClick = (event: React.MouseEvent): boolean =>
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey;

  const renderNavItemButton = (item: AppShellNavItem, closeMobile = false) => {
    const isActive = item.id === activeNavId;
    const content = (
      <>
        {isActive && renderActiveNavPill ? renderActiveNavPill() : null}
        {item.icon ? (
          <span className="relative z-10 shrink-0">{item.icon}</span>
        ) : null}
        <span className="relative z-10 min-w-0 flex-1 truncate">
          {item.label}
        </span>
        {item.badge ? (
          <Badge
            variant="accent"
            className="relative z-10 ml-auto shrink-0 text-[10px] py-0.5 px-2"
          >
            {item.badge}
          </Badge>
        ) : null}
      </>
    );
    const sharedClass = cn(
      "tr-nav-item w-full text-left no-underline",
      closeMobile && "min-h-[44px]",
      hasCustomPill && "tr-nav-item-pill-host",
    );
    if (item.href) {
      return (
        <a
          key={item.id}
          href={item.href}
          title={item.label}
          data-testid={item.testId}
          aria-current={isActive ? "page" : undefined}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onNavigate(item.id);
              if (closeMobile) setMobileMenuOpen(false);
            }
          }}
          onMouseEnter={() => onNavPrefetch?.(item.id)}
          onFocus={() => onNavPrefetch?.(item.id)}
          className={sharedClass}
        >
          {content}
        </a>
      );
    }
    return (
      <button
        key={item.id}
        type="button"
        title={item.label}
        data-testid={item.testId}
        aria-current={isActive ? "page" : undefined}
        onClick={() => {
          onNavigate(item.id);
          if (closeMobile) setMobileMenuOpen(false);
        }}
        onMouseEnter={() => onNavPrefetch?.(item.id)}
        onFocus={() => onNavPrefetch?.(item.id)}
        className={sharedClass}
      >
        {content}
      </button>
    );
  };

  const renderNavButtons = (closeMobile = false) => {
    const hasGroups = navItems.some((item) => Boolean(item.group));
    if (!hasGroups) {
      return navItems.map((item) => renderNavItemButton(item, closeMobile));
    }

    const grouped: Array<{
      readonly key: string;
      readonly label?: string;
      readonly collapsible: boolean;
      readonly items: AppShellNavItem[];
    }> = [];
    const byKey = new Map<
      string,
      {
        readonly key: string;
        readonly label?: string;
        readonly collapsible: boolean;
        readonly items: AppShellNavItem[];
      }
    >();

    for (const item of navItems) {
      const groupKey = item.group ?? "_ungrouped";
      let bucket = byKey.get(groupKey);
      if (!bucket) {
        bucket = {
          key: groupKey,
          label: item.groupLabel,
          collapsible: Boolean(item.groupCollapsible),
          items: [],
        };
        byKey.set(groupKey, bucket);
        grouped.push(bucket);
      }
      bucket.items.push(item);
    }

    return grouped.map((section, idx) => {
      const isCollapsed =
        section.collapsible && Boolean(collapsedGroups?.has(section.key));
      return (
        <div
          key={section.key}
          role="group"
          aria-label={section.label}
          data-testid={
            section.key !== "_ungrouped" ? `nav-group-${section.key}` : undefined
          }
          className={
            idx === 0
              ? "space-y-0.5"
              : "mt-3 space-y-0.5 border-t border-[var(--tr-border)] pt-3"
          }
        >
          {section.label ? (
            section.collapsible && onToggleGroup ? (
              <button
                type="button"
                aria-expanded={!isCollapsed}
                data-testid={`nav-group-toggle-${section.key}`}
                onClick={() => onToggleGroup(section.key)}
                className={cn(
                  "tr-muted flex w-full items-center justify-between rounded-[var(--tr-radius-xs)] px-2.5 py-1.5 text-xs font-medium transition hover:text-[var(--tr-fg)]",
                  closeMobile && "min-h-[44px]",
                )}
              >
                <span className="truncate">{section.label}</span>
                {isCollapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
              </button>
            ) : (
              <p className="tr-muted px-2.5 pb-1 text-xs font-medium">
                {section.label}
              </p>
            )
          ) : null}
          {!isCollapsed ? (
            <div className="flex flex-col gap-0.5">
              {section.items.map((item, itemIdx) => {
                const prevSubgroup =
                  itemIdx > 0 ? section.items[itemIdx - 1]?.subgroup : undefined;
                const showSubgroupHeading =
                  Boolean(item.subgroup && item.subgroupLabel) &&
                  item.subgroup !== prevSubgroup;
                return (
                  <React.Fragment key={item.id}>
                    {showSubgroupHeading ? (
                      <p
                        data-testid={`nav-subgroup-${section.key}-${item.subgroup}`}
                        className="tr-muted mt-2 first:mt-0.5 px-2.5 pb-0.5 text-[11px] font-semibold uppercase tracking-wide"
                      >
                        {item.subgroupLabel}
                      </p>
                    ) : null}
                    {renderNavItemButton(item, closeMobile)}
                  </React.Fragment>
                );
              })}
            </div>
          ) : null}
        </div>
      );
    });
  };

  const renderHeaderUtilityControls = () => (
    <div
      className={cn(
        "order-2 ml-auto flex items-center justify-end gap-1 sm:gap-2 md:order-3",
        headerExtra ? "md:ml-2" : "md:ml-auto",
      )}
    >
      {onOpenCommandPalette ? (
        <Button
          variant="secondary"
          size="sm"
          data-testid="cmdk-trigger"
          aria-label={labels?.commandPaletteButton ?? "Search and commands"}
          onClick={onOpenCommandPalette}
          className="min-h-[44px] min-w-[44px] gap-1.5 px-2.5 sm:min-h-[38px] sm:min-w-[38px]"
        >
          <Search className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
          <span className="hidden lg:inline text-xs">
            {labels?.commandPaletteButton ?? "Search"}
          </span>
          <kbd className="hidden sm:inline-flex items-center rounded border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-1.5 py-0.5 text-[10px] font-medium tr-muted">
            {labels?.commandPaletteShortcut ?? "⌘K"}
          </kbd>
        </Button>
      ) : null}

      {onLocaleChange && !hideHeaderLocaleToggle ? (
        <Select
          value={locale}
          onValueChange={(val) => {
            void onLocaleChange(val as UiLocaleId);
          }}
        >
          <SelectTrigger
            data-testid="header-locale-toggle"
            aria-label={labels?.languageToggle ?? "Switch language"}
            className="min-h-[44px] min-w-[44px] w-auto gap-0.5 px-2 py-1 text-xs font-semibold sm:min-h-[38px] sm:gap-1.5 sm:px-2.5"
          >
            <span className="inline-flex items-center gap-1">
              <Globe className="hidden h-3.5 w-3.5 shrink-0 sm:inline-block" aria-hidden="true" />
              <span className="uppercase">{locale}</span>
            </span>
          </SelectTrigger>
          <SelectContent align="end" data-testid="header-locale-menu">
            <SelectGroup>
              {UI_LOCALE_OPTIONS.map((opt) => (
                <SelectItem
                  key={opt.id}
                  value={opt.id}
                  data-testid={`header-locale-option-${opt.id}`}
                >
                  {formatUiLocaleOptionText(opt, true)}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      ) : null}

      <Dialog
        open={appearanceOpen}
        onOpenChange={handleAppearanceOpenChange}
      >
        <DialogTrigger asChild>
          <Button
            variant="secondary"
            size="sm"
            data-testid="appearance-trigger"
            aria-label={labels?.appearanceButton ?? "Appearance"}
            className="min-h-[44px] min-w-[44px] px-2.5 sm:min-h-[38px] sm:min-w-[38px] sm:px-3"
          >
            <Palette className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">
              {labels?.appearanceButton ?? "Appearance"}
            </span>
          </Button>
        </DialogTrigger>
        <DialogContent
          data-testid="appearance-dialog"
          closeLabel={labels?.close ?? "Close"}
        >
          <DialogHeader>
            <DialogTitle>
              {labels?.appearanceTitle ?? "Theme & Appearance"}
            </DialogTitle>
            <DialogDescription>
              {labels?.appearanceDescription ??
                "Choose a visual theme, color mode, and navigation layout."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-5">
            {appearanceError ? (
              <div
                role="alert"
                aria-live="assertive"
                data-testid="appearance-save-error"
                className="flex items-start gap-2.5 rounded-lg border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
              >
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{appearanceError}</span>
              </div>
            ) : null}

            {onLocaleChange || onAppearanceSave ? (
              <div>
                <label
                  htmlFor="tr-appearance-locale-select"
                  className="mb-2 block text-[13px] font-medium tr-muted"
                >
                  {labels?.languageToggle ?? "Switch language"}
                </label>
                <select
                  id="tr-appearance-locale-select"
                  data-testid="appearance-locale-select"
                  value={draftLocale}
                  onChange={(e) => {
                    updateDraft({ locale: e.target.value as UiLocaleId });
                  }}
                  className="tr-select-trigger w-full text-xs font-semibold"
                >
                  {UI_LOCALE_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {formatUiLocaleOptionText(opt, true)}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <div>
              <p className="mb-2 text-[13px] font-medium tr-muted">
                {labels?.themeSection ?? "Theme"}
              </p>
              <RadioGroup
                value={draftTheme}
                onValueChange={(val) =>
                  updateDraft({ theme: val as UiThemeId })
                }
                aria-label={labels?.themeSection ?? "Theme"}
                className="grid grid-cols-2 gap-2 sm:grid-cols-3"
              >
                {UI_THEME_IDS.map((id) => (
                  <RadioGroupItem
                    key={id}
                    value={id}
                    data-testid={`appearance-theme-${id}`}
                    onMouseDown={(e) => {
                      lastPointerEventRef.current = e.nativeEvent;
                    }}
                    className="flex items-center gap-2.5 p-2.5 text-xs font-semibold"
                  >
                    <span
                      className={cn(
                        "h-4 w-4 shrink-0 rounded-full",
                        `tr-swatch-${id}`,
                      )}
                      aria-hidden="true"
                    />
                    <span className="truncate">{themeLabels[id]}</span>
                  </RadioGroupItem>
                ))}
              </RadioGroup>
            </div>

            <div>
              <p className="mb-2 text-[13px] font-medium tr-muted">
                {labels?.modeSection ?? "Color mode"}
              </p>
              <RadioGroup
                value={draftMode}
                onValueChange={(val) =>
                  updateDraft({ colorMode: val as UiColorMode })
                }
                aria-label={labels?.modeSection ?? "Color mode"}
                className="grid grid-cols-3 gap-2"
              >
                {UI_COLOR_MODES.map((mode) => (
                  <RadioGroupItem
                    key={mode}
                    value={mode}
                    data-testid={`appearance-mode-${mode}`}
                    onMouseDown={(e) => {
                      lastPointerEventRef.current = e.nativeEvent;
                    }}
                    className="flex items-center justify-center gap-1.5 p-2.5 text-xs font-semibold"
                  >
                    {mode === "light" ? (
                      <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : mode === "dark" ? (
                      <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Monitor
                        className="h-3.5 w-3.5"
                        aria-hidden="true"
                      />
                    )}
                    <span>{modeLabels[mode]}</span>
                  </RadioGroupItem>
                ))}
              </RadioGroup>
            </div>

            <div>
              <p className="mb-2 text-[13px] font-medium tr-muted">
                {labels?.layoutSection ?? "Navigation layout"}
              </p>
              <RadioGroup
                value={draftLayout}
                onValueChange={(val) =>
                  updateDraft({ layout: val as UiLayoutVariant })
                }
                aria-label={labels?.layoutSection ?? "Navigation layout"}
                className="grid grid-cols-2 gap-2"
              >
                {UI_LAYOUT_VARIANTS.map((variant) => (
                  <RadioGroupItem
                    key={variant}
                    value={variant}
                    data-testid={`appearance-layout-${variant}`}
                    className="flex items-center justify-center gap-2 p-2.5 text-xs font-semibold"
                  >
                    {variant === "sidebar" ? (
                      <LayoutPanelLeft
                        className="h-4 w-4"
                        aria-hidden="true"
                      />
                    ) : (
                      <PanelTop
                        className="h-4 w-4"
                        aria-hidden="true"
                      />
                    )}
                    <span>{layoutLabels[variant]}</span>
                  </RadioGroupItem>
                ))}
              </RadioGroup>
            </div>

            <div>
              <p className="mb-2 text-[13px] font-medium tr-muted">
                {labels?.motionSection ?? "Animations"}
              </p>
              <RadioGroup
                value={draftMotion}
                onValueChange={(val) =>
                  updateDraft({ motionMode: val as UiMotionMode })
                }
                aria-label={labels?.motionSection ?? "Animations"}
                className="grid grid-cols-3 gap-2"
              >
                {UI_MOTION_MODES.map((m) => (
                  <RadioGroupItem
                    key={m}
                    value={m}
                    data-testid={`appearance-motion-${m}`}
                    className="flex items-center justify-center gap-1.5 p-2.5 text-xs font-semibold"
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{motionLabels[m]}</span>
                  </RadioGroupItem>
                ))}
              </RadioGroup>
            </div>
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button
                variant="secondary"
                size="sm"
                data-testid="appearance-cancel"
              >
                {labels?.cancel ?? "Cancel"}
              </Button>
            </DialogClose>
            <Button
              variant="primary"
              size="sm"
              data-testid="appearance-save"
              disabled={savingAppearance}
              onClick={handleSaveAppearance}
            >
              {savingAppearance
                ? (labels?.savingAppearance ?? "Saving…")
                : (labels?.saveAppearance ?? "Save appearance")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {mobileHeaderExtra ? (
        <div className="md:hidden">{mobileHeaderExtra}</div>
      ) : null}

      {userSummary ? (
        <div className="hidden text-right lg:block">
          <p className="text-xs font-semibold leading-tight">
            {userSummary.name}
          </p>
          <p className="tr-muted text-xs leading-tight">
            {userSummary.email}
          </p>
        </div>
      ) : null}

      {onSignOut ? (
        <Button
          variant="secondary"
          size="sm"
          data-testid="signout-btn"
          aria-label={labels?.signOut ?? "Sign out"}
          className="min-h-[44px] min-w-[44px] px-2.5 sm:min-h-[38px] sm:min-w-[38px] sm:px-3"
          onClick={() => {
            void onSignOut();
          }}
        >
          <LogOut className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">
            {labels?.signOut ?? "Sign out"}
          </span>
        </Button>
      ) : null}
    </div>
  );

  const renderNavModeToggle = () =>
    navMode && onNavModeChange ? (
      <button
        type="button"
        data-testid="nav-mode-toggle"
        onClick={() => {
          void onNavModeChange(navMode === "simple" ? "full" : "simple");
        }}
        className="tr-nav-item w-full text-left text-xs"
        title={labels?.navModeSwitchLabel ?? "Switch navigation mode"}
      >
        <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">
          {navMode === "simple"
            ? (labels?.navModeFull ?? "Full mode")
            : (labels?.navModeSimple ?? "Simple mode")}
        </span>
      </button>
    ) : null;

  const hasMobileDock = Boolean(mobileDockSlots && mobileDockSlots.length > 0);

  return (
    <div
      className="tr-shell"
      data-layout={effectiveLayout}
      data-nav-mode={navMode ?? "full"}
      data-testid="app-shell"
    >
      <a href="#tresorium-main" className="tr-skip-link">
        {labels?.skipToContent ?? "Skip to main content"}
      </a>

      <div className="flex min-h-dvh w-full min-w-0">
        {effectiveLayout === "sidebar" && isDesktop ? (
          <aside className="tr-shell-sidebar flex shrink-0 flex-col p-3.5">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-hidden">
              <div className="flex min-w-0 shrink-0 items-center gap-2.5 px-1.5 pt-1">
                <BrandMark size={34} />
                <div className="min-w-0">
                  <p className="tr-heading truncate text-sm font-extrabold leading-tight">
                    {brandTitle}
                  </p>
                  {brandSubtitle ? (
                    <p className="tr-muted truncate text-xs leading-tight">
                      {brandSubtitle}
                    </p>
                  ) : null}
                </div>
              </div>

              <nav
                aria-label={labels?.navigationLabel ?? "Primary navigation"}
                className="flex min-h-0 flex-1 flex-col overflow-y-auto"
              >
                {renderNavButtons(false)}
              </nav>
            </div>

            <div className="mt-3 shrink-0 space-y-2 border-t border-[var(--tr-border)] pt-3">
              {renderNavModeToggle()}
              {sidebarFooter}
            </div>
          </aside>
        ) : null}

        <div className="flex min-w-0 flex-1 flex-col">
          {mobileMenuOpen && !isDesktop ? (
            <div
              data-testid="mobile-nav-backdrop"
              aria-hidden="true"
              onClick={() => setMobileMenuOpen(false)}
              className="tr-mobile-nav-backdrop md:hidden"
            />
          ) : null}

          <header
            className="tr-shell-header"
            data-mobile-menu-open={mobileMenuOpen && !isDesktop ? "true" : undefined}
          >
            <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-2.5 py-1.5 sm:px-6 sm:py-2.5">
              <div className="order-1 flex min-w-0 items-center gap-1.5 sm:gap-2">
                <button
                  ref={mobileMenuTriggerRef}
                  type="button"
                  aria-label={labels?.menuLabel ?? "Toggle navigation menu"}
                  aria-expanded={mobileMenuOpen}
                  aria-controls="tr-mobile-nav-drawer"
                  onClick={() => setMobileMenuOpen((v) => !v)}
                  data-testid="mobile-menu-toggle"
                  className="tr-btn tr-btn-ghost tr-btn-sm min-h-[44px] min-w-[44px] md:hidden px-2"
                >
                  {mobileMenuOpen ? (
                    <X className="h-5 w-5" aria-hidden="true" />
                  ) : (
                    <Menu className="h-5 w-5" aria-hidden="true" />
                  )}
                </button>

                <div
                  className={cn(
                    "flex min-w-0 items-center gap-2",
                    effectiveLayout === "sidebar" && "md:hidden",
                  )}
                >
                  <BrandMark size={28} />
                  <div className="hidden min-w-0 sm:block">
                    <p className="tr-heading truncate text-xs font-extrabold leading-tight sm:text-sm">
                      {brandTitle}
                    </p>
                    {brandSubtitle ? (
                      <p className="tr-muted hidden truncate text-xs sm:block">
                        {brandSubtitle}
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>

              {effectiveLayout === "top-nav" && isDesktop ? (
                <nav
                  aria-label={labels?.navigationLabel ?? "Primary navigation"}
                  className="flex min-w-0 max-w-full flex-wrap items-center gap-1"
                >
                  {navItems.map((item) => {
                    const isActive = item.id === activeNavId;
                    const inner = (
                      <>
                        {item.icon ? (
                          <span className="shrink-0">{item.icon}</span>
                        ) : null}
                        <span className="truncate max-w-[140px]">{item.label}</span>
                      </>
                    );
                    if (item.href) {
                      return (
                        <a
                          key={item.id}
                          href={item.href}
                          title={item.label}
                          data-testid={item.testId}
                          aria-current={isActive ? "page" : undefined}
                          onClick={(event) => {
                            if (isPlainLeftClick(event)) {
                              event.preventDefault();
                              onNavigate(item.id);
                            }
                          }}
                          onMouseEnter={() => onNavPrefetch?.(item.id)}
                          onFocus={() => onNavPrefetch?.(item.id)}
                          className="tr-nav-item shrink-0 py-1.5 px-3 no-underline"
                        >
                          {inner}
                        </a>
                      );
                    }
                    return (
                      <button
                        key={item.id}
                        type="button"
                        title={item.label}
                        data-testid={item.testId}
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => onNavigate(item.id)}
                        onMouseEnter={() => onNavPrefetch?.(item.id)}
                        onFocus={() => onNavPrefetch?.(item.id)}
                        className="tr-nav-item shrink-0 py-1.5 px-3"
                      >
                        {inner}
                      </button>
                    );
                  })}
                </nav>
              ) : null}

              {headerExtra ? (
                <div className="order-3 flex w-full items-center justify-between gap-1.5 md:order-2 md:ml-auto md:w-auto md:justify-end">
                  {headerExtra}
                </div>
              ) : null}

              {renderHeaderUtilityControls()}
            </div>
          </header>

          {mobileMenuOpen && !isDesktop ? (
            <div
              id="tr-mobile-nav-drawer"
              ref={mobileDrawerRef}
              role="dialog"
              aria-modal="true"
              aria-label={labels?.navigationLabel ?? "Primary navigation"}
              data-testid="mobile-nav-drawer"
              className="tr-mobile-nav-drawer md:hidden"
            >
              <div className="flex shrink-0 flex-col items-center border-b border-[var(--tr-border)] px-4 pt-2.5 pb-2.5">
                <span
                  aria-hidden="true"
                  className="mb-2 h-1 w-10 rounded-full bg-[var(--tr-border-strong)] opacity-60"
                />
                <div className="flex w-full items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <BrandMark size={26} />
                    <span className="tr-heading truncate text-sm font-extrabold">
                      {brandTitle}
                    </span>
                  </div>
                  <button
                    ref={mobileCloseBtnRef}
                    type="button"
                    aria-label={labels?.close ?? "Close"}
                    data-testid="mobile-nav-close"
                    onClick={() => setMobileMenuOpen(false)}
                    className="tr-btn tr-btn-ghost tr-btn-sm min-h-[44px] min-w-[44px] px-2"
                  >
                    <X className="h-5 w-5" aria-hidden="true" />
                  </button>
                </div>
              </div>
              <nav
                aria-label={labels?.navigationLabel ?? "Primary navigation"}
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3"
              >
                <div className="flex flex-col gap-1">
                  {renderNavButtons(true)}
                </div>
              </nav>
              <div className="shrink-0 border-t border-[var(--tr-border)] px-3 py-2.5">
                {renderNavModeToggle()}
              </div>
            </div>
          ) : null}

          <main
            id="tresorium-main"
            className={cn(
              "min-w-0 flex-1 px-3 py-5 sm:px-6 sm:py-7",
              hasMobileDock && "pb-24 md:pb-8",
            )}
          >
            <div className="mx-auto w-full max-w-7xl min-w-0">{children}</div>
          </main>
        </div>
      </div>

      {hasMobileDock && !isDesktop ? (
        <nav
          aria-label={labels?.navigationLabel ?? "Mobile navigation"}
          data-testid="mobile-bottom-dock"
          className="tr-dock md:hidden"
        >
          <div className="mx-auto grid max-w-lg grid-cols-5 items-end px-2 py-1.5">
            {mobileDockSlots!.map((slot) =>
              slot.isFab ? (
                <div key={slot.id} className="flex flex-col items-center">
                  <button
                    type="button"
                    data-testid={slot.testId}
                    aria-label={slot.label}
                    onClick={slot.onClick}
                    className="tr-dock-fab"
                  >
                    <Plus className="h-6 w-6" aria-hidden="true" />
                  </button>
                </div>
              ) : slot.href ? (
                <a
                  key={slot.id}
                  href={slot.href}
                  title={slot.label}
                  data-testid={slot.testId}
                  aria-current={slot.active ? "page" : undefined}
                  onClick={(event) => {
                    if (isPlainLeftClick(event)) {
                      event.preventDefault();
                      slot.onClick();
                    }
                  }}
                  className={cn(
                    "relative flex min-h-[44px] min-w-[44px] flex-col items-center justify-center gap-0.5 rounded-[var(--tr-radius-sm)] px-1 py-1.5 text-[11px] font-medium no-underline transition",
                    slot.active
                      ? "text-[var(--tr-accent-soft-fg)] font-semibold"
                      : "text-[var(--tr-fg-muted)]",
                  )}
                >
                  <span className="shrink-0">{slot.icon}</span>
                  <span className="max-w-full truncate">{slot.label}</span>
                </a>
              ) : (
                <button
                  key={slot.id}
                  type="button"
                  title={slot.label}
                  data-testid={slot.testId}
                  aria-current={slot.active ? "page" : undefined}
                  onClick={slot.onClick}
                  className={cn(
                    "relative flex min-h-[44px] min-w-[44px] flex-col items-center justify-center gap-0.5 rounded-[var(--tr-radius-sm)] px-1 py-1.5 text-[11px] font-medium transition",
                    slot.active
                      ? "text-[var(--tr-accent-soft-fg)] font-semibold"
                      : "text-[var(--tr-fg-muted)]",
                  )}
                >
                  <span className="shrink-0">{slot.icon}</span>
                  <span className="max-w-full truncate">{slot.label}</span>
                </button>
              ),
            )}
          </div>
        </nav>
      ) : null}

      {mobileQuickActions && mobileQuickActions.length > 0 ? (
        <Dialog open={quickSheetOpen} onOpenChange={setQuickSheetOpen}>
          <DialogContent
            data-testid="mobile-quick-sheet"
            closeLabel={labels?.close ?? "Close"}
          >
            <DialogHeader>
              <DialogTitle>
                {labels?.quickAddTitle ?? "Quick actions"}
              </DialogTitle>
              {labels?.quickAddDescription ? (
                <DialogDescription>{labels.quickAddDescription}</DialogDescription>
              ) : null}
            </DialogHeader>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {mobileQuickActions.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  data-testid={act.testId}
                  onClick={() => {
                    setQuickSheetOpen(false);
                    act.onSelect();
                  }}
                  className="tr-option-tile flex items-center gap-3 p-3"
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                    {act.icon}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-[var(--tr-fg)]">
                      {act.label}
                    </p>
                    {act.description ? (
                      <p className="tr-muted truncate text-xs">
                        {act.description}
                      </p>
                    ) : null}
                  </div>
                </button>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
