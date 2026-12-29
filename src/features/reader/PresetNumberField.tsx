import { useEffect, useRef, useState } from 'react';
import { SettingsInput } from '../../app/settings/settingsPrimitives';
import {
  createPresetNumberDraft,
  reducePresetNumberDraft,
  type PresetNumberDraft,
} from './presetNumberDraft';

export function PresetNumberField({
  id,
  ariaLabel,
  value,
  resetKey,
  min,
  max,
  step,
  placeholder,
  hint,
  adjustedLabel,
  normalize,
  onCommit,
}: {
  id?: string;
  ariaLabel?: string;
  value: number | undefined;
  resetKey: string;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  hint: string;
  adjustedLabel: (value: number) => string;
  normalize: (value: number | undefined) => number | undefined;
  onCommit: (value: number | undefined) => void;
}) {
  const [draft, setDraft] = useState<PresetNumberDraft>(() => createPresetNumberDraft(value));
  const [clampNote, setClampNote] = useState('');
  const editingRef = useRef(false);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    editingRef.current = false;
    setDraft(createPresetNumberDraft(valueRef.current));
    setClampNote('');
  }, [resetKey]);

  useEffect(() => {
    if (editingRef.current) return;
    setDraft((current) => reducePresetNumberDraft(current, { type: 'sync', value }).state);
  }, [value]);

  function commit(text: string) {
    const next = reducePresetNumberDraft(
      { text, editing: true },
      { type: 'commit', normalize },
    );
    editingRef.current = false;
    setDraft(next.state);
    const raw = text.trim() ? Number(text) : undefined;
    const adjusted = typeof raw === 'number'
      && Number.isFinite(raw)
      && raw !== next.committed
      && typeof next.committed === 'number';
    setClampNote(adjusted ? adjustedLabel(next.committed as number) : '');
    onCommit(next.committed);
  }

  return (
    <>
      <SettingsInput
        id={id}
        aria-label={ariaLabel}
        type="number"
        min={min}
        max={max}
        step={step}
        value={draft.text}
        placeholder={placeholder}
        onFocus={() => {
          editingRef.current = true;
          setDraft((current) => ({ ...current, editing: true }));
          setClampNote('');
        }}
        onChange={(event) => {
          const text = event.target.value;
          editingRef.current = true;
          setDraft((current) => reducePresetNumberDraft(current, { type: 'change', text }).state);
        }}
        onBlur={(event) => commit(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.currentTarget.blur();
          }
        }}
      />
      <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
        {hint}{clampNote ? ` · ${clampNote}` : ''}
      </span>
    </>
  );
}

export function IntegerPreferenceField({ id, name, value, min, max, step = 1, allowEmpty = false, onCommit, l }: {
  id?: string;
  name: string;
  value: number | undefined;
  min: number;
  max: number;
  step?: number;
  allowEmpty?: boolean;
  onCommit: (value: number | undefined) => void;
  l: (zh: string, en: string) => string;
}) {
  return (
    <PresetNumberField
      id={id}
      resetKey={name}
      min={min}
      max={max}
      step={step}
      value={value}
      hint={l(`范围 ${min}–${max}`, `Range ${min}–${max}`)}
      adjustedLabel={(n) => l(`已调整为 ${n}`, `Adjusted to ${n}`)}
      normalize={(n) => n === undefined
        ? (allowEmpty ? undefined : value)
        : Math.max(min, Math.min(max, Math.round(n / step) * step))}
      onCommit={onCommit}
    />
  );
}
