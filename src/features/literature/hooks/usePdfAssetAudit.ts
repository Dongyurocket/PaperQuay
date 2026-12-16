import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import {
  inspectLibraryPdfAssets,
  listLibraryPdfAssetOperations,
  previewLibraryPdfAssetNames,
} from '../../../services/library';
import type {
  PdfAssetInventoryReport,
  PdfAssetNamePlan,
  PdfAssetOperationSummary,
} from '../../../types/library';

export interface PdfAssetAuditState {
  pdfAssetAuditOpen: boolean;
  setPdfAssetAuditOpen: Dispatch<SetStateAction<boolean>>;
  pdfAssetAuditLoading: boolean;
  pdfAssetAuditError: string;
  pdfAssetInventory: PdfAssetInventoryReport | null;
  pdfAssetNamePlan: PdfAssetNamePlan | null;
  pdfAssetOperations: PdfAssetOperationSummary[];
  duplicatePdfAttachmentIds: Set<string>;
  handleInspectPdfAssets: () => Promise<void>;
}

/** PDF 资产审计：检查已登记附件的存在性、hash、命名计划与近期改名操作记录。 */
export function usePdfAssetAudit(): PdfAssetAuditState {
  const [pdfAssetAuditOpen, setPdfAssetAuditOpen] = useState(false);
  const [pdfAssetAuditLoading, setPdfAssetAuditLoading] = useState(false);
  const [pdfAssetAuditError, setPdfAssetAuditError] = useState('');
  const [pdfAssetInventory, setPdfAssetInventory] = useState<PdfAssetInventoryReport | null>(null);
  const [pdfAssetNamePlan, setPdfAssetNamePlan] = useState<PdfAssetNamePlan | null>(null);
  const [pdfAssetOperations, setPdfAssetOperations] = useState<PdfAssetOperationSummary[]>([]);
  const duplicatePdfAttachmentIds = useMemo(
    () => new Set(pdfAssetInventory?.duplicateGroups.flatMap((group) => group.map((entry) => entry.attachmentId)) ?? []),
    [pdfAssetInventory],
  );

  const handleInspectPdfAssets = async () => {
    setPdfAssetAuditOpen(true);
    setPdfAssetAuditLoading(true);
    setPdfAssetAuditError('');
    try {
      const [inventory, names, operations] = await Promise.all([
        inspectLibraryPdfAssets(),
        previewLibraryPdfAssetNames(),
        listLibraryPdfAssetOperations({ limit: 5 }),
      ]);
      setPdfAssetInventory(inventory);
      setPdfAssetNamePlan(names);
      setPdfAssetOperations(operations ?? []);
    } catch (nextError) {
      setPdfAssetAuditError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setPdfAssetAuditLoading(false);
    }
  };

  return {
    pdfAssetAuditOpen,
    setPdfAssetAuditOpen,
    pdfAssetAuditLoading,
    pdfAssetAuditError,
    pdfAssetInventory,
    pdfAssetNamePlan,
    pdfAssetOperations,
    duplicatePdfAttachmentIds,
    handleInspectPdfAssets,
  };
}
