export type RagOverviewUnavailableReason =
  | 'not_indexed'
  | 'no_text'
  | 'all_nodes_filtered'
  | 'no_eligible_nodes'
  | 'excluded'
  | 'paused'
  | 'source_changed'
  | 'source_missing'
  | 'ambiguous';

export interface OverviewEstimateAvailabilityInput {
  excluded?: boolean;
  unavailableReason?: string | null;
  totalNodes?: number;
  excludedNoiseNodeCount?: number;
  alreadyReady?: boolean;
  estimatedCalls?: number;
}

type LocaleTextFn = (zh: string, en: string) => string;

const IPC_ERROR_PREFIX_RE = /^Error invoking remote method (?:'[^']+'|"[^"]+"):\s*/i;
const LEADING_ERROR_PREFIX_RE = /^Error:\s*/i;

const KNOWN_UNAVAILABLE_REASONS: ReadonlySet<RagOverviewUnavailableReason> = new Set([
  'not_indexed',
  'no_text',
  'all_nodes_filtered',
  'no_eligible_nodes',
  'excluded',
  'paused',
  'source_changed',
  'source_missing',
  'ambiguous',
]);

interface CodedErrorEntry {
  codes: readonly string[];
  patterns: readonly RegExp[];
  format: (l: LocaleTextFn) => string;
}

function createCodedErrorEntry(
  codes: readonly string[],
  format: (l: LocaleTextFn) => string,
): CodedErrorEntry {
  return {
    codes,
    patterns: codes.map((code) => new RegExp(`\\b${code}\\b`)),
    format,
  };
}

const CODED_ERROR_MAPPINGS: readonly CodedErrorEntry[] = [
  createCodedErrorEntry(['OVERVIEW_NO_OUTLINE_NODES'], (l) =>
    l(
      '当前文献暂无可用的章节结构，请先建立或重建本地索引后再生成导览。',
      'No usable chapter structure is available for this paper. Build or rebuild the local index before generating a guide.',
    ),
  ),
  createCodedErrorEntry(['OVERVIEW_SOURCE_CHANGED'], (l) =>
    l(
      '文献 PDF 来源或本地索引已更新，请重新估算后再生成导览。',
      'The paper PDF source or local index has changed. Re-estimate before generating the guide.',
    ),
  ),
  createCodedErrorEntry(['OVERVIEW_STRUCTURE_CHANGED'], (l) =>
    l(
      '文献章节结构已更新，请重新估算后再生成导览。',
      'The document chapter structure has changed. Re-estimate before generating the guide.',
    ),
  ),
  createCodedErrorEntry(['RAG_DOCUMENT_EXCLUDED', 'rag_index_excluded'], (l) =>
    l(
      '当前文献已移出本地知识库检索，恢复纳入后即可生成导览。',
      'This paper is excluded from local knowledge base retrieval. Re-enable it to generate a guide.',
    ),
  ),
  createCodedErrorEntry(['rag_source_paused'], (l) =>
    l(
      '当前文献的本地索引已暂停，恢复或重建索引后即可生成导览。',
      'Local indexing is paused for this paper. Resume or rebuild the index to generate a guide.',
    ),
  ),
  createCodedErrorEntry(['rag_source_missing'], (l) =>
    l(
      '未找到当前文献的有效主 PDF 附件，请先重新关联或导入 PDF 后再试。',
      'No active primary PDF attachment was found for this paper. Reattach or import the PDF and try again.',
    ),
  ),
  createCodedErrorEntry(['rag_source_revision_mismatch'], (l) =>
    l(
      '当前文献的 PDF 版本与本地索引不一致，请重建索引并重新估算后再生成。',
      'The local index does not match the current PDF revision. Rebuild the index and re-estimate before generating.',
    ),
  ),
  createCodedErrorEntry(['rag_source_attachment_mismatch'], (l) =>
    l(
      '当前文献的主 PDF 附件已变更，请重新估算或重建索引后再试。',
      'The primary PDF attachment for this paper has changed. Re-estimate or rebuild the index and try again.',
    ),
  ),
  createCodedErrorEntry(['MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW'], (l) =>
    l(
      '当前文献存在多个原始 PDF 附件，请先在文献详情中确认唯一主 PDF 后再生成导览。',
      'Multiple original PDF attachments exist for this paper. Confirm a single primary PDF in paper details before generating a guide.',
    ),
  ),
];

