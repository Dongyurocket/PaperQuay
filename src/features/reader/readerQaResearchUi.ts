import type { QaResearchSkill } from '../../types/reader';

export function findResearchPlaceholder(text: string, skill: QaResearchSkill) {
  for (const starter of skill.starterPrompts ?? []) {
    for (const prompt of [starter.prompt, starter.promptEn ?? '']) {
      for (const [marker] of prompt.matchAll(/【[^】]+】|\[[^\]\n]+\]/g)) {
        if (!/^\[(?:S|N|ANN)(?:n|\d+)\]$/i.test(marker) && text.includes(marker)) return marker;
      }
    }
  }
  return undefined;
}

export function defaultResearchPrompt(skill: QaResearchSkill, l: (zh: string, en: string) => string) {
  return l(
    skill.defaultPrompt?.trim() || `请执行${skill.label}。`,
    skill.defaultPromptEn?.trim() || skill.defaultPrompt?.trim() || `Run ${skill.labelEn}.`,
  );
}

export function isCloudQaEndpoint(baseUrl?: string): boolean {
  if (!baseUrl?.trim()) return false;
  try {
    const url = new URL(baseUrl);
    return !['localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase()) &&
      !/^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  } catch {
    return false;
  }
}
