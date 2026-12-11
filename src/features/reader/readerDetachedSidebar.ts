import type { AssistantPanelKey, QaResearchSkill } from '../../types/reader';

/** Shared by the docked sidebar, workspace and floating window prop bridges. */
export interface ReaderResearchModeControls {
  activeResearchSkillId?: string | null;
  qaCustomResearchSkills?: QaResearchSkill[];
  onSelectResearchSkill?: (id: string | null) => void;
}

/**
 * 决定阅读器右侧栏容器是否保持挂载。
 * 即使文档问答（Chat）已脱离为独立浮窗，右侧栏仍保持挂载，
 * 使「摘录 / 翻译 / 信息」面板及跨文献候选列表可继续正常工作。
 */
export function shouldRenderAssistantSidebar(hasActiveSidebarProps: boolean): boolean {
  return hasActiveSidebarProps;
}

/**
 * 解析右侧停靠抽屉当前实际展示的面板。
 * 当 Chat 已脱离为独立浮窗且活动面板为 `chat` 时，停靠抽屉收起（返回 `null`），
 * 避免同一份 Chat UI 在侧栏与浮窗中重复挂载；切换到 `notes` / `translate` / `info` 时正常展开。
 */
export function resolveSidebarEffectivePanel(
  activePanel: AssistantPanelKey,
  chatDetached: boolean,
): AssistantPanelKey {
  if (chatDetached && activePanel === 'chat') {
    return null;
  }

  return activePanel;
}
