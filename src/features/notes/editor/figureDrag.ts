import type { BBox } from '../../../types/reader';
export const PAPERQUAY_FIGURE_DRAG_MIME = 'application/x-paperquay-figure';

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

function validSrc(src: unknown): src is string {
  return typeof src === 'string' && /^(?:https?:\/\/|blob:|data:image\/[\w.+-]+[;,])/i.test(src);
}

function getDroppedImageFiles(data: DataTransfer): File[] {
  const files = new Map<string, File>();
  const add = (file: File | null) => {
    if (!file || !(file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name))) return;
    files.set(`${file.name}:${file.size}:${file.lastModified}:${file.type}`, file);
  };
  Array.from(data.files).forEach(add);
  Array.from(data.items).forEach(item => { if (item.kind === 'file') add(item.getAsFile()); });
  return Array.from(files.values());
}

export function writeFigureDragPayload(data: DataTransfer, figure: NoteFigure) {
  const img = document.createElement('img');
  img.setAttribute('src', figure.src);
  img.alt = figure.alt || '';
  if (figure.title) img.title = figure.title;
  data.setData(PAPERQUAY_FIGURE_DRAG_MIME, JSON.stringify(figure));
  data.setData('text/html', img.outerHTML);
  data.setData('text/plain', (figure.caption || figure.alt || '[Figure]').slice(0, 512));
  data.effectAllowed = 'copy';
}

export function extractDroppedImages(data?: DataTransfer | null): (File | NoteFigure)[] {
  if (!data) return [];
  const custom = data.getData(PAPERQUAY_FIGURE_DRAG_MIME);
  if (custom) {
    try {
      const value = JSON.parse(custom);
      if (validSrc(value?.src)) {
        const figure: NoteFigure = { src: value.src };
        for (const key of ['alt', 'title', 'caption', 'paperId', 'workspaceId', 'blockId'] as const) {
          if (typeof value[key] === 'string') figure[key] = value[key];
        }
        if (Number.isSafeInteger(value.pageIndex) && value.pageIndex >= 0) figure.pageIndex = value.pageIndex;
        if (Array.isArray(value.bbox) && value.bbox.length === 4 && value.bbox.every(Number.isFinite)) figure.bbox = value.bbox;
        return [figure];
      }
    } catch { /* Another application may supply malformed custom data. */ }
  }
  const files = getDroppedImageFiles(data);
  if (files.length) return files;
  const html = data.getData('text/html');
  if (html && /<img\b/i.test(html)) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const images: NoteFigure[] = [];
    template.content.querySelectorAll('img').forEach((img) => {
      const src = img.getAttribute('src');
      if (validSrc(src)) images.push({ src, alt: img.alt, title: img.title });
    });
    if (images.length) return images;
  }
  const uris = data.getData('text/uri-list') || data.getData('text/plain').match(/^data:image\/[^\s]+$/i)?.[0] || '';
  return uris.split(/\r?\n/).map(line => line.trim()).filter(src =>
    /^data:image\/[\w.+-]+;base64,/i.test(src) || /^https?:\/\/[^\s?#]+\.(?:png|jpe?g|webp|gif|bmp|svg|avif)(?:[?#]\S*)?$/i.test(src)
  ).map(src => ({ src }));
}