function isKnownUnavailableReason(value: string): value is RagOverviewUnavailableReason {
  return KNOWN_UNAVAILABLE_REASONS.has(value as RagOverviewUnavailableReason);
}

/**
 * Repeatedly strip Electron IPC wrapper prefixes (e.g.
 * `Error invoking remote method 'paperquay:invoke': Error:`) and leading `Error:` tokens.
 */
export function stripIpcErrorPrefix(raw: string): string {
  if (typeof raw !== 'string') return '';
  let current = raw.trim();
  while (current) {
    let next = current.replace(IPC_ERROR_PREFIX_RE, '').trim();
    next = next.replace(LEADING_ERROR_PREFIX_RE, '').trim();
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

function extractRawErrorInfo(error: unknown): { code: string; message: string } {
  if (typeof error === 'string') {
    return { code: '', message: error };
  }
  if (error instanceof Error) {
    const rawCode = (error as Error & { code?: unknown }).code;
    return {
      code: typeof rawCode === 'string' ? rawCode.trim() : '',
      message: typeof error.message === 'string' ? error.message : '',
    };
  }
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown };
    return {
      code: typeof record.code === 'string' ? record.code.trim() : '',
      message: typeof record.message === 'string' ? record.message : '',
    };
  }
  return { code: '', message: '' };
}

/**
 * Format an overview-related error into a clean, user-facing bilingual message.
 */
export function formatOverviewErrorMessage(
  error: unknown,
  l: LocaleTextFn,
  fallback?: string,
): string {
  const { code, message } = extractRawErrorInfo(error);
  const cleaned = stripIpcErrorPrefix(message);

  for (const mapping of CODED_ERROR_MAPPINGS) {
    if (
      (code && mapping.codes.includes(code))
      || (cleaned && mapping.patterns.some((pattern) => pattern.test(cleaned)))
    ) {
      return mapping.format(l);
    }
  }

  if (cleaned) return cleaned;
  if (typeof fallback === 'string' && fallback.trim()) return fallback.trim();
  return l('长文档导览操作失败', 'Long-document guide request failed');
}

/**
 * Determine whether an overview estimate represents an unavailable/blocked state.
 * Strict precedence:
 * 1) !estimate -> false
 * 2) estimate.excluded === true -> true
 * 3) Boolean(estimate.unavailableReason) -> true
 * 4) totalNodes === 0 && excludedNoiseNodeCount > 0 -> true
 * 5) totalNodes === 0 -> true
 * 6) Otherwise -> false (e.g. alreadyReady === true && estimatedCalls === 0 && totalNodes > 0)
 */
export function isOverviewEstimateUnavailable(
  estimate: OverviewEstimateAvailabilityInput | null | undefined,
): boolean {
  if (!estimate) return false;
  if (estimate.excluded === true) return true;
  if (typeof estimate.unavailableReason === 'string' && estimate.unavailableReason.trim().length > 0) {
    return true;
  }
  const totalNodes = Math.max(0, Number(estimate.totalNodes) || 0);
  const excludedNoiseNodeCount = Math.max(0, Number(estimate.excludedNoiseNodeCount) || 0);
  if (totalNodes === 0 && excludedNoiseNodeCount > 0) return true;
  if (totalNodes === 0) return true;
  return false;
}

/**
 * Resolve the canonical unavailable reason for an overview estimate, or null when available / absent.
 */
