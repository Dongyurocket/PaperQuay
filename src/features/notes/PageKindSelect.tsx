import type { NotePageKind } from '../../types/notes';
import { useLocaleText } from '../../i18n/uiLanguage';

export const PAGE_KIND_FILTERS: Array<{ key: NotePageKind; zh: string; en: string }> = [
  { key: 'paper-card', zh: '论文卡', en: 'Paper card' }, { key: 'concept', zh: '概念', en: 'Concept' },
  { key: 'synthesis', zh: '综述', en: 'Review' }, { key: 'qa', zh: '问答', en: 'Q&A' },
  { key: 'excerpt', zh: '摘录', en: 'Excerpt' }, { key: 'index', zh: '索引', en: 'Index' },
  { key: 'log', zh: '日志', en: 'Log' }, { key: 'overview', zh: '总览', en: 'Overview' },
];

export function PageKindSelect({ value, change, filter = false }: {
  value: NotePageKind | null;
  change: (value: NotePageKind | null) => void;
  filter?: boolean;
}) {
  const l = useLocaleText();
  return (
    <select className="pq-input h-7 min-w-0 px-1 text-xs" value={value ?? ''}
      title={filter ? l('按笔记用途筛选', 'Filter by note purpose') : l('按用途选择类型，或保留为普通笔记', 'Choose a purpose or keep this as a general note')}
      aria-label={filter ? l('按页面类型筛选', 'Filter by page type') : l('页面类型', 'Page type')}
      onChange={(event) => change((event.target.value || null) as NotePageKind | null)}>
      <option value="">{filter ? l('全部类型', 'All types') : l('普通笔记', 'General note')}</option>
      {PAGE_KIND_FILTERS.map(({ key, zh, en }) => <option key={key} value={key}>{l(zh, en)}</option>)}
    </select>
  );
}
