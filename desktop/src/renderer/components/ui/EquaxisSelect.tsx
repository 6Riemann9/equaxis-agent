import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import {
  computeDropdownPlacement,
  filterSelectSections,
  flattenSelectSections,
  normalizeSelectSections,
  stepEnabledOptionIndex,
  type DropdownPlacementResult,
  type SelectOptionGroup,
  type SelectOptionItem
} from "../../lib/select-utils";

export type { SelectOptionGroup, SelectOptionItem };

export interface EquaxisSelectProps<T extends string = string> {
  value: T;
  options?: readonly SelectOptionItem<T>[];
  groups?: readonly SelectOptionGroup<T>[];
  onChange: (next: T) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  menuClassName?: string;
  size?: "sm" | "md";
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  mono?: boolean;
  dataTestId?: string;
}

function isTriggerVisibleInAncestors(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  if (
    rect.bottom <= 0 ||
    rect.top >= window.innerHeight ||
    rect.right <= 0 ||
    rect.left >= window.innerWidth
  ) {
    return false;
  }
  let parent = el.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const style = window.getComputedStyle(parent);
    if (/(hidden|auto|scroll|clip)/.test(`${style.overflow}${style.overflowY}${style.overflowX}`)) {
      const pr = parent.getBoundingClientRect();
      if (
        rect.bottom <= pr.top ||
        rect.top >= pr.bottom ||
        rect.right <= pr.left ||
        rect.left >= pr.right
      ) {
        return false;
      }
    }
    parent = parent.parentElement;
  }
  return true;
}

/**
 * 全站统一主题自适应下拉选单组件：
 * 通过 document.body Portal 与视口防碰撞定位消除裁剪问题，完整支持键盘导航、分组、内联搜索与主题阴影。
 */
