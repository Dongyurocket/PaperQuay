import type { MineruPage } from '../../types/reader';
import { applyPdfjsRepairPatchToPages } from '../../shared/pdfjsBlockRepairCore.cjs';

export interface CachedPdfjsRepairPatchState {
  sourceSignature: string;
  patch: unknown;
}

export type ReadCachedPdfjsRepairPatch = (
  directory: string,
) => Promise<CachedPdfjsRepairPatchState>;

/** Apply a sidecar only when it belongs to this exact cached content-list file. */
export async function applyCachedPdfjsRepairPatch(
  jsonPath: string,
  pages: MineruPage[],
  readPatch: ReadCachedPdfjsRepairPatch,
): Promise<{ pages: MineruPage[]; patched: boolean }> {
  try {
    const separatorIndex = Math.max(jsonPath.lastIndexOf('/'), jsonPath.lastIndexOf('\\'));
    const directory = separatorIndex > 0 ? jsonPath.slice(0, separatorIndex) : '';
    const fileName = jsonPath.slice(separatorIndex + 1);
    if (!directory || !['content_list_v2.json', 'content_list.json'].includes(fileName.toLowerCase())) {
      return { pages, patched: false };
    }
    const state = await readPatch(directory);
    const patch = state.patch as { schemaVersion?: number; sourceSignature?: string } | null;
    if (
      !patch
      || patch.schemaVersion !== 1
      || patch.sourceSignature !== state.sourceSignature
      || !state.sourceSignature.startsWith(`${fileName}:`)
    ) return { pages, patched: false };
    const repairedPages = applyPdfjsRepairPatchToPages(pages, patch);
    const patched = repairedPages.some((blocks, pageIndex) =>
      blocks.some((block, blockIndex) => block !== pages[pageIndex]?.[blockIndex]));
    return { pages: repairedPages, patched };
  } catch {
    return { pages, patched: false };
  }
}
