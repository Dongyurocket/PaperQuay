import { useCallback, useEffect, useRef, useState } from 'react';

import { useWheelScrollDelegate } from '../../hooks/useWheelScrollDelegate';
import { Dialog } from '../../ui/dialog';
import { patchAppSettingsSecretsAndSync } from '../../app/settings/appSettingsCache';
import { useAppSettingsSecretsSnapshot } from '../../app/settings/useAppSettings';
import { SettingsSectionHeader, SettingsSidebarNav } from '../../app/settings/settingsPrimitives';
import { pickLocaleText } from './readerShared';
import {
  buildReaderPreferencesSections,
  ReaderPreferencesContent,
} from './readerPreferencesContent';
import type {
  PreferencesSectionKey,
  ReaderPreferencesWindowProps,
} from './readerPreferencesTypes';

export type { ReaderPreferencesWindowProps } from './readerPreferencesTypes';

function normalizePreferencesSection(section: PreferencesSectionKey | undefined): PreferencesSectionKey | undefined {
  return section === 'embedding' ? 'models' : section;
}

export default function ReaderPreferencesWindow({
  open,
  onClose,
  preferredSection,
  ...domains
}: ReaderPreferencesWindowProps) {
  const language = domains.settingsState.settings.uiLanguage;
  const l = useCallback(<T,>(zh: T, en: T) => pickLocaleText(language, zh, en), [language]);
  const sections = buildReaderPreferencesSections(l);
  const [activeSection, setActiveSection] = useState<PreferencesSectionKey>('general');
  const sidebarRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const focusDestination = useRef(false);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    if (focusDestination.current) {
      contentRef.current?.focus();
      focusDestination.current = false;
    }
  }, [activeSection]);
  const handleSidebarWheelCapture = useWheelScrollDelegate({ rootRef: sidebarRef, enabled: open });
  const handleContentWheelCapture = useWheelScrollDelegate({ rootRef: contentRef, enabled: open });
  const cachedSecrets = useAppSettingsSecretsSnapshot();
  const [fallbackRerankApiKey, setFallbackRerankApiKey] = useState('');
  const propRerankApiKey = domains.modelSettings.rerankApiKey;
  const propOnRerankApiKeyChange = domains.modelSettings.onRerankApiKeyChange;
  const resolvedRerankApiKey =
    propRerankApiKey !== undefined
      ? propRerankApiKey
      : (cachedSecrets?.rerankApiKey ?? fallbackRerankApiKey);
  const handleRerankApiKeyChange = useCallback(
    (value: string) => {
      if (propOnRerankApiKeyChange) {
        propOnRerankApiKeyChange(value);
        return;
      }

      setFallbackRerankApiKey(value);
      if (cachedSecrets !== null) {
        void patchAppSettingsSecretsAndSync({ rerankApiKey: value });
      }
    },
    [cachedSecrets, propOnRerankApiKeyChange],
  );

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
              {l('文库、阅读、存储与集成 · 修改自动保存', 'Library, reader, storage & integrations · Changes save automatically')}
            </p>
          </div>

          <SettingsSidebarNav
            sections={sections}
            activeKey={activeSection}
            onSelect={(key) => setActiveSection(key as PreferencesSectionKey)}
          />
        </aside>

        <section
          ref={contentRef}
          tabIndex={-1}
          aria-label={activeSectionMeta?.title}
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
            ref={scrollRef}
            data-wheel-scroll-target
            className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-6 py-5 pb-10"
          >
            <ReaderPreferencesContent
              activeSection={activeSection}
              onNavigateSection={(section) => {
                focusDestination.current = true;
                setActiveSection(section);
              }}
              l={l}
              {...domains}
              modelSettings={{
                ...domains.modelSettings,
                rerankApiKey: resolvedRerankApiKey,
                onRerankApiKeyChange: handleRerankApiKeyChange,
              }}
            />
          </div>
        </section>
      </div>
    </Dialog>
  );
}