export function getOverviewUnavailableReason(
  estimate: OverviewEstimateAvailabilityInput | null | undefined,
): RagOverviewUnavailableReason | null {
  if (!estimate) return null;
  if (estimate.excluded === true) return 'excluded';

  const rawReason =
    typeof estimate.unavailableReason === 'string' ? estimate.unavailableReason.trim() : '';
  if (rawReason) {
    if (isKnownUnavailableReason(rawReason)) {
      return rawReason;
    }
    const excludedNoiseNodeCount = Math.max(0, Number(estimate.excludedNoiseNodeCount) || 0);
    return excludedNoiseNodeCount > 0 ? 'all_nodes_filtered' : 'no_eligible_nodes';
  }

  const totalNodes = Math.max(0, Number(estimate.totalNodes) || 0);
  const excludedNoiseNodeCount = Math.max(0, Number(estimate.excludedNoiseNodeCount) || 0);
  if (totalNodes === 0 && excludedNoiseNodeCount > 0) return 'all_nodes_filtered';
  if (totalNodes === 0) return 'no_eligible_nodes';
  return null;
}

/**
 * Return a clear bilingual user-facing message for an overview unavailable reason.
 */
export function getOverviewUnavailableMessage(
  reason: RagOverviewUnavailableReason | string | null | undefined,
  excludedNoiseNodeCount: number,
  l: LocaleTextFn,
): string {
  const normalizedReason = typeof reason === 'string' ? reason.trim() : '';
  const safeNoiseCount =
    typeof excludedNoiseNodeCount === 'number' && Number.isFinite(excludedNoiseNodeCount)
      ? Math.max(0, Math.trunc(excludedNoiseNodeCount))
      : 0;

  switch (normalizedReason) {
    case 'not_indexed':
      return l(
        '当前文献尚未建立本地索引，请先完成本地索引后再生成导览。',
        'This paper has not been indexed locally yet. Build the local index before generating a guide.',
      );
    case 'no_text':
      return l(
        '本地索引中暂无可用正文（例如扫描版 PDF 尚未 OCR），无法生成章节导览。',
        'No usable body text was found in the local index (for example, a scanned PDF without OCR), so a guide cannot be generated.',
      );
    case 'all_nodes_filtered':
      if (safeNoiseCount > 0) {
        return l(
          `已识别到的 ${safeNoiseCount} 个节点均属于参考文献、索引或非正文噪声项并已过滤，暂无可生成的正文章节。`,
          safeNoiseCount === 1
            ? 'The 1 detected outline node is a reference, index, or noise section and was filtered out, leaving no eligible body sections.'
            : `All ${safeNoiseCount} detected outline nodes are reference, index, or noise sections and were filtered out, leaving no eligible body sections.`,
        );
      }
      return l(
        '当前识别到的目录节点均为参考文献、索引或非正文噪声项并已过滤，暂无可生成的正文章节。',
        'All detected outline nodes are reference, index, or noise sections and were filtered out, leaving no eligible body sections.',
      );
    case 'excluded':
      return l(
        '当前文献已移出本地知识库检索，恢复纳入后即可生成导览。',
        'This paper is excluded from local knowledge base retrieval. Re-enable it to generate a guide.',
      );
    case 'paused':
      return l(
        '当前文献的本地索引已暂停，恢复或重建索引后即可生成导览。',
        'Local indexing is paused for this paper. Resume or rebuild the index to generate a guide.',
      );
    case 'source_changed':
      return l(
        '当前文献的 PDF 来源或本地索引已更新，请重新估算或重建索引后再生成导览。',
        'The PDF source or local index has changed. Re-estimate or rebuild the index before generating a guide.',
      );
    case 'source_missing':
      return l(
        '未找到当前文献的有效主 PDF 附件，请先重新关联或导入 PDF 后再生成导览。',
        'No active primary PDF attachment was found for this paper. Reattach or import the PDF before generating a guide.',
      );
    case 'ambiguous':
      return l(
        '当前文献存在多个原始 PDF 附件，请先在文献详情中确认唯一主 PDF 后再生成导览。',
        'Multiple original PDF attachments exist for this paper. Confirm a single primary PDF in paper details before generating a guide.',
      );
    case 'no_eligible_nodes':
    default:
      return l(
        '未从当前本地索引中识别出有效的章节节点，请尝试重建本地索引后再重新估算。',
        'No eligible chapter nodes were found in the local index. Try rebuilding the local index and re-estimating.',
      );
  }
}
