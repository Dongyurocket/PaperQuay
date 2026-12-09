import { cloneElement, isValidElement, useEffect, useRef, type ReactNode, type Ref } from 'react';
import katex from 'katex';

import { createAcademicKatexOptions, preprocessLatexForKatex } from '../../utils/katexConfig';

import { findTextMathSpans, isEscapedDelimiter } from '../../utils/safeHtml';
import { handleMathAwareCopy } from '../blocks/blockSelectionSerializer';

type MathTextProps = { value: string };

function renderMath(latex: string, displayMode: boolean, key: string): ReactNode {
  try {
    const prepared = preprocessLatexForKatex(latex.trim(), { displayMode });
    return (
      <span
        key={key}
        className={displayMode ? 'pq-note-excerpt-math pq-note-excerpt-math-display' : 'pq-note-excerpt-math'}
        dangerouslySetInnerHTML={{
          __html: katex.renderToString(
            prepared,
            createAcademicKatexOptions({ displayMode, throwOnError: false }),
          ),
        }}
      />
    );
  } catch {
    return <span key={key}>{latex}</span>;
  }
}

export function NoteMathText({ value }: MathTextProps) {
  const contentStartRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const container = contentStartRef.current?.parentElement;
    if (!container) return;
    // Keep the fragment markup; copy may target the surrounding Tiptap editor.
    const onCopy = (event: ClipboardEvent) => {
      if (!event.clipboardData) return;
      handleMathAwareCopy({
        currentTarget: container,
        target: event.target,
        clipboardData: event.clipboardData,
        defaultPrevented: event.defaultPrevented,
        preventDefault: () => event.preventDefault(),
      });
    };
    container.ownerDocument.addEventListener('copy', onCopy);
    return () => container.ownerDocument.removeEventListener('copy', onCopy);
  }, [value]);

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let index = 0;
  for (const { start, end, expression, displayMode } of findTextMathSpans(value)) {
    if (start > cursor) nodes.push(<span key={`text-${index++}`}>{value.slice(cursor, start)}</span>);
    nodes.push(renderMath(expression, displayMode, `math-${index++}`));
    cursor = end;
  }

  if (cursor < value.length) {
    const tail = value.slice(cursor);
    // Some imported OCR excerpts contain only the opening `$`. Render the LaTeX run
    // up to the first Chinese punctuation mark instead of exposing raw commands.
    const malformed = Array.from(tail.matchAll(/\$([^$\n，。；：！？、]+)(?=[，。；：！？、]|$)/g))
      .find((match) => !isEscapedDelimiter(tail, match.index!) && /\\[a-z]/i.test(match[1]));
    if (malformed) {
      const dollarIndex = malformed.index!;
      if (dollarIndex > 0) nodes.push(<span key={`text-${index++}`}>{tail.slice(0, dollarIndex)}</span>);
      nodes.push(renderMath(malformed[1], false, `math-${index++}`));
      const rest = tail.slice(dollarIndex + malformed[0].length);
      if (rest) nodes.push(<span key={`text-${index++}`}>{rest}</span>);
    } else {
      nodes.push(<span key={`text-${index++}`}>{tail}</span>);
    }
  }

  if (isValidElement<{ ref?: Ref<HTMLElement> }>(nodes[0])) {
    nodes[0] = cloneElement(nodes[0], { ref: contentStartRef });
  }
  return <>{nodes}</>;
}