export function EquaxisSelect<T extends string>({
  value,
  options = [],
  groups = [],
  onChange,
  disabled = false,
  placeholder = "Select...",
  ariaLabel,
  className = "",
  menuClassName = "",
  size = "md",
  searchable,
  searchPlaceholder = "Filter options...",
  emptyText = "No matching options",
  mono = false,
  dataTestId
}: EquaxisSelectProps<T>) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [placement, setPlacement] = useState<DropdownPlacementResult>({
    top: 0,
    left: 0,
    minWidth: 168,
    maxWidth: 380,
    maxHeight: 296,
    placement: "bottom"
  });

  const sections = useMemo(() => normalizeSelectSections(options, groups), [options, groups]);
  const allFlat = useMemo(() => flattenSelectSections(sections), [sections]);
  const selectedItem = useMemo(
    () => allFlat.find((item) => item.value === value) ?? null,
    [allFlat, value]
  );

  const showSearch = searchable ?? allFlat.length >= 10;
  const visibleSections = useMemo(
    () => filterSelectSections(sections, showSearch ? query : ""),
    [sections, showSearch, query]
  );
  const visibleFlat = useMemo(() => flattenSelectSections(visibleSections), [visibleSections]);

  const updateMenuPosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl || typeof window === "undefined") return;
    const rect = triggerEl.getBoundingClientRect();
    setPlacement(
      computeDropdownPlacement(rect, {
        width: window.innerWidth,
        height: window.innerHeight
      })
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const initialIdx = visibleFlat.findIndex((opt) => opt.value === value && !opt.disabled);
    setActiveIndex(
      initialIdx >= 0 ? initialIdx : stepEnabledOptionIndex(visibleFlat, -1, "first")
    );
  }, [open, updateMenuPosition]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    if (showSearch) {
      const raf = window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [open, showSearch]);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  useEffect(() => {
    if (!open) return;
    const syncOrCloseOnScrollResize = () => {
      const triggerEl = triggerRef.current;
      if (!triggerEl || !isTriggerVisibleInAncestors(triggerEl)) {
        closeMenu();
        return;
      }
      updateMenuPosition();
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) {
        return;
      }
      syncOrCloseOnScrollResize();
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      closeMenu();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        triggerRef.current?.focus({ preventScroll: true });
      }
    };

    window.addEventListener("resize", syncOrCloseOnScrollResize);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("resize", syncOrCloseOnScrollResize);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, updateMenuPosition, closeMenu]);

  useEffect(() => {
    optionRefs.current.length = visibleFlat.length;
    if (!open) return;
    if (visibleFlat.length === 0) {
      if (activeIndex !== -1) setActiveIndex(-1);
      return;
    }
    if (
      activeIndex < 0 ||
      activeIndex >= visibleFlat.length ||
      visibleFlat[activeIndex]?.disabled
    ) {
      const clamped = Math.min(Math.max(0, activeIndex), visibleFlat.length - 1);
      const fallback = !visibleFlat[clamped]?.disabled
        ? clamped
        : stepEnabledOptionIndex(visibleFlat, -1, "first");
      if (fallback !== activeIndex) {
        setActiveIndex(fallback);
      }
    }
  }, [open, visibleFlat, activeIndex]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const commitValue = useCallback(
    (item: SelectOptionItem<T>) => {
      if (item.disabled) return;
      onChange(item.value);
      closeMenu();
      window.requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
    },
    [onChange, closeMenu]
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled || isImeComposingKeyEvent(e)) return;
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setQuery("");
        setOpen(true);
      }
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((idx) => stepEnabledOptionIndex(visibleFlat, idx, 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((idx) => stepEnabledOptionIndex(visibleFlat, idx, -1));
    } else if (e.key === "Home") {
      e.preventDefault();
      setActiveIndex(stepEnabledOptionIndex(visibleFlat, -1, "first"));
    } else if (e.key === "End") {
      e.preventDefault();
      setActiveIndex(stepEnabledOptionIndex(visibleFlat, -1, "last"));
    } else if (e.key === "Enter") {
      const targetItem = visibleFlat[activeIndex];
      if (targetItem && !targetItem.disabled) {
        e.preventDefault();
        commitValue(targetItem);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      triggerRef.current?.focus({ preventScroll: true });
    } else if (e.key === "Tab") {
      const focusInMenu =
        typeof document !== "undefined" &&
        Boolean(menuRef.current && document.activeElement && menuRef.current.contains(document.activeElement));
      if (focusInMenu) {
        triggerRef.current?.focus({ preventScroll: true });
      }
      closeMenu();
    }
  };

  const sizeClass =
    size === "sm"
      ? "h-7 px-2.5 text-[11.5px] rounded-md"
      : "h-8 px-3 text-[12px] rounded-lg";

  let renderFlatCursor = -1;

  const menuPortal =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            data-equaxis-select-portal="true"
            role="listbox"
            tabIndex={-1}
            aria-label={ariaLabel}
            onKeyDown={handleKeyDown}
            className={`fixed z-[120] flex flex-col overflow-hidden rounded-xl bg-[var(--bg-elevated)] p-1 ring-1 ring-[var(--border-strong)] ${menuClassName}`}
            style={{
              top: `${placement.top}px`,
              left: `${placement.left}px`,
              minWidth: `${placement.minWidth}px`,
              maxWidth: `${placement.maxWidth}px`,
              transform: placement.placement === "top" ? "translateY(-100%)" : undefined,
              boxShadow: "var(--shadow-popover)"
            }}
          >
            {showSearch && (
              <div className="mb-1 flex items-center gap-1.5 border-b border-[var(--border-subtle)]/70 px-2 pb-1.5 pt-1">
                <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(e) => {
                    const nextQuery = e.target.value;
                    setQuery(nextQuery);
                    const nextFlat = flattenSelectSections(
                      filterSelectSections(sections, nextQuery)
                    );
                    setActiveIndex(stepEnabledOptionIndex(nextFlat, -1, "first"));
                  }}
                  placeholder={searchPlaceholder}
                  className="h-6 min-w-0 flex-1 bg-transparent text-[11.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear filter"
                    onClick={() => {
                      setQuery("");
                      setActiveIndex(stepEnabledOptionIndex(allFlat, -1, "first"));
                      searchInputRef.current?.focus();
                    }}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}

            <div
              className="overflow-y-auto overscroll-contain"
              style={{ maxHeight: `${placement.maxHeight}px` }}
            >
              {visibleFlat.length === 0 ? (
                <div className="px-3 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                  {emptyText}
                </div>
              ) : (
                visibleSections.map((sec, secIdx) => (
                  <div
                    key={`${sec.groupLabel ?? "flat"}-${secIdx}`}
                    className={secIdx > 0 ? "mt-1 border-t border-[var(--border-subtle)]/55 pt-1" : ""}
                  >
                    {sec.groupLabel && (
                      <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        {sec.groupLabel}
                      </div>
                    )}
                    {sec.options.map((opt) => {
                      renderFlatCursor += 1;
                      const flatIdx = renderFlatCursor;
                      const isSelected = opt.value === value;
                      const isActive = flatIdx === activeIndex;
                      return (
                        <button
                          key={opt.value}
                          ref={(el) => {
                            optionRefs.current[flatIdx] = el;
                          }}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          disabled={opt.disabled}
                          onMouseEnter={() => {
                            if (!opt.disabled) setActiveIndex(flatIdx);
                          }}
                          onClick={() => commitValue(opt)}
                          className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                            opt.disabled
                              ? "cursor-not-allowed opacity-45"
                              : isSelected
                                ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                                : isActive
                                  ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div
                              className={`truncate text-[12px] ${
                                mono ? "font-mono" : ""
                              }`}
                            >
                              {opt.label}
                            </div>
                            {opt.description && (
                              <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
                                {opt.description}
                              </div>
                            )}
                          </div>
                          {isSelected && (
                            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        data-testid={dataTestId}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          if (open) {
            closeMenu();
          } else {
            setQuery("");
            setOpen(true);
          }
        }}
        onKeyDown={handleKeyDown}
        className={`inline-flex min-w-0 max-w-full items-center justify-between gap-2 overflow-hidden border bg-[var(--bg-input)] text-left font-medium text-[var(--text-primary)] outline-none transition-all disabled:cursor-not-allowed disabled:opacity-45 ${sizeClass} ${
          open
            ? "border-[var(--accent-primary)] ring-2 ring-[var(--accent-soft)]"
            : "border-[var(--border-strong)]/85 hover:border-[var(--accent-primary)]/60 hover:bg-[var(--bg-surface)] focus-visible:border-[var(--accent-primary)] focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
        } ${mono ? "font-mono" : ""} ${className}`}
      >
        <span className={`min-w-0 flex-1 truncate ${!selectedItem ? "text-[var(--text-muted)]" : ""}`}>
          {selectedItem ? selectedItem.label : value || placeholder}
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
            open ? "rotate-180 text-[var(--accent-primary)]" : ""
          }`}
        />
      </button>
      {menuPortal}
    </>
  );
}
