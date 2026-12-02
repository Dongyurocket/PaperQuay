function findFirstAnswerMarker(text: string): number {
  const marker = text.match(
    /```+[ \t]*(?:html\b|<(?:div|section|article|main|aside|figure|details|svg|table|ul|ol|p|h[1-6])(?=[\s>/]|(?:style|id|role|aria-|data-|class|width|height|viewBox)=))|<(?:div|section|article|main|aside|figure|details|svg|table|ul|ol|p|h[1-6])(?=[\s>/]|(?:style|id|role|aria-|data-|class|width|height|viewBox)=)|#{2,6}\s*/i,
  );

  return marker?.index ?? -1;
}

/**
 * 仅匹配高度确定的英文元提示泄露句首（模型把内部规划/角色自白当正文吐出），
 * 绝不按 analysis / considering / reasoning / likely / it seems 等正常英文学术词误杀正文。
 */
const EXPLICIT_META_LEAK_LINE_PATTERN =
  /^\s*(?:(?:the user(?:'s)?\s+(?:is asking|asks?|wants?|question\s+is)\b)|(?:i need to\s+(?:answer|provide|check|summarize|craft|respond|explain the user)\b)|(?:i should\s+(?:answer|provide|check|summarize|craft|respond)\b)|(?:let(?:'s| us)\s+(?:craft|write|formulate|check the (?:provided )?context)\b)|(?:(?:thinking process|chain of thought|internal reasoning|scratchpad)\s*[:：]))/i;

function stripThinkContent(text: string): string {
  const result = String(text ?? '')
    .replace(/<(?:think|thought|scratchpad)\b[^>]*>[\s\S]*?<\/(?:think|thought|scratchpad)>/gi, '')
    .trim();
  const openThink = result.match(/<(?:think|thought|scratchpad)\b[^>]*>/i);

  if (!openThink || openThink.index === undefined) {
    return result;
  }

  const beforeThink = result.slice(0, openThink.index).trim();
  const afterThink = result.slice(openThink.index + openThink[0].length).trim();
  const markerIndex = findFirstAnswerMarker(afterThink);

  if (markerIndex >= 0) {
    return [beforeThink, afterThink.slice(markerIndex).trim()].filter(Boolean).join('\n\n').trim();
  }

  return beforeThink;
}

function stripReasoningLeak(text: string): string {
  let result = stripThinkContent(text)
    .replace(/<\/?(?:think|thought|scratchpad)\b[^>]*>/gi, '')
    .trim();

  const lines = result.split(/\r?\n/);
  let dropCount = 0;

  while (
    dropCount < lines.length - 1 &&
    EXPLICIT_META_LEAK_LINE_PATTERN.test(lines[dropCount])
  ) {
    dropCount += 1;
  }

  result = dropCount > 0 ? lines.slice(dropCount).join('\n').trimStart() : result;

  return result.replace(/^\s*(?:final answer|assistant)\s*[:：]\s*/i, '').trim();
}

export function cleanQaAssistantOutput(text: string): string {
  return stripReasoningLeak(text)
    .replace(/<\/?(?:think|thought|scratchpad)\b[^>]*>/gi, '')
    .trim();
}
