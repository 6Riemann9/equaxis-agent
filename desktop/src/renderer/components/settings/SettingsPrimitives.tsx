import React, { useRef } from "react";
import { useSpringIndicator } from "../../lib/spring";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  EquaxisSelect,
  type SelectOptionGroup,
  type SelectOptionItem
} from "../ui/EquaxisSelect";

export const SettingSection: React.FC<{
  id?: string;
  title: string;
  description?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}> = ({ id, title, description, action, children }) => (
  <section id={id} className="space-y-2.5">
    <div className="flex flex-wrap items-end justify-between gap-2 px-0.5">
      <div className="min-w-0 flex-1">
        <h3 className="text-[16px] leading-6 font-semibold text-[var(--text-primary)]">
          {title}
        </h3>
        {description && (
          <p className="mt-0.5 break-words text-[13px] leading-5 text-[var(--text-secondary)]">
            {description}
          </p>
        )}
      </div>
      {action}
    </div>
    <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl bg-[var(--bg-surface)] ring-1 ring-[var(--border-subtle)]">
      {children}
    </div>
  </section>
);

export const SettingRow: React.FC<{
  id?: string;
  title: string;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  indented?: boolean;
  highlighted?: boolean;
  control: React.ReactNode;
}> = ({ id, title, description, icon, indented = false, highlighted = false, control }) => (
  <div
    id={id}
    className={`flex flex-wrap items-center justify-between gap-2.5 px-4.5 py-3.5 transition-colors hover:bg-[var(--bg-hover)]/45 ${
      indented ? "pl-10" : ""
    } ${highlighted ? "bg-[var(--accent-soft)]/45 ring-1 ring-inset ring-[var(--accent-primary)]/40" : ""}`}
  >
    <div className="flex min-w-0 flex-[1_1_192px] items-start gap-2.5">
      {icon && <span className="mt-0.5 shrink-0 text-[var(--text-secondary)]">{icon}</span>}
      <div className="min-w-0 flex-1">
        <div className="break-words text-[14px] leading-5 font-medium text-[var(--text-primary)]">{title}</div>
        {description && (
          <div className="mt-0.5 break-words text-[13px] leading-5 text-[var(--text-secondary)]">
            {description}
          </div>
        )}
      </div>
    </div>
    <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center justify-end gap-2 @[600px]:max-w-[68%]">{control}</div>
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
    className={`relative inline-flex h-[22px] w-10 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-surface)] disabled:cursor-not-allowed disabled:opacity-45 ${
      checked
        ? "bg-[var(--accent-primary)]"
        : "bg-[var(--border-strong)]/90 hover:bg-[var(--text-muted)]/60"
    }`}
  >
    <span
      className={`pointer-events-none inline-block h-[18px] w-[18px] rounded-full shadow-xs transition-transform duration-200 ${
        checked
          ? "translate-x-[20px] bg-[var(--accent-ink)]"
          : "translate-x-[2px] bg-[var(--bg-elevated)] dark:bg-[#ECE9E2]"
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
      className="relative inline-flex max-w-full overflow-x-auto rounded-lg bg-[var(--bg-input)] p-[3px] ring-1 ring-inset ring-[var(--border-strong)]"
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
            aria-pressed={active}
            type="button"
            data-seg-val={opt.value}
            disabled={disabled}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`relative z-10 inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[13px] font-medium transition-colors active:scale-[0.97] disabled:opacity-50 ${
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

export type SelectOption<T extends string> = SelectOptionItem<T>;

export function SelectControl<T extends string>({
  value,
  options = [],
  groups = [],
  onChange,
  disabled = false,
  className = "min-w-[178px]",
  ariaLabel,
  placeholder,
  searchable,
  size = "md",
  mono = false,
  dataTestId
}: {
  value: T;
  options?: readonly SelectOption<T>[];
  groups?: readonly SelectOptionGroup<T>[];
  onChange: (next: T) => void;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  placeholder?: string;
  searchable?: boolean;
  size?: "sm" | "md";
  mono?: boolean;
  dataTestId?: string;
}) {
  return (
    <EquaxisSelect<T>
      value={value}
      options={options}
      groups={groups}
      onChange={onChange}
      disabled={disabled}
      className={className}
      ariaLabel={ariaLabel}
      placeholder={placeholder}
      searchable={searchable}
      size={size}
      mono={mono}
      dataTestId={dataTestId}
    />
  );
}
