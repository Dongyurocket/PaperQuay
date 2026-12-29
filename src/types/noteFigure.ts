import type { BBox } from './reader';

export interface NoteFigure {
  src: string;
  alt?: string;
  title?: string;
  caption?: string;
  paperId?: string;
  workspaceId?: string;
  pageIndex?: number;
  blockId?: string;
  bbox?: BBox;
}
