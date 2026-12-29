import { formatMoney, type UiLocaleId } from "@tresorium/ui";
import { Check, ChevronDown, Search, User, X } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";

export interface HouseholdMemberOption {
  readonly userId: string;
  readonly name: string;
  readonly email: string | null;
  readonly role?: string;
  readonly isCurrentUser?: boolean;
}

export interface TransactionSplitOption {
  readonly id: string;
  readonly position: number;
  readonly categoryId: string;
  readonly amountMinor: string;
  readonly note: string | null;
}

export interface TransactionPickerOption {
  readonly id: string;
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly splits?: readonly TransactionSplitOption[];
}

interface CategoryLabelOption {
  readonly id: string;
  readonly name: string;
}

const INPUT_CLASS =
  "min-h-[38px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-xs text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function getInitials(label: string): string {
  const parts = label.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

export function getMemberDisplayName(
  member: HouseholdMemberOption | undefined | null,
  fallback: string,
): string {
  if (!member) return fallback;
  const trimmedName = member.name.trim();
  if (trimmedName.length > 0) return trimmedName;
  const trimmedEmail = member.email?.trim() ?? "";
  if (trimmedEmail.length > 0) return trimmedEmail;
  return fallback;
}

export function useHouseholdMembers(enabled = true): {
  readonly members: readonly HouseholdMemberOption[];
  readonly memberMap: ReadonlyMap<string, HouseholdMemberOption>;
  readonly loading: boolean;
} {
  const [members, setMembers] = React.useState<readonly HouseholdMemberOption[]>(
    [],
  );
  const [loading, setLoading] = React.useState(false);

  React.useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    void fetch("/api/v1/household/members", {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as {
          members?: readonly HouseholdMemberOption[];
        };
        if (!controller.signal.aborted && Array.isArray(json.members)) {
          setMembers(json.members);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [enabled]);

  const memberMap = React.useMemo(() => {
    const map = new Map<string, HouseholdMemberOption>();
    for (const m of members) {
      map.set(m.userId, m);
    }
    return map;
  }, [members]);

  return { members, memberMap, loading };
}

function formatTxAmount(
  amountMinor: string,
  currency: string,
  fmtLocale: string,
): string {
  try {
    return formatMoney({ minor: BigInt(amountMinor), currency }, fmtLocale);
  } catch {
    return `${amountMinor} ${currency}`;
  }
}

function formatTxPrimaryLabel(
  tx: TransactionPickerOption,
  fallback: string,
): string {
  const payee = tx.payee.trim();
  const title = tx.title.trim();
  if (payee && title && payee.toLowerCase() !== title.toLowerCase()) {
    return `${payee} — ${title}`;
  }
  return payee || title || fallback;
}

export interface TransactionPickerProps {
  readonly value: string;
  readonly onChange: (
    transactionId: string,
    tx?: TransactionPickerOption | null,
  ) => void;
  readonly view?: "mine" | "ours" | "all";
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly testId?: string;
  readonly disabled?: boolean;
}

export function TransactionPicker({
  value,
  onChange,
  view = "all",
  placeholder,
  ariaLabel,
  className,
  testId,
  disabled = false,
}: TransactionPickerProps): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const fmtLocale = getFormattingLocale(i18n.language as UiLocaleId);
  const listboxId = React.useId();
  const containerRef = React.useRef<HTMLDivElement | null>(null);

  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [options, setOptions] = React.useState<
    readonly TransactionPickerOption[]
  >([]);
  const [selectedTx, setSelectedTx] =
    React.useState<TransactionPickerOption | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [activeIndex, setActiveIndex] = React.useState(0);

  // Close on outside click
  React.useEffect(() => {
    if (!open) return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(ev.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [open]);

  // Fetch matching transactions when opened or query changes
  React.useEffect(() => {
    if (!open || disabled) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoading(true);
      const qs = new URLSearchParams({ view, limit: "30" });
      if (query.trim().length > 0) {
        qs.set("q", query.trim());
      }
      void fetch(`/api/v1/transactions?${qs.toString()}`, {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
      })
        .then(async (res) => {
          if (!res.ok) return;
          const json = (await res.json()) as {
            transactions?: readonly TransactionPickerOption[];
          };
          if (!controller.signal.aborted && Array.isArray(json.transactions)) {
            setOptions(json.transactions);
            setActiveIndex(0);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, query.trim().length > 0 ? 160 : 0);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, view, disabled]);

  // Resolve pre-filled value into human label
  React.useEffect(() => {
    if (!value) {
      setSelectedTx(null);
      return;
    }
    if (selectedTx?.id === value) return;
    const matchInList = options.find((o) => o.id === value);
    if (matchInList) {
      setSelectedTx(matchInList);
      return;
    }
    const controller = new AbortController();
    const qs = new URLSearchParams({ view, id: value, limit: "1" });
    void fetch(`/api/v1/transactions?${qs.toString()}`, {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as {
          transactions?: readonly TransactionPickerOption[];
        };
        const found = json.transactions?.[0] ?? null;
        if (!controller.signal.aborted && found) {
          setSelectedTx(found);
        }
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, [value, view, options, selectedTx?.id]);

  const fallbackLabel = t("pickers.transactionUntitled", {
    defaultValue: "Transaction",
  });

  const resolvedSummary = selectedTx
    ? `${formatTxPrimaryLabel(selectedTx, fallbackLabel)} · ${selectedTx.bookedOn} · ${formatTxAmount(selectedTx.amountMinor, selectedTx.currency, fmtLocale)}`
    : value
      ? t("pickers.transactionSelected", {
          defaultValue: "Selected transaction",
        })
      : "";

  const selectOption = (tx: TransactionPickerOption) => {
    setSelectedTx(tx);
    setQuery("");
    setOpen(false);
    onChange(tx.id, tx);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) {
      setOpen(true);
      return;
    }
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((idx) =>
        options.length === 0 ? 0 : Math.min(options.length - 1, idx + 1),
      );
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((idx) => Math.max(0, idx - 1));
    } else if (e.key === "Enter" && options[activeIndex]) {
      e.preventDefault();
      selectOption(options[activeIndex]!);
    }
  };

  return (
    <div ref={containerRef} className={`relative ${className ?? ""}`}>
      <div className="relative flex items-center">
        <Search
          className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--tr-fg-subtle)]"
          aria-hidden="true"
        />
        <input
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-label={
            ariaLabel ??
            placeholder ??
            t("pickers.transactionSearchPlaceholder", {
              defaultValue: "Search transaction…",
            })
          }
          disabled={disabled}
          value={open ? query : resolvedSummary}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!open) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            placeholder ??
            t("pickers.transactionSearchPlaceholder", {
              defaultValue: "Search transaction…",
            })
          }
          data-testid={testId}
          className={`${INPUT_CLASS} pl-8 pr-8`}
        />
        {value && !disabled ? (
          <button
            type="button"
            aria-label={t("pickers.clearSelection", {
              defaultValue: "Clear selection",
            })}
            onClick={() => {
              setSelectedTx(null);
              setQuery("");
              onChange("", null);
            }}
            className="absolute right-2 rounded p-0.5 text-[var(--tr-fg-subtle)] hover:text-[var(--tr-fg)]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        ) : (
          <ChevronDown
            className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-[var(--tr-fg-subtle)]"
            aria-hidden="true"
          />
        )}
      </div>

      {open ? (
        <div
          id={listboxId}
          role="listbox"
          className="absolute z-40 mt-1 max-h-60 w-full min-w-[240px] overflow-y-auto rounded-[var(--tr-radius-md)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface)] p-1 shadow-[var(--tr-shadow-md)]"
        >
          {loading ? (
            <p className="px-2.5 py-2 text-xs text-[var(--tr-fg-muted)]">
              {t("common.loading", { defaultValue: "Loading…" })}
            </p>
          ) : options.length === 0 ? (
            <p className="px-2.5 py-2 text-xs text-[var(--tr-fg-muted)]">
              {t("pickers.noTransactionsFound", {
                defaultValue: "No matching transactions",
              })}
            </p>
          ) : (
            options.map((tx, idx) => {
              const isSelected = tx.id === value;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={tx.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectOption(tx);
                  }}
                  onMouseEnter={() => setActiveIndex(idx)}
                  className={`flex w-full items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] px-2.5 py-1.5 text-left text-xs transition ${
                    isActive
                      ? "bg-[var(--tr-accent-soft)] text-[var(--tr-fg)]"
                      : "text-[var(--tr-fg)] hover:bg-[var(--tr-surface-muted)]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">
                      {formatTxPrimaryLabel(tx, fallbackLabel)}
                    </p>
                    <p className="tr-tabular text-[11px] text-[var(--tr-fg-muted)]">
                      {tx.bookedOn}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="tr-tabular font-semibold">
                      {formatTxAmount(tx.amountMinor, tx.currency, fmtLocale)}
                    </span>
                    {isSelected ? (
                      <Check
                        className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                        aria-hidden="true"
                      />
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}

export interface SplitPickerProps {
  readonly transactionId: string;
  readonly splits?: readonly TransactionSplitOption[];
  readonly currency?: string;
  readonly value: string;
  readonly onChange: (splitId: string) => void;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly testId?: string;
  readonly disabled?: boolean;
}

export function SplitPicker({
  transactionId,
  splits: splitsProp,
  currency = "PLN",
  value,
  onChange,
  ariaLabel,
  className,
  testId,
  disabled = false,
}: SplitPickerProps): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const fmtLocale = getFormattingLocale(i18n.language as UiLocaleId);
  const [fetchedSplits, setFetchedSplits] = React.useState<
    readonly TransactionSplitOption[]
  >([]);
  const [fetchedCurrency, setFetchedCurrency] = React.useState<string>(currency);
  const [categoryMap, setCategoryMap] = React.useState<
    ReadonlyMap<string, string>
  >(() => new Map());

  React.useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/v1/categories?view=all", {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as {
          categories?: readonly CategoryLabelOption[];
        };
        if (!controller.signal.aborted && Array.isArray(json.categories)) {
          const map = new Map<string, string>();
          for (const c of json.categories) {
            map.set(c.id, c.name);
          }
          setCategoryMap(map);
        }
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, []);

  React.useEffect(() => {
    if (!transactionId || splitsProp !== undefined) {
      setFetchedSplits([]);
      return;
    }
    const controller = new AbortController();
    const qs = new URLSearchParams({ view: "all", id: transactionId, limit: "1" });
    void fetch(`/api/v1/transactions?${qs.toString()}`, {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as {
          transactions?: readonly TransactionPickerOption[];
        };
        const tx = json.transactions?.[0];
        if (!controller.signal.aborted && tx) {
          setFetchedSplits(tx.splits ?? []);
          setFetchedCurrency(tx.currency || currency);
        }
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, [transactionId, splitsProp, currency]);

  const effectiveSplits = splitsProp ?? fetchedSplits;
  const effectiveCurrency = splitsProp !== undefined ? currency : fetchedCurrency;
  const isDisabled = disabled || !transactionId || effectiveSplits.length === 0;

  return (
    <select
      value={value}
      disabled={isDisabled}
      aria-label={
        ariaLabel ??
        t("pickers.splitSelectLabel", {
          defaultValue: "Select split (optional)",
        })
      }
      data-testid={testId}
      onChange={(e) => onChange(e.target.value)}
      className={`${INPUT_CLASS} ${className ?? ""}`}
    >
      <option value="">
        {!transactionId
          ? t("pickers.splitSelectTransactionFirst", {
              defaultValue: "Select a transaction first",
            })
          : effectiveSplits.length === 0
            ? t("pickers.splitNoneAvailable", {
                defaultValue: "Whole transaction (no splits)",
              })
            : t("pickers.splitWholeTransaction", {
                defaultValue: "Whole transaction (optional split)",
              })}
      </option>
      {effectiveSplits.map((split, idx) => {
        const catName =
          categoryMap.get(split.categoryId) ??
          t("pickers.splitCategoryFallback", { defaultValue: "Split" });
        const amountLabel = formatTxAmount(
          split.amountMinor,
          effectiveCurrency,
          fmtLocale,
        );
        const noteSuffix = split.note?.trim() ? ` — ${split.note.trim()}` : "";
        return (
          <option key={split.id} value={split.id}>
            {`#${split.position || idx + 1} · ${catName} · ${amountLabel}${noteSuffix}`}
          </option>
        );
      })}
    </select>
  );
}

export interface HouseholdMemberPickerProps {
  readonly value: string;
  readonly onChange: (
    userId: string,
    member?: HouseholdMemberOption | null,
  ) => void;
  readonly members?: readonly HouseholdMemberOption[];
  readonly excludeUserIds?: readonly string[];
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly testId?: string;
  readonly disabled?: boolean;
}

export function HouseholdMemberPicker({
  value,
  onChange,
  members: membersProp,
  excludeUserIds,
  placeholder,
  ariaLabel,
  className,
  testId,
  disabled = false,
}: HouseholdMemberPickerProps): React.JSX.Element {
  const { t } = useTranslation();
  const fetched = useHouseholdMembers(membersProp === undefined);
  const allMembers = membersProp ?? fetched.members;
  const listboxId = React.useId();
  const containerRef = React.useRef<HTMLDivElement | null>(null);

  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);

  const excludedSet = React.useMemo(
    () => new Set(excludeUserIds ?? []),
    [excludeUserIds],
  );

  const filteredMembers = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return allMembers.filter((m) => {
      if (excludedSet.has(m.userId)) return false;
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        (m.email?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [allMembers, excludedSet, query]);

  React.useEffect(() => {
    if (!open) return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(ev.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [open]);

  const fallbackMemberLabel = t("pickers.householdMember", {
    defaultValue: "Household member",
  });
  const selectedMember = allMembers.find((m) => m.userId === value) ?? null;
  const selectedDisplay = selectedMember
    ? getMemberDisplayName(selectedMember, fallbackMemberLabel)
    : value
      ? fallbackMemberLabel
      : "";

  const selectMember = (m: HouseholdMemberOption) => {
    setQuery("");
    setOpen(false);
    onChange(m.userId, m);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) {
      setOpen(true);
      return;
    }
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((idx) =>
        filteredMembers.length === 0
          ? 0
          : Math.min(filteredMembers.length - 1, idx + 1),
      );
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((idx) => Math.max(0, idx - 1));
    } else if (e.key === "Enter" && filteredMembers[activeIndex]) {
      e.preventDefault();
      selectMember(filteredMembers[activeIndex]!);
    }
  };

  return (
    <div ref={containerRef} className={`relative ${className ?? ""}`}>
      <div className="relative flex items-center">
        <User
          className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--tr-fg-subtle)]"
          aria-hidden="true"
        />
        <input
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-label={
            ariaLabel ??
            placeholder ??
            t("pickers.memberSearchPlaceholder", {
              defaultValue: "Select household member…",
            })
          }
          disabled={disabled}
          value={open ? query : selectedDisplay}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
            if (!open) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            placeholder ??
            t("pickers.memberSearchPlaceholder", {
              defaultValue: "Select household member…",
            })
          }
          data-testid={testId}
          className={`${INPUT_CLASS} pl-8 pr-8`}
        />
        {value && !disabled ? (
          <button
            type="button"
            aria-label={t("pickers.clearSelection", {
              defaultValue: "Clear selection",
            })}
            onClick={() => {
              setQuery("");
              onChange("", null);
            }}
            className="absolute right-2 rounded p-0.5 text-[var(--tr-fg-subtle)] hover:text-[var(--tr-fg)]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        ) : (
          <ChevronDown
            className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-[var(--tr-fg-subtle)]"
            aria-hidden="true"
          />
        )}
      </div>

      {open ? (
        <div
          id={listboxId}
          role="listbox"
          className="absolute z-40 mt-1 max-h-56 w-full min-w-[220px] overflow-y-auto rounded-[var(--tr-radius-md)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface)] p-1 shadow-[var(--tr-shadow-md)]"
        >
          {fetched.loading && membersProp === undefined ? (
            <p className="px-2.5 py-2 text-xs text-[var(--tr-fg-muted)]">
              {t("common.loading", { defaultValue: "Loading…" })}
            </p>
          ) : filteredMembers.length === 0 ? (
            <p className="px-2.5 py-2 text-xs text-[var(--tr-fg-muted)]">
              {t("pickers.noMembersFound", {
                defaultValue: "No matching household members",
              })}
            </p>
          ) : (
            filteredMembers.map((m, idx) => {
              const display = getMemberDisplayName(m, fallbackMemberLabel);
              const isSelected = m.userId === value;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={m.userId}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectMember(m);
                  }}
                  onMouseEnter={() => setActiveIndex(idx)}
                  className={`flex w-full items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] px-2.5 py-1.5 text-left text-xs transition ${
                    isActive
                      ? "bg-[var(--tr-accent-soft)] text-[var(--tr-fg)]"
                      : "text-[var(--tr-fg)] hover:bg-[var(--tr-surface-muted)]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--tr-accent-soft)] text-[10px] font-semibold text-[var(--tr-accent-soft-fg)]"
                    >
                      {getInitials(display)}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate font-medium">{display}</p>
                      {m.email ? (
                        <p className="truncate text-[11px] text-[var(--tr-fg-muted)]">
                          {m.email}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  {isSelected ? (
                    <Check
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}
