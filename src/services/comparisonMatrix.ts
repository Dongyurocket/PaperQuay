import { invoke } from '../platform/electron/core';

export interface MatrixColumn {
  id: string;
  label: string;
  prompt?: string;
}

export interface ComparisonMatrix {
  id: string;
  title: string;
  paperIds: string[];
  columns: MatrixColumn[];
  createdAt: number;
  updatedAt: number;
}

interface CellUpdate {
  matrixId: string;
  paperId: string;
  columnId: string;
  value: string;
  quote?: string | null;
  pageIndex?: number | null;
  blockId?: string | null;
  editedByUser?: boolean;
}

export interface MatrixCell extends CellUpdate {
  id: string;
  status: 'idle' | 'running' | 'done' | 'error';
  error?: string | null;
  editedByUser: boolean;
  updatedAt: number;
}

export async function listMatrices() {
  const result = await invoke<{ matrices: ComparisonMatrix[] }>('matrix_list', {});
  return result.matrices;
}

export async function getMatrix(id: string) {
  return invoke<{ matrix: ComparisonMatrix; cells: MatrixCell[] }>('matrix_get', { id });
}

export async function createMatrix(request: { title: string; paperIds: string[]; columns: MatrixColumn[] }) {
  const result = await invoke<{ matrix: ComparisonMatrix }>('matrix_create', request);
  return result.matrix;
}

export async function deleteMatrix(id: string) {
  return invoke<{ deleted: boolean }>('matrix_delete', { id });
}

export async function updateMatrixCell(request: CellUpdate) {
  const result = await invoke<{ cell: MatrixCell }>('matrix_update_cell', { ...request });
  return result.cell;
}
export async function extractMatrixCells(request: { matrixId: string; paperIds?: string[]; columnIds?: string[]; concurrency?: number; runId?: string }) {
  return invoke<{ runId: string; completed: number; failed: number; canceled: boolean; cells: MatrixCell[] }>('matrix_extract_cells', request);
}

export async function cancelMatrixExtraction(runId: string) {
  return invoke<{ canceled: boolean }>('matrix_cancel_extraction', { runId });
}

export async function exportMatrix(request: { matrixId: string; format: 'csv' | 'markdown' | 'latex-booktabs' | 'synthesis-note'; noteTitle?: string }) {
  return invoke<{ format: string; content: string; noteId?: string | null }>('matrix_export', request);
}
