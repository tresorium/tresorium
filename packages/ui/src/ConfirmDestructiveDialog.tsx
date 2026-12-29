import { AlertTriangle } from "lucide-react";
import * as React from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./Controls.js";

export interface ConfirmDestructiveDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  readonly consequences?: readonly string[];
  readonly confirmLabel: string;
  readonly confirmingLabel?: string;
  readonly cancelLabel: string;
  readonly closeLabel?: string;
  readonly variant?: "danger" | "warn";
  readonly busy?: boolean;
  readonly confirmDisabled?: boolean;
  readonly errorMessage?: string | null;
  readonly secondaryAction?: {
    readonly label: string;
    readonly testId?: string;
    readonly onClick: () => void;
  };
  readonly children?: React.ReactNode;
  readonly testId?: string;
  readonly confirmTestId?: string;
  readonly cancelTestId?: string;
  readonly onConfirm: () => Promise<void> | void;
}

/**
 * Unified accessible confirmation dialog for destructive or high-impact actions.
 * Built on Radix Dialog: handles Escape, backdrop dismissal (blocked while busy),
 * focus trap, focus restoration, and focuses Cancel by default so accidental Enter
 * never triggers a destructive mutation.
 */
export function ConfirmDestructiveDialog({
  open,
  onOpenChange,
  title,
  description,
  consequences,
  confirmLabel,
  confirmingLabel,
  cancelLabel,
  closeLabel,
  variant = "danger",
  busy = false,
  confirmDisabled = false,
  errorMessage,
  secondaryAction,
  children,
  testId = "confirm-destructive-dialog",
  confirmTestId = "confirm-destructive-submit",
  cancelTestId = "confirm-destructive-cancel",
  onConfirm,
}: ConfirmDestructiveDialogProps): React.JSX.Element {
  const cancelBtnRef = React.useRef<HTMLButtonElement | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && busy) return;
    onOpenChange(nextOpen);
  };

  const isWarn = variant === "warn";

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid={testId}
        closeLabel={closeLabel ?? cancelLabel}
        onOpenAutoFocus={(event) => {
          if (!children && cancelBtnRef.current) {
            event.preventDefault();
            cancelBtnRef.current.focus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        className="max-w-md"
      >
        <DialogHeader>
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className={`mt-0.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${
                isWarn
                  ? "bg-[var(--tr-warn-soft)] text-[var(--tr-warn)]"
                  : "bg-[var(--tr-danger-soft)] text-[var(--tr-danger)]"
              }`}
            >
              <AlertTriangle className="h-5 w-5" />
            </span>
            <div className="min-w-0 space-y-1">
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{description}</DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {consequences && consequences.length > 0 ? (
          <ul
            className={`mb-4 list-disc space-y-1.5 rounded-[var(--tr-radius-sm)] border px-4 py-3 pl-8 text-xs leading-relaxed ${
              isWarn
                ? "border-[var(--tr-warn)]/35 bg-[var(--tr-warn-soft)] text-[var(--tr-warn-fg)]"
                : "border-[var(--tr-danger)]/30 bg-[var(--tr-danger-soft)] text-[var(--tr-danger-fg)]"
            }`}
          >
            {consequences.map((line, idx) => (
              <li key={idx}>{line}</li>
            ))}
          </ul>
        ) : null}

        {children ? <div className="mb-4">{children}</div> : null}

        {errorMessage ? (
          <div
            role="alert"
            data-testid={`${testId}-error`}
            className="mb-4 flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] px-3 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-danger)]" aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        <DialogFooter className="flex-wrap gap-2">
          <Button
            ref={cancelBtnRef}
            type="button"
            variant="ghost"
            size="md"
            disabled={busy}
            data-testid={cancelTestId}
            onClick={() => handleOpenChange(false)}
            className="min-h-[44px]"
          >
            {cancelLabel}
          </Button>
          {secondaryAction ? (
            <Button
              type="button"
              variant="secondary"
              size="md"
              disabled={busy}
              data-testid={secondaryAction.testId}
              onClick={secondaryAction.onClick}
              className="min-h-[44px]"
            >
              {secondaryAction.label}
            </Button>
          ) : null}
          <Button
            type="button"
            variant={isWarn ? "primary" : "danger"}
            size="md"
            disabled={busy || confirmDisabled}
            aria-busy={busy}
            data-testid={confirmTestId}
            onClick={() => {
              void onConfirm();
            }}
            className="min-h-[44px]"
          >
            {busy ? (confirmingLabel ?? confirmLabel) : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
