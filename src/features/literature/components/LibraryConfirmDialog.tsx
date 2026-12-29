import { useRef } from 'react';
import { ConfirmDialog, Dialog } from '../../../ui/dialog';
import { Button } from '../../../ui/button';
import { useLocaleText } from '../../../i18n/uiLanguage';

interface LibraryConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  busy?: boolean;
  danger?: boolean;
  deleteFiles?: boolean;
  onDeleteFilesChange?: (checked: boolean) => void;
  onClose: () => void;
  onConfirm: () => void;
}

export default function LibraryConfirmDialog(props: LibraryConfirmDialogProps) {
  const l = useLocaleText();
  const cancel = useRef<HTMLButtonElement>(null);
  const hasFileChoice = props.deleteFiles !== undefined;

  if (!hasFileChoice) return <ConfirmDialog {...props} />;
  return (
    <Dialog open={props.open} onClose={props.onClose} dismissOnBackdrop={!props.busy}
      initialFocusRef={cancel} labelledBy="library-delete-title" describedBy="library-delete-description">
      <div className="space-y-4 p-5">
        <h2 id="library-delete-title" className="text-lg font-semibold">{props.title}</h2>
        <p id="library-delete-description" className="text-sm text-[var(--pq-text-muted)]">{props.description}</p>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={props.deleteFiles} disabled={props.busy}
            onChange={event => props.onDeleteFilesChange?.(event.target.checked)} />
          {l('同时删除本地 PDF 及其他托管附件（仅限这些文献独占的文件）',
             'Also delete local PDFs and other managed attachments used only by these records')}
        </label>
        <div className="flex justify-end gap-2">
          <Button ref={cancel} disabled={props.busy} onClick={props.onClose}>{props.cancelLabel}</Button>
          <Button variant="danger" disabled={props.busy} onClick={props.onConfirm}>{props.confirmLabel}</Button>
        </div>
      </div>
    </Dialog>
  );
}
