import { translatedLanguageLabel, translatedLayoutLabel } from '../../utils/translatedPdfLabels';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Copy, FileText, Languages, FileType } from 'lucide-react';
import type { LiteraturePaper } from '../../types/library';
import { localPathsExist, revealLocalPath } from '../../services/desktop';
import { isSideBySideTranslatedAttachment } from '../../utils/libraryPaper';
import { copyTextToClipboard } from '../../utils/clipboard';
import type { MenuEntry } from '../../ui/menu';
import { toast } from '../../ui/toast';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../ui/paneResizeSession';
import {
  resolvePaperFileLocationsOnDisk,
  type PaperFileLocationOptions,
  type ResolvedPaperFileLocation,
} from './paperFileLocations';

type LocaleText = (zh: string, en: string) => string;

interface UsePaperFileLocationMenuOptions extends PaperFileLocationOptions {
  active?: boolean;
  /** 右键菜单当前针对的文献；菜单关闭时为 null。 */
  paper: LiteraturePaper | null;
  l: LocaleText;
}

interface LocationState {
  paperId: string;
  locations: ResolvedPaperFileLocation[];
}

const ICON_CLASS = 'h-4 w-4 text-[var(--pq-text-muted)]';
export type PaperFileLocationMenuEntry = MenuEntry & { filePath?: string | null };

/**
 * 文献右键菜单的「打开所在位置」分组。
 * 菜单打开时一次性检查各候选路径是否存在：检查期间与不存在的项置灰。
 */
export function usePaperFileLocationMenu({
  active = true,
  paper,
  storageDir,
  mineruCacheDir,
  autoLoadSiblingJson,
  includeAllTranslations,
  workspaceItem,
  mineruPath,
  l,
}: UsePaperFileLocationMenuOptions): PaperFileLocationMenuEntry[] {
  const [state, setState] = useState<LocationState | null>(null);

  useEffect(() => {
    if (!active) {
      return undefined;
    }
    let cancelled = false;
    let pendingState: LocationState | null = null;
    let hasPendingState = false;
    const applyState = (nextState: LocationState | null) => {
      if (cancelled) return;
      if (isPaneResizeActive()) {
        pendingState = nextState;
        hasPendingState = true;
        return;
      }
      setState(nextState);
    };
    const flushPendingState = () => {
      if (cancelled || !hasPendingState || isPaneResizeActive()) return;
      const nextState = pendingState;
      hasPendingState = false;
      pendingState = null;
      setState(nextState);
    };
    window.addEventListener(RESIZE_END_EVENT, flushPendingState);

    if (!paper) {
      applyState(null);
      return () => {
        cancelled = true;
        window.removeEventListener(RESIZE_END_EVENT, flushPendingState);
      };
    }

    applyState(null);

    void resolvePaperFileLocationsOnDisk(
      paper,
      { storageDir, mineruCacheDir, autoLoadSiblingJson, includeAllTranslations, workspaceItem, mineruPath },
      localPathsExist,
    )
      .then((locations) => {
        if (!cancelled) {
          applyState({ paperId: paper.id, locations });
        }
      })
      .catch(() => {
        if (!cancelled) {
          applyState({ paperId: paper.id, locations: [] });
        }
      });

    return () => {
      cancelled = true;
      window.removeEventListener(RESIZE_END_EVENT, flushPendingState);
    };
  }, [active, autoLoadSiblingJson, includeAllTranslations, mineruCacheDir, paper, storageDir, workspaceItem, mineruPath]);

  return useMemo(() => {
    if (!active || !paper) {
      return [];
    }

    const ready = state?.paperId === paper.id;
    const locations = ready ? state.locations : [];
    const find = (id: string) => locations.find((location) => location.id === id) ?? null;

    const suffix = (location: ResolvedPaperFileLocation | null) => {
      if (!ready) return l('（检查中…）', ' (checking…)');
      return location?.path ? '' : l('（未找到）', ' (not found)');
    };

    const reveal = async (path: string) => {
      try {
        const result = await revealLocalPath(path);
        if (!result.ok) {
          toast({
            tone: 'error',
            message: result.reason === 'missing'
              ? l('文件已不存在', 'The file no longer exists')
              : l('无法打开所在位置', 'Could not open the location'),
            description: result.reason === 'missing' ? path : result.message,
          });
        }
      } catch (error) {
        toast({
          tone: 'error',
          message: l('无法打开所在位置', 'Could not open the location'),
          description: error instanceof Error ? error.message : String(error),
        });
      }
    };

    const revealItem = (
      id: string,
      location: ResolvedPaperFileLocation | null,
      label: string,
      icon: ReactNode,
    ): PaperFileLocationMenuEntry => ({
      id,
      label: `${label}${suffix(location)}`,
      icon,
      disabled: !location?.path,
      filePath: location?.path,
      onSelect: () => {
        if (location?.path) {
          void reveal(location.path);
        }
      },
    });

    const pdf = find('pdf');
    const translated = locations.filter((location) => location.kind === 'translated-pdf');
    const entries: PaperFileLocationMenuEntry[] = [
      { type: 'separator', id: 'file-locations-separator' },
      revealItem(
        'reveal-pdf',
        pdf,
        l('在文件夹中显示 PDF', 'Show PDF in Folder'),
        <FileText className={ICON_CLASS} strokeWidth={1.9} />,
      ),
    ];

    for (const location of translated) {
      const attachment = paper.attachments.find(item => location.id === 'translated-pdf:' + item.id);
      if (!attachment) continue;
      const details = [attachment.fileName, translatedLanguageLabel(attachment.language, l),
        translatedLayoutLabel(isSideBySideTranslatedAttachment(attachment) ? 'sbs' : 'standard', l)].join(' · ');
      entries.push(revealItem(
        `reveal-${location.id}`,
        location,
        l(`在文件夹中显示译版 PDF（${details}）`, `Show Translated PDF (${details}) in Folder`),
        <Languages className={ICON_CLASS} strokeWidth={1.9} />,
      ));
    }

    entries.push(
      revealItem(
        'reveal-mineru-output',
        find('mineru-output'),
        l('在文件夹中显示 MinerU 结果', 'Show MinerU Output in Folder'),
        <FileType className={ICON_CLASS} strokeWidth={1.9} />,
      ),
      {
        id: 'copy-pdf-path',
        label: `${l('复制 PDF 路径', 'Copy PDF Path')}${suffix(pdf)}`,
        icon: <Copy className={ICON_CLASS} strokeWidth={1.9} />,
        disabled: !pdf?.path,
        onSelect: async () => {
          if (!pdf?.path) return;
          const copied = await copyTextToClipboard(pdf.path);
          toast(copied
            ? { tone: 'success', message: l('已复制 PDF 路径', 'PDF path copied') }
            : { tone: 'error', message: l('复制失败', 'Copy failed') });
        },
      },
    );

    return entries;
  }, [active, l, paper, state]);
}
