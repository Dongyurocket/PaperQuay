import { Button } from '../../../ui/button';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';
import { confirmAction } from '../../../ui/confirmHost';
import { toast } from '../../../ui/toast';
import { emitJumpToNoteAnchor, emitNoteChanged } from '../../../app/appEvents';
import { selectSaveFilePath, writeLocalTextFile } from '../../../services/desktop';
import { listAllLibraryPapers } from '../../../services/library';
import {
  cancelMatrixExtraction, createMatrix, deleteMatrix, exportMatrix, extractMatrixCells,
  getMatrix, listMatrices, updateMatrixCell, type ComparisonMatrix, type MatrixCell, type MatrixColumn,
} from '../../../services/comparisonMatrix';

type Format = 'csv' | 'markdown' | 'latex-booktabs';
const extensions = { csv: 'csv', markdown: 'md', 'latex-booktabs': 'tex' };

export function retryTargets(cells: MatrixCell[]) {
  // Separate rows avoid retrying successful cells in the Cartesian product.
  const rows = new Map<string, string[]>();
  for (const cell of cells) {
    if (cell.status !== 'error' || cell.editedByUser) continue;
    const columns = rows.get(cell.paperId) ?? [];
    columns.push(cell.columnId);
    rows.set(cell.paperId, columns);
  }
  return Array.from(rows, ([id, columnIds]) => ({ paperIds: [id], columnIds }));
}

export function jumpToCell(cell: MatrixCell) {
  emitJumpToNoteAnchor({
    jumpSource: 'agent-rag', requestId: crypto.randomUUID(),
    targetPaperId: 'native-library:' + cell.paperId, noteId: cell.matrixId,
    anchorId: cell.id, blockId: cell.blockId, pageIndex: cell.pageIndex, previewText: cell.quote,
  });
}

