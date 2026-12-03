import React, { useRef } from "react";
import { ChevronDown } from "lucide-react";
import { useSpringIndicator } from "../../lib/spring";
import { useDesktopStore } from "../../store/useDesktopStore";

export const SettingSection: React.FC<{
  title: string;
  description?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, description, action, children }) => (
  <section className="space-y-3">
    <div className="flex flex-wrap items-end justify-between gap-2">
      <div>
        <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">{title}</h3>
        {description && (
          <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">{description}</p>
        )}
      </div>
      {action}
    </div>
    <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
      {children}
    </div>
  </section>
);

export const SettingRow: React.FC<{
  title: string;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  indented?: boolean;
  highlighted?: boolean;
  control: React.ReactNode;
}> = ({ title, description, icon, indented = false, highlighted = false, control }) => (
  <div
    className={`flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between ${
      indented ? "pl-9" : ""
    } ${highlighted ? "bg-[var(--accent-soft)]/50 ring-1 ring-inset ring-[var(--accent-primary)]/40" : ""}`}
  >
    <div className="flex min-w-0 flex-1 items-start gap-2.5">
      {icon && <span className="mt-0.5 shrink-0 text-[var(--text-secondary)]">{icon}</span>}
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-[var(--text-primary)]">{title}</div>
        {description && (
          <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
            {description}
          </div>
        )}
      </div>
    </div>
    <div className="flex shrink-0 items-center gap-2 self-end sm:self-center">{control}</div>
  </div>
);

export const ToggleSwitch: React.FC<{
  checked: boolean;
  disabled?: boolean;
  label?: string;
  onChange: (next: boolean) => void;
}> = ({ checked, disabled = false, label, onChange }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative inline-flex h-5.5 w-10 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-45 ${
      checked ? "bg-[var(--accent-primary)]" : "bg-[var(--border-strong)]"
    }`}
  >
    <span
      className={`pointer-events-none inline-block h-4 w-4 rounded-full transition-transform ${
        checked
          ? "translate-x-5 bg-[var(--accent-ink)]"
          : "translate-x-0.5 bg-[var(--bg-surface)]"
      }`}
    />
  </button>
);

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  title?: string;
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  disabled = false
}: {
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (next: T) => void;
  disabled?: boolean;
}) {
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const locale = useDesktopStore((s) => s.locale);
  const containerRef = useRef<HTMLDivElement>(null);
  const pillRef = useSpringIndicator<T>({
    containerRef,
    activeKey: value,
    itemSelector: (val) => `[data-seg-val="${val}"]`,
    axis: "x",
    brandTheme,
    layoutDeps: [locale, options.length]
  });

  return (
    <div
      ref={containerRef}
      className="relative inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-[3px]"
    >
      <div
        ref={pillRef}
        aria-hidden="true"
        className="eq-spring-pill pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-md opacity-0 transition-opacity duration-150"
      />
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            data-seg-val={opt.value}
            disabled={disabled}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`relative z-10 inline-flex items-center justify-center gap-1 rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors active:scale-[0.97] disabled:opacity-50 ${
              active
                ? "font-semibold text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export interface SelectOption<T extends string> {
  value: T;
  label: string;
}

export function SelectControl<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  className = "min-w-[168px]"
}: {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (next: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={`relative ${className}`}>
      <select
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as T)}
        className="h-8 w-full appearance-none rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] pr-8 pl-2.5 text-[12px] font-medium text-[var(--text-primary)] outline-none transition-colors hover:border-[var(--accent-primary)]/60 focus:border-[var(--accent-primary)] disabled:opacity-50"
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute top-2 right-2.5 h-4 w-4 text-[var(--text-muted)]" />
    </div>
  );
}
