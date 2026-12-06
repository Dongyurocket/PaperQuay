import { readFileAsDataUrl } from './imageFiles.ts';

const MAX_EDGE = 2400;
const SOFT_BYTES = 1.5 * 1024 ** 2;
const HARD_BYTES = 8 * 1024 ** 2;

function dataBytes(src: string) {
  const comma = src.indexOf(',');
  return /;base64$/i.test(src.slice(0, comma))
    ? Math.ceil((src.length - comma - 1) * .75)
    : new Blob([decodeURIComponent(src.slice(comma + 1))]).size;
}

export async function optimizeNoteImage(src: string): Promise<string> {
  if (/^https?:\/\//i.test(src)) return src;
  if (src.startsWith('blob:')) {
    const response = await fetch(src);
    if (!response.ok) throw new Error('无法读取图片 / Unable to read image');
    src = await readFileAsDataUrl(await response.blob());
  }
  if (!/^data:image\//i.test(src)) throw new Error('图片格式无效 / Invalid image format');
  const image = new Image();
  image.src = src;
  await image.decode();
  const edge = Math.max(image.naturalWidth, image.naturalHeight);
  if (!edge) throw new Error('图片尺寸无效 / Invalid image dimensions');
  const size = dataBytes(src);
  if (edge <= MAX_EDGE && size <= SOFT_BYTES) return src;
  const canvas = document.createElement('canvas');
  const ratio = Math.min(1, MAX_EDGE / edge);
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('图片处理失败 / Image processing failed');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  let result = canvas.toDataURL('image/webp', 0.88);
  if (!result.startsWith('data:image/')) throw new Error('图片编码失败 / Image encoding failed');
  if (edge <= MAX_EDGE && size < dataBytes(result)) result = src;
  if (dataBytes(result) > HARD_BYTES) throw new Error('优化后的图片超过 8 MiB / Optimized image exceeds 8 MiB');
  return result;
}
