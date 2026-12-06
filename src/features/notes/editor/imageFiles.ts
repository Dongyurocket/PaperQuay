export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name);
}

export function getImageFilesFromDataTransfer(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];

  const files: File[] = [];
  const seen = new Set<string>();
  const addFile = (file: File | null) => {
    if (!file || !isImageFile(file)) return;
    const key = `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };

  for (const file of Array.from(data.files ?? [])) addFile(file);
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file') addFile(item.getAsFile());
  }

  return files;
}

export function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image'));
      }
    });
    reader.addEventListener('error', () => reject(reader.error ?? new Error('Failed to read image')));
    reader.readAsDataURL(file);
  });
}
