import { forwardRef } from 'react';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { useRef } from 'react';
import { useAppLocale, useLocaleText } from '../../i18n/uiLanguage';
import { Button } from '../../ui/button';
import {
  normalizeBatchProgress,
  pickLocaleText,
  type BatchProgressState,
} from '../../features/reader/readerShared';
import type { SettingsSectionDescriptor } from './settingsTypes';
import type {
  InputHTMLAttributes,
  KeyboardEvent,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';

export function SettingsSidebarNav({
  sections,
  activeKey,
  onSelect,
  className,
}: {
  sections: SettingsSectionDescriptor[];
  activeKey: string;
  onSelect: (key: string) => void;
  className?: string;
}) {
  const l = useLocaleText();
  const groups: Array<{ label: string | null; items: SettingsSectionDescriptor[] }> = [];

  for (const section of sections) {
    const groupLabel = section.group ?? null;
    const current = groups[groups.length - 1];
    if (current && current.label === groupLabel) {
      current.items.push(section);
    } else {
      groups.push({ label: groupLabel, items: [section] });
    }
  }

  return (
    <nav
      aria-label={l('设置分区', 'Settings sections')}
      data-wheel-scroll-target
      className={clsx(
        'pq-preferences-section-list min-h-0 flex-1 overflow-y-auto overscroll-y-contain pb-2 pr-1',
        className,
      )}
    >
      <div className="space-y-3.5">
        {groups.map((group, groupIndex) => (
          <div key={group.label ?? `group-${groupIndex}`} className="space-y-0.5">
            {group.label ? (
              <div className="px-2.5 pb-1 pt-0.5 text-[11px] font-semibold tracking-[0.04em] text-[var(--pq-text-faint)]">
                {group.label}
              </div>
            ) : null}
            {group.items.map((section) => {
              const isActive = section.key === activeKey;
              return (
                <button
                  key={section.key}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onSelect(section.key)}
                  className={clsx(
                    'flex w-full items-center gap-2.5 rounded-[var(--pq-radius-sm)] px-2.5 py-2 text-left text-[13px] font-medium transition-colors duration-150',
                    isActive
                      ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)] ring-1 ring-inset ring-[var(--pq-accent-border)]'
                      : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                  )}
                >
                  <span
                    className={clsx(
                      'shrink-0',
                      isActive ? 'text-[var(--pq-accent)]' : 'text-[var(--pq-text-faint)]',
                    )}
                  >
                    {section.icon}
                  </span>
                  <span className="min-w-0 truncate">{section.title}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </nav>
  );
}

export function SettingsSectionHeader({
  title,
  description,
  closeLabel,
  onClose,
}: {
  title?: string;
  description?: string;
  closeLabel: string;
  onClose: () => void;
}) {
  return (
    <header className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-6 py-3.5">
      <div className="min-w-0">
        <h3 className="truncate text-[15px] font-semibold leading-snug text-[var(--pq-text)]">
          {title}
        </h3>
        {description ? (
          <p className="mt-0.5 truncate text-xs leading-5 text-[var(--pq-text-muted)]">
            {description}
          </p>
        ) : null}
      </div>
      <Button
        size="md"
        variant="secondary"
        onClick={onClose}
        className="shrink-0 gap-1.5 px-3 text-xs"
      >
        <X className="h-3.5 w-3.5" strokeWidth={1.9} />
        {closeLabel}
      </Button>
    </header>
  );
}

export function SettingsGroup({
  title,
  description,
  badge,
  action,
  divided = true,
  className,
  children,
}: {
  title: string;
  description?: ReactNode;
  badge?: ReactNode;
  action?: ReactNode;
  divided?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={clsx('space-y-2', className)}>
      <div className="flex flex-wrap items-end justify-between gap-2 px-0.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-[13px] font-semibold tracking-tight text-[var(--pq-text)]">
              {title}
            </h4>
            {badge}
          </div>
          {description ? (
            <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
              {description}
            </div>
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      <div
        className={clsx(
          'rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]',
          divided ? 'divide-y divide-[var(--pq-border-soft)] overflow-hidden' : 'space-y-3.5 p-4',
        )}
      >
        {children}
      </div>
    </section>
  );
}

export function SettingsRow({
  label,
  description,
  htmlFor,
  layout = 'stacked',
  controlClassName,
  className,
  children,
}: {
  label?: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  layout?: 'inline' | 'stacked';
  controlClassName?: string;
  className?: string;
  children: ReactNode;
}) {
  const labelElement = label ? (
    htmlFor ? (
      <label
        htmlFor={htmlFor}
        className="block text-[13px] font-medium leading-5 text-[var(--pq-text)]"
      >
        {label}
      </label>
    ) : (
      <div className="text-[13px] font-medium leading-5 text-[var(--pq-text)]">{label}</div>
    )
  ) : null;

  if (layout === 'inline') {
    return (
      <div
        className={clsx(
          'flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6',
          className,
        )}
      >
        <div className="min-w-0 flex-1">
          {labelElement}
          {description ? (
            <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
              {description}
            </div>
          ) : null}
        </div>
        <div className={clsx('shrink-0 sm:w-56', controlClassName)}>{children}</div>
      </div>
    );
  }

  return (
    <div className={clsx('space-y-2.5 px-4 py-3.5', className)}>
      {labelElement || description ? (
        <div>
          {labelElement}
          {description ? (
            <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
              {description}
            </div>
          ) : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}

export interface SettingsOptionItem<Value extends string> {
  value: Value;
  label: string;
  description?: string;
  disabled?: boolean;
}

export function SettingsOptionGroup<Value extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  columns = 1,
}: {
  ariaLabel: string;
  value: Value;
  options: ReadonlyArray<SettingsOptionItem<Value>>;
  onChange: (value: Value) => void;
  columns?: 1 | 2 | 3;
}) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const enabledIndices = options.reduce<number[]>((indices, option, index) => {
    if (!option.disabled) {
      indices.push(index);
    }
    return indices;
  }, []);
  const selectedIndex = options.findIndex((option) => option.value === value && !option.disabled);
  const rovingIndex = selectedIndex >= 0 ? selectedIndex : (enabledIndices[0] ?? -1);

  const handleOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (enabledIndices.length === 0) return;

    const currentEnabledPosition = enabledIndices.indexOf(currentIndex);
    let nextEnabledPosition: number | null = null;

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextEnabledPosition = currentEnabledPosition < 0
        ? 0
        : (currentEnabledPosition + 1) % enabledIndices.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextEnabledPosition = currentEnabledPosition < 0
        ? enabledIndices.length - 1
        : (currentEnabledPosition - 1 + enabledIndices.length) % enabledIndices.length;
    } else if (event.key === 'Home') {
      nextEnabledPosition = 0;
    } else if (event.key === 'End') {
      nextEnabledPosition = enabledIndices.length - 1;
    }

    if (nextEnabledPosition === null) return;

    event.preventDefault();
    const targetIndex = enabledIndices[nextEnabledPosition];
    const targetOption = options[targetIndex];
    if (!targetOption || targetOption.disabled) return;

    buttonRefs.current[targetIndex]?.focus();
    if (targetOption.value !== value) {
      onChange(targetOption.value);
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={clsx('grid gap-2', columns === 2 && 'sm:grid-cols-2', columns === 3 && 'sm:grid-cols-3')}
    >
      {options.map((option, index) => {
        const selected = value === option.value;
        const disabled = Boolean(option.disabled);
        return (
          <button
            key={option.value}
            ref={(node) => {
              buttonRefs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-disabled={disabled ? 'true' : undefined}
            disabled={disabled}
            tabIndex={disabled ? -1 : index === rovingIndex ? 0 : -1}
            onClick={() => {
              if (!disabled) {
                onChange(option.value);
              }
            }}
            onKeyDown={(event) => handleOptionKeyDown(event, index)}
            className={clsx(
              'flex w-full items-start gap-3 rounded-[var(--pq-radius-sm)] border px-3.5 py-2.5 text-left transition-colors duration-150 disabled:opacity-55',
              selected
                ? 'border-[var(--pq-accent-border-strong)] bg-[var(--pq-accent-soft)]'
                : 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-hover)]',
            )}
          >
            <span
              aria-hidden="true"
              className={clsx(
                'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors',
                selected
                  ? 'border-[var(--pq-accent)] bg-[var(--pq-accent)]'
                  : 'border-[var(--pq-border-strong)] bg-[var(--pq-surface-1)]',
              )}
            >
              {selected ? <span className="h-1.5 w-1.5 rounded-full bg-[var(--pq-surface-1)]" /> : null}
            </span>
            <span className="min-w-0 flex-1">
              <span
                className={clsx(
                  'block text-[13px] font-medium leading-5',
                  selected ? 'text-[var(--pq-accent)]' : 'text-[var(--pq-text)]',
                )}
              >
                {option.label}
              </span>
              {option.description ? (
                <span className="mt-0.5 block text-xs leading-5 text-[var(--pq-text-muted)]">
                  {option.description}
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function ToggleRow({
  title,
  description,
  checked,
  onChange,
  embedded = false,
}: {
  title: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  embedded?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={clsx(
        'flex w-full items-center justify-between gap-4 text-left transition-colors duration-150',
        embedded
          ? 'px-4 py-3.5 hover:bg-[var(--pq-hover)]'
          : 'rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-2.5 hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-hover)]',
      )}
    >
      <span className="min-w-0">
        <span className="block text-[13px] font-medium leading-5 text-[var(--pq-text)]">{title}</span>
        <span className="mt-0.5 block text-xs leading-5 text-[var(--pq-text-muted)]">{description}</span>
      </span>
      <span
        aria-hidden="true"
        className={clsx(
          'relative h-5 w-9 shrink-0 rounded-full transition-colors duration-150',
          checked ? 'bg-[var(--pq-accent)]' : 'bg-[var(--pq-surface-3)]',
        )}
      >
        <span
          className={clsx(
            'absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-150',
            checked ? 'translate-x-4 left-0.5' : 'translate-x-0 left-0.5',
          )}
        />
      </span>
    </button>
  );
}

function ProgressBar({
  value,
  total,
  tone = 'indigo',
}: {
  value: number;
  total: number;
  tone?: 'indigo' | 'emerald';
}) {
  const ratio = total > 0 ? Math.min(100, Math.max(0, (value / total) * 100)) : 0;

  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--pq-surface-3)]">
      <div
        className={clsx(
          'h-full rounded-full transition-all duration-300',
          tone === 'emerald' ? 'bg-[var(--pq-success)]' : 'bg-[var(--pq-accent)]',
        )}
        style={{ width: `${ratio}%` }}
      />
    </div>
  );
}

export function BatchProgressCard({
  title,
  progress,
  tone = 'indigo',
}: {
  title: string;
  progress: BatchProgressState;
  tone?: 'indigo' | 'emerald';
}) {
  const locale = useAppLocale();
  const normalized = normalizeBatchProgress(progress);
  const hasError = Boolean(normalized.lastError);
  const hasCancelled = normalized.cancelled > 0 || normalized.cancelRequested;

  if (!normalized.running && normalized.total === 0 && !hasError && !hasCancelled) {
    return null;
  }

  const statusLabel = normalized.running
    ? normalized.paused
      ? pickLocaleText(locale, '已暂停', 'Paused')
      : normalized.cancelRequested
        ? pickLocaleText(locale, '取消中', 'Cancelling')
        : pickLocaleText(locale, '进行中', 'Running')
    : normalized.cancelRequested || normalized.cancelled > 0
      ? pickLocaleText(locale, '已取消', 'Cancelled')
      : normalized.failed > 0 || hasError
        ? pickLocaleText(locale, '已完成（含错误）', 'Finished with errors')
        : pickLocaleText(locale, '已完成', 'Completed');

  const summaryLine =
    normalized.currentLabel ||
    (!normalized.running && normalized.total > 0
      ? pickLocaleText(
          locale,
          `共 ${normalized.total} 项：成功 ${normalized.succeeded}，跳过 ${normalized.skipped}，失败 ${normalized.failed}${normalized.cancelled > 0 ? `，取消 ${normalized.cancelled}` : ''}`,
          `Total ${normalized.total}: ${normalized.succeeded} succeeded, ${normalized.skipped} skipped, ${normalized.failed} failed${normalized.cancelled > 0 ? `, ${normalized.cancelled} cancelled` : ''}`,
        )
      : '');

  return (
    <div
      data-batch-progress-card
      className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-3"
    >
      <div className="flex items-center justify-between gap-3 text-[13px]">
        <div className="min-w-0 truncate font-medium text-[var(--pq-text)]">{title}</div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-xs text-[var(--pq-text-muted)]">
          <span>{statusLabel}</span>
          {normalized.total > 0 ? (
            <span>
              {normalized.completed}/{normalized.total}
            </span>
          ) : null}
        </div>
      </div>
      {normalized.total > 0 ? (
        <div className="mt-2.5">
          <ProgressBar value={normalized.completed} total={normalized.total} tone={tone} />
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-3 text-xs text-[var(--pq-text-muted)]">
        <span>{pickLocaleText(locale, `成功 ${normalized.succeeded}`, `Succeeded ${normalized.succeeded}`)}</span>
        <span>{pickLocaleText(locale, `跳过 ${normalized.skipped}`, `Skipped ${normalized.skipped}`)}</span>
        <span className={normalized.failed > 0 ? 'font-medium text-[var(--pq-danger)]' : undefined}>
          {pickLocaleText(locale, `失败 ${normalized.failed}`, `Failed ${normalized.failed}`)}
        </span>
        {hasCancelled ? (
          <span>{pickLocaleText(locale, `已取消 ${normalized.cancelled}`, `Cancelled ${normalized.cancelled}`)}</span>
        ) : null}
        {normalized.running && normalized.inFlight > 0 ? (
          <span>{pickLocaleText(locale, `进行中 ${normalized.inFlight}`, `In flight ${normalized.inFlight}`)}</span>
        ) : null}
        {normalized.running && normalized.queued > 0 ? (
          <span>{pickLocaleText(locale, `排队中 ${normalized.queued}`, `Queued ${normalized.queued}`)}</span>
        ) : null}
      </div>
      {summaryLine ? (
        <div className="mt-1.5 truncate text-xs text-[var(--pq-text-muted)]">{summaryLine}</div>
      ) : null}
      {normalized.lastError ? (
        <div
          role="alert"
          data-batch-progress-error
          className="mt-2 break-words rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_30%,transparent)] bg-[var(--pq-surface-1)] px-2.5 py-1.5 text-xs leading-5 text-[var(--pq-danger)]"
        >
          {pickLocaleText(locale, `最近错误：${normalized.lastError}`, `Last error: ${normalized.lastError}`)}
        </div>
      ) : null}
    </div>
  );
}

export function SettingsField({
  label,
  description,
  children,
}: {
  label: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <SettingsGroup title={label} description={description} divided={false}>
      {children}
    </SettingsGroup>
  );
}

export const SettingsInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function SettingsInput(props, ref) {
  return (
    <input
      ref={ref}
      {...props}
      className={clsx(
        'pq-input w-full px-3 py-2 text-[13px]',
        props.className,
      )}
    />
  );
});

export function SettingsSelect(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={clsx(
        'pq-input w-full px-3 py-2 text-[13px]',
        props.className,
      )}
    />
  );
}

export function SettingsTextarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={clsx(
        'pq-input w-full px-3 py-2 text-[13px]',
        props.className,
      )}
    />
  );
}
