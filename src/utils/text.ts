export function getFileNameFromPath(path: string | null | undefined): string {
  if (!path) {
    return '';
  }

  const normalized = path.replace(/\\/g, '/');
  const segments = normalized.split('/');

  return segments[segments.length - 1] ?? path;
}

export function truncateMiddle(value: string, maxLength = 56): string {
  if (value.length <= maxLength) {
    return value;
  }

  if (maxLength <= 3) {
    return value.slice(0, maxLength);
  }

  const sideLength = Math.floor((maxLength - 3) / 2);
  const tailLength = maxLength - 3 - sideLength;

  return `${value.slice(0, sideLength)}...${value.slice(-tailLength)}`;
}

export function joinReadableText(parts: string[]): string {
  return parts
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

export function normalizeSelectionText(value: string): string {
  let text = value
    // eslint-disable-next-line no-control-regex -- 需要匹配并剔除不可见控制字符，保持原有字节级语义
    .replace(/[\u0000\u00A0\u1680\u180E\u2000-\u200D\u202F\u205F\u3000]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?%)}\]])/g, '$1')
    .replace(/([({[\u2018\u201C])\s+/g, '$1')
    .trim();

  const cjkChar = '[\\u3400-\\u4DBF\\u4E00-\\u9FFF\\u3040-\\u30FF\\uAC00-\\uD7AF]';
  const cjkClosePunctuation =
    '[\\u3400-\\u4DBF\\u4E00-\\u9FFF\\u3040-\\u30FF\\uAC00-\\uD7AF\\uFF0C\\u3002\\uFF01\\uFF1F\\uFF1B\\uFF1A\\u3001\\uFF09\\u300B\\u3011\\u300D\\u300F\\uFF05,.;:!?%\\]\\)]';
  const cjkOpenPunctuation = '[\\uFF08\\u300A\\u3010\\u300C\\u300E]';

  text = text
    .replace(new RegExp(`(${cjkChar})\\s+(${cjkClosePunctuation})`, 'g'), '$1$2')
    .replace(new RegExp(`(${cjkOpenPunctuation})\\s+(${cjkChar})`, 'g'), '$1$2')
    .replace(new RegExp(`(${cjkChar})\\s+(${cjkChar})`, 'g'), '$1$2')
    // 至少四个拆字字母，保留连续字母枚举（如 A B C D）与短变量序列。
    .replace(/\b(?:[A-Za-z]\s+){3,}[A-Za-z]\b/g, (match) => {
      const letters = match.split(/\s+/);
      const sequential = letters.every((letter, index) => index === 0
        || letter.toLowerCase().charCodeAt(0) === letters[index - 1].toLowerCase().charCodeAt(0) + 1);
      return sequential ? match : letters.join('');
    });

  return text.trim();
}
