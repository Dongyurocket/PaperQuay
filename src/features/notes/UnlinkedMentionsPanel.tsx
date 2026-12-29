import { useEffect, useState } from 'react';
import { useLocaleText } from '../../i18n/uiLanguage';
import { linkMention, listUnlinkedMentions, type UnlinkedMention } from '../../services/notes';
import type { Note } from '../../types/notes';
import { Button } from '../../ui/button';
import { toast } from '../../ui/toast';
import { noteDisplayTitle } from './notesDisplay';
import { noteErrorMessage } from './notesText';

export function UnlinkedMentionsPanel({ note, onOpenNote }: {
  note: Note;
  onOpenNote: (id: string) => void;
}) {
  const l = useLocaleText();
  const [items, setItems] = useState<UnlinkedMention[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [generation, refresh] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setItems(null);
    setFailed(false);
    void listUnlinkedMentions(note.id).then((result) => {
      if (active) setItems(result);
    }, () => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [note, generation]);

  async function convert(item: UnlinkedMention) {
    setBusy(true);
    try {
      await linkMention(item, note);
    } catch (error) {
      toast.error(noteErrorMessage(error, l));
    } finally {
      setBusy(false);
      refresh((value) => value + 1);
    }
  }

  return (
    <details className="mt-4 border-t border-[var(--pq-border)] pt-3 text-xs text-[var(--pq-text)]">
      <summary className="cursor-pointer font-semibold">
        {l('未链接提及', 'Unlinked Mentions')} ({items?.length ?? '…'})
      </summary>
      {items?.length === 0 && <p role="status" className="py-2 text-[var(--pq-text-muted)]">{l('没有找到未链接的提及。', 'No unlinked mentions found.')}</p>}
      {failed && <p role="alert" className="py-2 text-[var(--pq-danger)]">{l('未能加载提及。', 'Could not load mentions.')}</p>}
      {failed && <Button size="sm" onClick={() => refresh((value) => value + 1)}>{l('重试', 'Retry')}</Button>}
      {items?.map((item) => (
        <div key={item.id} className="mt-2 flex items-center gap-2 rounded-lg bg-[var(--pq-surface-2)] p-2">
          <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onOpenNote(item.id)}>
            <span className="block truncate font-semibold">{noteDisplayTitle(item.title, l)}</span>
            <span className="line-clamp-2 break-words text-[var(--pq-text-muted)]">{item.snippet}</span>
          </button>
          <Button size="sm" disabled={busy} onClick={() => void convert(item)}>{l('转为双链', 'Link')}</Button>
        </div>
      ))}
    </details>
  );
}
