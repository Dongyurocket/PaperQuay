import { useEffect, useRef, useState } from 'react';

import { useWheelScrollDelegate } from '../../hooks/useWheelScrollDelegate';
import { Dialog } from '../../ui/dialog';
import { SettingsSectionHeader, SettingsSidebarNav } from '../../app/settings/settingsPrimitives';
import { pickLocaleText, type PreferencesSectionKey } from './readerShared';
import {
  buildReaderPreferencesSections,
  ReaderPreferencesContent,
} from './readerPreferencesContent';
import type { ReaderPreferencesWindowProps } from './readerPreferencesTypes';

export type { ReaderPreferencesWindowProps } from './readerPreferencesTypes';

function normalizePreferencesSection(section: PreferencesSectionKey | undefined): PreferencesSectionKey | undefined {
  return section === 'embedding' ? 'models' : section;
}

export default function ReaderPreferencesWindow({
  open,
  onClose,
  preferredSection,
  settings,
  translatedCount = 0,
  ...contentProps
}: ReaderPreferencesWindowProps) {
  const l = <T,>(zh: T, en: T) => pickLocaleText(settings.uiLanguage, zh, en);
  const sections = buildReaderPreferencesSections(l);
  const [activeSection, setActiveSection] = useState<PreferencesSectionKey>('general');
  const sidebarRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const handleSidebarWheelCapture = useWheelScrollDelegate({ rootRef: sidebarRef, enabled: open });
  const handleContentWheelCapture = useWheelScrollDelegate({ rootRef: contentRef, enabled: open });

  useEffect(() => {
    if (!open) {
      return undefined;
    }

    const normalizedSection = normalizePreferencesSection(preferredSection);

    if (normalizedSection) {
      setActiveSection(normalizedSection);
    }

    // Esc 由 Dialog 统一处理（并区分嵌套层级），这里不再自行监听。
    return undefined;
  }, [open, preferredSection]);

  if (!open) {
    return null;
  }

  const activeSectionMeta = sections.find((section) => section.key === activeSection);

  return (
    <Dialog
      open
      onClose={onClose}
      overlay="strong"
      size="xl"
      labelledBy="pq-preferences-title"
      className="!max-w-[min(1080px,calc(100vw-32px))]"
    >
      <div className="flex h-[min(760px,calc(100vh-32px))] min-h-0 overflow-hidden">
        <aside
          ref={sidebarRef}
          onWheelCapture={handleSidebarWheelCapture}
          className="flex min-h-0 w-56 shrink-0 flex-col border-r border-[var(--pq-border)] bg-[var(--pq-sidebar)] px-3 py-4"
        >
          <div className="shrink-0 px-2.5 pb-3">
            <h2 id="pq-preferences-title" className="text-[15px] font-semibold tracking-tight text-[var(--pq-text)]">
              {l('设置', 'Settings')}
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
              {l('文库、阅读、解析与 AI 模型', 'Library, reading, parsing & AI')}
            </p>
          </div>

          <SettingsSidebarNav
            sections={sections}
            activeKey={activeSection}
            onSelect={(key) => setActiveSection(key as PreferencesSectionKey)}
          />

          <div className="mt-3 flex shrink-0 items-center justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-2 text-xs text-[var(--pq-text-muted)]">
            <span>{l('翻译缓存', 'Translation cache')}</span>
            <span className="font-mono font-medium text-[var(--pq-text)]">
              {l(`${translatedCount} 块`, `${translatedCount} blocks`)}
            </span>
          </div>
        </aside>

        <section
          ref={contentRef}
          onWheelCapture={handleContentWheelCapture}
          className="flex min-w-0 flex-1 flex-col bg-[var(--pq-bg-primary)]"
        >
          <SettingsSectionHeader
            title={activeSectionMeta?.title}
            description={activeSectionMeta?.description}
            closeLabel={l('关闭', 'Close')}
            onClose={onClose}
          />

          <div
            data-wheel-scroll-target
            className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-6 py-5 pb-10"
          >
            <ReaderPreferencesContent
              activeSection={activeSection}
              l={l}
              settings={settings}
              {...contentProps}
            />
          </div>
        </section>
      </div>
    </Dialog>
  );
}
