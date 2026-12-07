'use strict';

/**
 * Shared defensive sanitizer for AI block re-parse responses (used by both Electron backend and renderer).
 * Strips closed and unclosed <think>/<thought> blocks, outer markdown/latex code fences, and
 * conversational filler prefixes while preserving academic text, tables, and formulas.
 */
function stripUnclosedThinkTags(text) {
  let result = String(text ?? '').trim();
  // Remove closed think/thought blocks first.
  result = result.replace(/<(?:think|thought|scratchpad)\b[^>]*>[\s\S]*?<\/(?:think|thought|scratchpad)>/gi, '').trim();

  // Handle unclosed opening <think> or <thought> tag (e.g. truncated reasoning stream).
  const openMatch = result.match(/<(?:think|thought|scratchpad)\b[^>]*>/i);
  if (openMatch && openMatch.index !== undefined) {
    const before = result.slice(0, openMatch.index).trim();
    const after = result.slice(openMatch.index + openMatch[0].length).trim();

    if (before) {
      result = before;
    } else {
      // Check if an explicit final-answer marker appears inside the unclosed tag.
      const markerMatch = after.match(
        /(?:^|\n)\s*(?:final\s+(?:output|result|markdown|text)|corrected\s+(?:text|markdown|content)|最终结果|修复结果|识别结果)\s*[:：]\s*([\s\S]+)$/i,
      );
      result = markerMatch ? markerMatch[1].trim() : '';
    }
  }

  // Strip any stray closing </think> or </thought> tags.
  result = result.replace(/<\/(?:think|thought|scratchpad)\b[^>]*>/gi, '').trim();
  return result;
}

function sanitizeReparsedOutput(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';

  let text = stripUnclosedThinkTags(rawText);
  if (!text) return '';

  const codeBlockMatch = text.match(/^```(?:markdown|md|latex|tex|text)?\s*\n([\s\S]*?)\n```$/i);
  if (codeBlockMatch) {
    text = codeBlockMatch[1].trim();
  }

  text = text.replace(
    /^(?:(?:Here is|Below is|This is)(?: the)? (?:corrected|re-parsed|reparsed|reconstructed|formatted) (?:text|content|markdown|table|formula|equation)?:?\s*)+/i,
    '',
  );
  // 仅剥离明确包含重析/整理提示词的中文客套前缀（如"这是重新识别整理后的内容："），
  // 绝不误删正常学术中文段落开头（如"以下假设成立：..."、"如下表所示：..."）。
  text = text.replace(
    /^(?:(?:(?:这是|以下|为您|如下)[^\n\r：:]{0,20}(?:重新识别|重析|修正|整理|还原|提取|修复|格式化)[^\n\r：:]{0,16})\s*[：:]\s*)+/i,
    '',
  );

  text = text.replace(/^(?:(?:重新识别结果|修复结果|识别结果)[ \t]*[：:][ \t]*\r?\n\s*)+/i, '');
  return text.trim();
}

module.exports = {
  sanitizeReparsedOutput,
  stripUnclosedThinkTags,
};