export function ComparisonMatrixModal({ paperIds, onClose }: { paperIds: string[]; onClose: () => void }) {
  const l = useLocaleText();
  const heading = useId();
  const [pickedIds, setPickedIds] = useState(() => [...new Set(paperIds)]);
  const [paperQuery, setPaperQuery] = useState('');
  const [loadingPapers, setLoadingPapers] = useState(true);
  const needsPicker = paperIds.length < 2;
  const matrixPaperIds = needsPicker ? pickedIds : paperIds;
  const [titles, setTitles] = useState(new Map<string,string>());
  const [loading, setLoading] = useState(true);
  const [saved, setSaved] = useState<ComparisonMatrix[]>([]);
  const [matrix, setMatrix] = useState<ComparisonMatrix | null>(null);
  const [cells, setCells] = useState<MatrixCell[]>([]);
  const [title, setTitle] = useState(l('文献对比', 'Paper comparison'));
  const presets = [
    l('研究问题', 'Research question'), l('研究方法', 'Method'), l('数据集', 'Dataset'),
    l('关键指标', 'Key metrics'), l('局限性', 'Limitations'),
  ];
  const [columns, setColumns] = useState<MatrixColumn[]>(() => presets.map((label,i) => ({ id: 'col-' + i, label })));
  const [edit, setEdit] = useState<{ paperId: string; columnId: string; value: string } | null>(null);
  const editCell = useRef<HTMLTableCellElement | null>(null);
  useEffect(() => {
    if (!edit && editCell.current) {
      editCell.current.querySelector('button')?.focus();
      editCell.current = null;
    }
  }, [edit]);
  const [format, setFormat] = useState<Format>('csv');
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');
  const run = useRef<{ id: string; stopped: boolean } | null>(null);
  const retries = retryTargets(cells);
  const index = new Map(cells.map(cell => [JSON.stringify([cell.paperId, cell.columnId]), cell]));

  useEffect(() => {
    let stale = false;
    void listMatrices().then(matrices => {
      if (!stale) setSaved(matrices);
    }).catch(() => {
      if (!stale) setMessage(l('矩阵加载失败', 'Could not load matrices'));
    }).finally(() => { if (!stale) setLoading(false); });
    setLoadingPapers(true);
    void listAllLibraryPapers().then(papers => {
      if (!stale) setTitles(new Map(papers.map(paper => [paper.id, paper.title])));
    }).catch(() => { if (!stale) setMessage(l('文献标题加载失败', 'Could not load paper titles')); })
      .finally(() => { if (!stale) setLoadingPapers(false); });
    return () => { stale = true; };
  }, [l]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setMessage('');
    try {
      await action();
    } catch (error) {
      setMessage(l('操作失败，请重试', 'Operation failed. Try again.') + ' ' + String(error));
    } finally {
      setBusy(false);
    }
  }

  async function load(id: string) {
    const result = id ? await getMatrix(id) : null;
    setMatrix(result?.matrix ?? null);
    setCells(result?.cells ?? []);
  }

  async function extract(current: ComparisonMatrix, retry: boolean) {
    const task = { id: '', stopped: false };
    run.current = task;
    setRunning(true);
    let completed = 0;
    let failed = 0;
    try {
      for (const target of retry ? retries : [{}]) {
        if (task.stopped) break;
        task.id = crypto.randomUUID();
        const result = await extractMatrixCells({ matrixId: current.id, concurrency: 3, runId: task.id, ...target });
        completed += result.completed;
        failed += result.failed;
        if (result.canceled) task.stopped = true;
      }
      setMessage((task.stopped ? l('已取消 · ', 'Canceled · ') : '') +
        l(`完成 ${completed}，失败 ${failed}`, `${completed} completed, ${failed} failed`));
    } finally {
      run.current = null;
      setRunning(false);
      await load(current.id);
    }
  }

  async function cancel() {
    const task = run.current;
    if (!task) return;
    task.stopped = true;
    try {
      const result = await cancelMatrixExtraction(task.id);
      if (!result.canceled && run.current === task) setMessage(l('等待当前任务结束', 'Waiting for current task'));
    } catch {
      toast.error(l('取消失败，请重试', 'Cancellation failed. Retry.'));
    }
  }

  async function output(current: ComparisonMatrix, action: 'copy' | 'save' | 'note') {
    const result = await exportMatrix(action === 'note'
      ? { matrixId: current.id, format: 'synthesis-note', noteTitle: current.title }
      : { matrixId: current.id, format });
    if (action === 'note') {
      if (!result.noteId) throw new Error(l('未返回笔记编号', 'Missing note ID'));
      emitNoteChanged({ action: 'created', noteId: result.noteId });
      setMessage(l('已创建综合笔记', 'Synthesis note created'));
    } else if (action === 'copy') {
      await navigator.clipboard.writeText(result.content);
      setMessage(l('已复制', 'Copied'));
    } else {
      const ext = extensions[format];
      const path = await selectSaveFilePath({ suggestedFileName: current.title + '.' + ext, extensions: [ext] });
      if (path) {
        await writeLocalTextFile(path, result.content);
        setMessage(l('已保存', 'Saved'));
      }
    }
  }

  const query = paperQuery.trim().toLocaleLowerCase();
  const visiblePapers = needsPicker ? [...titles].filter(([, name]) =>
    !query || (name || '').toLocaleLowerCase().includes(query)) : [];

  const close = () => {
    if (busy) return;
    if (edit) setEdit(null);
    else onClose();
  };
  return <Dialog open size="xl" labelledBy={heading} onClose={close} dismissOnBackdrop={false}
    className="flex max-h-[90vh] !max-w-[95vw] flex-col gap-3 p-5 text-sm text-[var(--pq-text)]">
    <header className="flex flex-wrap items-center gap-3">
      <h2 className="font-semibold" id={heading}>{l('文献对比矩阵', 'Comparison matrix')}</h2>
      <select aria-label={l('已保存矩阵', 'Saved matrices')} className="pq-input max-w-xs px-2 py-1" value={matrix?.id ?? ''}
        disabled={loading || busy || !!edit} onChange={e => perform(() => load(e.target.value))}>
        <option value="">{l('新建矩阵', 'New matrix')}</option>
        {saved.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
      <Button size="sm" className="ml-auto" disabled={busy || !!edit} onClick={close}>{l('关闭', 'Close')}</Button>
    </header>
    {message && <p role="status" className="break-words">{message}</p>}
    {!matrix ? <fieldset disabled={loading || busy} className="space-y-3 overflow-auto">
      <label>{l('矩阵名称', 'Matrix title')} <input className="pq-input px-2 py-1" value={title} onChange={e => setTitle(e.target.value)}/></label>
      {needsPicker && <fieldset className="min-w-0 space-y-2">
        <legend>{l('选择至少两篇文献', 'Choose at least two papers')}</legend>
        <input type="search" className="pq-input w-full px-2 py-1" value={paperQuery}
          aria-label={l('搜索文献标题', 'Search paper titles')}
          placeholder={l('搜索文献标题', 'Search paper titles')}
          onChange={event => setPaperQuery(event.target.value)} />
        <div className="max-h-48 overflow-y-auto" aria-busy={loadingPapers}>
          {loadingPapers ? <p role="status">{l('正在加载文献…', 'Loading papers…')}</p> :
            visiblePapers.length === 0 ? <p>{l('没有符合条件的文献', 'No matching papers')}</p> :
            visiblePapers.map(([id, name]) => <label key={id} className="flex items-start gap-2 py-1">
              <input type="checkbox" checked={pickedIds.includes(id)} onChange={event => {
                const checked = event.currentTarget.checked;
                setPickedIds(ids => checked ? [...new Set([...ids, id])] : ids.filter(item => item !== id));
              }} />
              <span className="break-words">{name || l('无标题文献', 'Untitled paper')}</span>
            </label>)}
        </div>
      </fieldset>}
      <p>{l(`已选 ${matrixPaperIds.length} 篇文献`, `${matrixPaperIds.length} papers selected`)}</p>
      {columns.map((column,i) => <div key={column.id} className="flex gap-2">
        <input aria-label={l(`列名 ${i+1}`, `Column ${i+1}`)} className="pq-input min-w-0 w-1/3 px-2 py-1" value={column.label}
          onChange={e => setColumns(columns.map(c => c === column ? {...c, label:e.target.value} : c))}/>
        <input aria-label={l(`抽取提示 ${i+1}`, `Prompt ${i+1}`)} placeholder={l('抽取提示（可选）', 'Optional extraction prompt')}
          className="pq-input min-w-0 flex-1 px-2 py-1" value={column.prompt ?? ''}
          onChange={e => setColumns(columns.map(c => c === column ? {...c, prompt:e.target.value} : c))}/>
        <Button size="sm" onClick={() => setColumns(columns.filter(c => c !== column))}>{l('移除', 'Remove')}</Button>
      </div>)}
      <div className="flex gap-2">
        <Button size="sm" onClick={() => setColumns([...columns, { id: crypto.randomUUID(), label:'' }])}>{l('添加列', 'Add column')}</Button>
        <Button size="sm" variant="primary" disabled={matrixPaperIds.length < 2 || !title.trim() || !columns.length || columns.some(c => !c.label.trim())}
          onClick={() => perform(async () => {
            const created = await createMatrix({ title:title.trim(), paperIds:matrixPaperIds, columns });
            setSaved(previous => [created, ...previous]);
            setMatrix(created);
          })}>{l('创建矩阵', 'Create matrix')}</Button>
      </div>
    </fieldset> : <>
      <div className="flex flex-wrap gap-2">
        {running ? <Button size="sm" onClick={cancel}>{l('取消抽取', 'Cancel extraction')}</Button> :
          <Button size="sm" variant="primary" disabled={busy || !!edit} onClick={() => perform(() => extract(matrix,false))}>{l('开始抽取', 'Run extraction')}</Button>}
        <Button size="sm" disabled={busy || !!edit || !retries.length} onClick={() => perform(() => extract(matrix,true))}>{l('重试失败项', 'Retry failed cells')}</Button>
        <Button size="sm" variant="danger" className="ml-auto" disabled={busy || !!edit} onClick={() => perform(async () => {
          if (!await confirmAction({ title:l('删除矩阵？', 'Delete matrix?'), description:matrix.title, danger:true })) return;
          if ((await deleteMatrix(matrix.id)).deleted) {
            setSaved(saved.filter(item => item.id !== matrix.id));
            await load('');
          }
        })}>{l('删除矩阵', 'Delete matrix')}</Button>
      </div>
      <div className="isolate min-h-0 min-w-0 overflow-auto">
        <table className="w-full border-separate border-spacing-0 text-left text-xs">
          <caption className="sr-only">{matrix.title}</caption>
          <thead className="sticky top-0 z-20 bg-[var(--pq-surface-2)]"><tr>
            <th scope="col" className="sticky left-0 z-30 bg-[var(--pq-surface-2)] p-3">{l('文献', 'Paper')}</th>
            {matrix.columns.map(c => <th scope="col" className="min-w-48 p-3" key={c.id}>{c.label}</th>)}
          </tr></thead>
          <tbody>{matrix.paperIds.map(id => <tr key={id}>
            <th scope="row" className="sticky left-0 z-10 min-w-40 max-w-60 bg-[var(--pq-surface-2)] p-3">{titles.get(id) || id}</th>
            {matrix.columns.map(column => {
              const cell = index.get(JSON.stringify([id,column.id]));
              const value = cell?.value ?? '';
              const label = (titles.get(id) || id) + ' · ' + column.label;
              return <td key={column.id} className="space-y-2 border-b border-[var(--pq-border)] p-3 align-top">
                {edit?.paperId === id && edit.columnId === column.id ? <>
                  <textarea autoFocus className="pq-input w-full px-2 py-1" rows={5} aria-label={label} disabled={busy}
                    value={edit.value} onChange={e => setEdit({...edit,value:e.target.value})}/>
                  <Button size="sm" disabled={busy} onClick={() => perform(async () => {
                    const updated = await updateMatrixCell({ ...edit, matrixId:matrix.id, editedByUser:true,
                      quote:cell?.quote ?? null, pageIndex:cell?.pageIndex ?? null, blockId:cell?.blockId ?? null });
                    setCells([...cells.filter(c => c !== cell),updated]);
                    setEdit(null);
                  })}>{l('保存', 'Save')}</Button>
                  <Button size="sm" disabled={busy} onClick={() => setEdit(null)}>{l('取消', 'Cancel')}</Button>
                </> : <Button size="sm" variant="ghost" className="h-auto min-h-[var(--pq-control-sm)] w-full justify-start whitespace-pre-wrap break-words py-1 text-left"
                  aria-label={l(`编辑 ${label}`, `Edit ${label}`)}
                  disabled={busy || !!edit} onClick={event => {
                    editCell.current = event.currentTarget.closest('td');
                    setEdit({paperId:id,columnId:column.id,value});
                  }}>
                  {value || <span className="text-[var(--pq-text-muted)]">{l('添加内容', 'Add content')}</span>}
                </Button>}
                {cell?.status === 'error' && <p className="text-[var(--pq-danger)]">{cell.error || l('抽取失败', 'Extraction failed')}</p>}
                {cell?.quote && <blockquote className="text-[var(--pq-text-muted)]">{cell.quote}</blockquote>}
                {cell && (cell.pageIndex != null || cell.blockId) && <Button size="sm" variant="ghost" className="pq-chip text-[var(--pq-accent)]"
                  disabled={busy || !!edit} onClick={() => { onClose(); jumpToCell(cell); }}>
                  {cell.pageIndex == null ? l('查看出处', 'View source') : l(`第 ${cell.pageIndex+1} 页`, `p.${cell.pageIndex+1}`)}
                </Button>}
              </td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>
      <fieldset disabled={busy || !!edit} className="flex flex-wrap gap-2">
        <select className="pq-input px-2 py-1" aria-label={l('导出格式', 'Export format')} value={format} onChange={e => setFormat(e.target.value as Format)}>
          <option value="csv">CSV</option><option value="markdown">Markdown</option><option value="latex-booktabs">LaTeX booktabs</option>
        </select>
        <Button size="sm" onClick={() => perform(() => output(matrix,'copy'))}>{l('复制', 'Copy')}</Button>
        <Button size="sm" onClick={() => perform(() => output(matrix,'save'))}>{l('另存为…', 'Save as…')}</Button>
        <Button size="sm" onClick={() => perform(() => output(matrix,'note'))}>{l('创建带锚点的综合笔记', 'Create anchored synthesis note')}</Button>
      </fieldset>
    </>}
  </Dialog>;
}
