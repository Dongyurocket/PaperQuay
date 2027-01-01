import type { LiteratureCategory, LiteraturePaper } from '../../../types/library';
import LibraryTextInputDialog from '../components/LibraryTextInputDialog';
import type { CategoryNameDialogState } from '../hooks/useCategoryActions';
import type { SavedViewDialogState } from '../hooks/useSavedLibraryViews';

type LocaleText = (zh: string, en: string) => string;

export interface LibraryTextInputDialogsProps {
  l: LocaleText;
  dialogBusy: boolean;
  categories: LiteratureCategory[];
  categoryNameDialog: CategoryNameDialogState | null;
  onCloseCategoryNameDialog: () => void;
  onSubmitCategoryName: (value: string) => Promise<void>;
  savedViewDialog: SavedViewDialogState;
  onCloseSavedViewDialog: () => void;
  onSubmitSavedViewName: (value: string) => Promise<void>;
  tagDialogPaper: LiteraturePaper | null;
  onCloseTagDialog: () => void;
  onSubmitPaperTag: (value: string) => Promise<void>;
}

/**
 * 文献库工作区三个文本输入弹窗：分类新建/重命名（含同级重名校验）、智能视图命名、添加自定义标签。
 */
export default function LibraryTextInputDialogs({
  l,
  dialogBusy,
  categories,
  categoryNameDialog,
  onCloseCategoryNameDialog,
  onSubmitCategoryName,
  savedViewDialog,
  onCloseSavedViewDialog,
  onSubmitSavedViewName,
  tagDialogPaper,
  onCloseTagDialog,
  onSubmitPaperTag,
}: LibraryTextInputDialogsProps) {
  return (
    <>
      <LibraryTextInputDialog
        open={categoryNameDialog !== null}
        title={
          categoryNameDialog?.mode === 'rename'
            ? l('重命名分类', 'Rename Category')
            : categoryNameDialog?.parentCategory
              ? l('新建子分类', 'New Subcategory')
              : l('新建分类', 'New Category')
        }
        description={
          categoryNameDialog?.mode === 'create' && categoryNameDialog.parentCategory
            ? l(
              `在“${categoryNameDialog.parentCategory.name}”下创建子分类。`,
              `Create a subcategory under "${categoryNameDialog.parentCategory.name}".`,
            )
            : categoryNameDialog?.mode === 'create'
              ? l(
                '分类会显示在文库目录树中，可通过拖拽调整位置。',
                'The category will appear in the library tree and can be rearranged by drag and drop.',
              )
              : l(
                '只会修改分类名称，不会移动或删除 PDF 文件。',
                'Only the category name changes. Paper files are not moved or deleted.',
              )
        }
        label={l('分类名称', 'Category Name')}
        initialValue={categoryNameDialog?.mode === 'rename' ? categoryNameDialog.category.name : ''}
        placeholder={l('例如：文献综述', 'e.g. Literature Review')}
        confirmLabel={categoryNameDialog?.mode === 'rename' ? l('保存', 'Save') : l('创建', 'Create')}
        cancelLabel={l('取消', 'Cancel')}
        busy={dialogBusy}
        validate={(trimmedValue) => {
          if (!categoryNameDialog) return null;
          const targetParentId = categoryNameDialog.mode === 'create'
            ? categoryNameDialog.parentCategory?.id ?? null
            : categoryNameDialog.category.parentId ?? null;
          const excludeId = categoryNameDialog.mode === 'rename' ? categoryNameDialog.category.id : null;
          const normalized = trimmedValue.toLocaleLowerCase();
          const duplicate = categories.some(
            (item) =>
              !item.isSystem
              && item.id !== excludeId
              && (item.parentId ?? null) === targetParentId
              && item.name.trim().toLocaleLowerCase() === normalized,
          );
          return duplicate
            ? l(
              `同级分类“${trimmedValue}”已存在，请使用其他名称`,
              `Category "${trimmedValue}" already exists at this level.`,
            )
            : null;
        }}
        onClose={() => {
          if (!dialogBusy) {
            onCloseCategoryNameDialog();
          }
        }}
        onSubmit={(value) => void onSubmitCategoryName(value)}
      />

      <LibraryTextInputDialog
        open={savedViewDialog !== null}
        title={
          savedViewDialog?.mode === 'rename'
            ? l('重命名智能视图', 'Rename Smart View')
            : l('保存为智能视图', 'Save as Smart View')
        }
        description={
          savedViewDialog?.mode === 'rename'
            ? l(
              '只修改视图名称，不改变已保存的筛选条件。',
              'Only the view name changes; saved filter rules remain unchanged.',
            )
            : l(
              '将当前筛选与排序条件保存为可一键复用的智能视图（同步可用于侧边栏 QA 检索范围）。',
              'Save current filters and sort order as a reusable Smart View (also selectable as a QA retrieval scope).',
            )
        }
        label={l('视图名称', 'View Name')}
        initialValue={savedViewDialog?.mode === 'rename' ? savedViewDialog.view.name : ''}
        placeholder={l('例如：T1 核心噪声机理', 'e.g. T1 Core Aeroacoustics')}
        confirmLabel={savedViewDialog?.mode === 'rename' ? l('保存', 'Save') : l('创建视图', 'Save View')}
        cancelLabel={l('取消', 'Cancel')}
        busy={dialogBusy}
        onClose={() => {
          if (!dialogBusy) {
            onCloseSavedViewDialog();
          }
        }}
        onSubmit={(value) => void onSubmitSavedViewName(value)}
      />

      <LibraryTextInputDialog
        open={tagDialogPaper !== null}
        title={l('添加自定义标签', 'Add Custom Tag')}
        description={
          tagDialogPaper
            ? l(
              `为“${tagDialogPaper.title}”添加自定义标签。状态徽章不会保存为文献标签。`,
              `Add a custom tag to "${tagDialogPaper.title}". Status badges are not saved as paper tags.`,
            )
            : ''
        }
        label={l('标签名称', 'Tag Name')}
        initialValue=""
        placeholder={l('例如：待读 / 方法 / 综述', 'e.g. To Read / Method / Review')}
        confirmLabel={l('添加', 'Add')}
        cancelLabel={l('取消', 'Cancel')}
        busy={dialogBusy}
        onClose={() => {
          if (!dialogBusy) {
            onCloseTagDialog();
          }
        }}
        onSubmit={(value) => void onSubmitPaperTag(value)}
      />
    </>
  );
}
