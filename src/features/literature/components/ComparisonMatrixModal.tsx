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
    void listAllLibraryPapers().then(papers => {
      if (!stale) setTitles(new Map(papers.map(paper => [paper.id, paper.title])));
    }).catch(() => { if (!stale) setMessage(l('文献标题加载失败', 'Could not load paper titles')); });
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

  const close = () => { if (!busy && !edit) onClose(); };
  return <Dialog open size="xl" labelledBy={heading} onClose={close} dismissOnBackdrop={false}
    className="flex max-h-[90vh] !max-w-[95vw] flex-col gap-3 p-5 text-sm text-[var(--pq-text)]">
    <header className="flex flex-wrap items-center gap-3">
      <h2 className="font-semibold" id={heading}>{l('文献对比矩阵', 'Comparison matrix')}</h2>
      <select aria-label={l('已保存矩阵', 'Saved matrices')} className="pq-input max-w-xs" value={matrix?.id ?? ''}
        disabled={loading || busy || !!edit} onChange={e => perform(() => load(e.target.value))}>
        <option value="">{l('新建矩阵', 'New matrix')}</option>
        {saved.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
      <button className="pq-button ml-auto" disabled={busy || !!edit} onClick={close}>{l('关闭', 'Close')}</button>
    </header>
    {message && <p role="status" className="break-words">{message}</p>}
    {!matrix ? <fieldset disabled={loading || busy} className="space-y-3 overflow-auto">
      <label>{l('矩阵名称', 'Matrix title')} <input className="pq-input" value={title} onChange={e => setTitle(e.target.value)}/></label>
      <p>{paperIds.length < 2 ? l('请先在文库多选至少两篇文献，或打开已保存矩阵。', 'Select at least two papers in the library or open a saved matrix.')
        : l(`已选 ${paperIds.length} 篇文献`, `${paperIds.length} papers selected`)}</p>
      {columns.map((column,i) => <div key={column.id} className="flex gap-2">
        <input aria-label={l(`列名 ${i+1}`, `Column ${i+1}`)} className="pq-input w-1/3" value={column.label}
          onChange={e => setColumns(columns.map(c => c === column ? {...c, label:e.target.value} : c))}/>
        <input aria-label={l(`抽取提示 ${i+1}`, `Prompt ${i+1}`)} placeholder={l('抽取提示（可选）', 'Optional extraction prompt')}
          className="pq-input flex-1" value={column.prompt ?? ''}
          onChange={e => setColumns(columns.map(c => c === column ? {...c, prompt:e.target.value} : c))}/>
        <button className="pq-button" onClick={() => setColumns(columns.filter(c => c !== column))}>{l('移除', 'Remove')}</button>
      </div>)}
      <div className="flex gap-2">
        <button className="pq-button" onClick={() => setColumns([...columns, { id: crypto.randomUUID(), label:'' }])}>{l('添加列', 'Add column')}</button>
        <button className="pq-button-primary" disabled={paperIds.length < 2 || !title.trim() || !columns.length || columns.some(c => !c.label.trim())}
          onClick={() => perform(async () => {
            const created = await createMatrix({ title:title.trim(), paperIds, columns });
            setSaved(previous => [created, ...previous]);
            setMatrix(created);
          })}>{l('创建矩阵', 'Create matrix')}</button>
      </div>
    </fieldset> : <>
      <div className="flex flex-wrap gap-2">
        {running ? <button className="pq-button" onClick={cancel}>{l('取消抽取', 'Cancel extraction')}</button> :
          <button className="pq-button-primary" disabled={busy || !!edit} onClick={() => perform(() => extract(matrix,false))}>{l('开始抽取', 'Run extraction')}</button>}
        <button className="pq-button" disabled={busy || !!edit || !retries.length} onClick={() => perform(() => extract(matrix,true))}>{l('重试失败项', 'Retry failed cells')}</button>
        <button className="pq-button ml-auto" disabled={busy || !!edit} onClick={() => perform(async () => {
          if (!await confirmAction({ title:l('删除矩阵？', 'Delete matrix?'), description:matrix.title, danger:true })) return;
          if ((await deleteMatrix(matrix.id)).deleted) {
            setSaved(saved.filter(item => item.id !== matrix.id));
            await load('');
          }
        })}>{l('删除矩阵', 'Delete matrix')}</button>
      </div>
      <div className="overflow-auto">
        <table className="w-full border-separate border-spacing-0 text-left text-xs">
          <caption className="sr-only">{matrix.title}</caption>
          <thead className="sticky top-0 z-10 bg-[var(--pq-surface-2)]"><tr>
            <th scope="col" className="p-3">{l('文献', 'Paper')}</th>
            {matrix.columns.map(c => <th scope="col" className="min-w-48 p-3" key={c.id}>{c.label}</th>)}
          </tr></thead>
          <tbody>{matrix.paperIds.map(id => <tr key={id}>
            <th scope="row" className="sticky left-0 min-w-40 max-w-60 bg-[var(--pq-surface-2)] p-3">{titles.get(id) || id}</th>
            {matrix.columns.map(column => {
              const cell = index.get(JSON.stringify([id,column.id]));
              const value = cell?.value ?? '';
              const label = (titles.get(id) || id) + ' · ' + column.label;
              return <td key={column.id} className="space-y-2 border-b border-[var(--pq-border)] p-3 align-top">
                {edit?.paperId === id && edit.columnId === column.id ? <>
                  <textarea className="pq-input w-full" rows={5} aria-label={label} disabled={busy}
                    value={edit.value} onChange={e => setEdit({...edit,value:e.target.value})}/>
                  <button className="pq-button" disabled={busy} onClick={() => perform(async () => {
                    const updated = await updateMatrixCell({ ...edit, matrixId:matrix.id, editedByUser:true,
                      quote:cell?.quote ?? null, pageIndex:cell?.pageIndex ?? null, blockId:cell?.blockId ?? null });
                    setCells([...cells.filter(c => c !== cell),updated]);
                    setEdit(null);
                  })}>{l('保存', 'Save')}</button>
                  <button className="pq-button" disabled={busy} onClick={() => setEdit(null)}>{l('取消', 'Cancel')}</button>
                </> : <button className="w-full whitespace-pre-wrap break-words text-left hover:bg-[var(--pq-hover)]"
                  disabled={busy || !!edit} onClick={() => setEdit({paperId:id,columnId:column.id,value})}>
                  {value || l('编辑', 'Edit')}
                </button>}
                {cell?.status === 'error' && <p className="text-[var(--pq-danger)]">{cell.error || l('抽取失败', 'Extraction failed')}</p>}
                {cell?.quote && <blockquote className="text-[var(--pq-text-muted)]">{cell.quote}</blockquote>}
                {cell && (cell.pageIndex != null || cell.blockId) && <button className="pq-chip text-[var(--pq-accent)]"
                  disabled={busy || !!edit} onClick={() => { onClose(); jumpToCell(cell); }}>
                  {[cell.pageIndex == null ? '' : l(`第 ${cell.pageIndex+1} 页`, `p.${cell.pageIndex+1}`),cell.blockId].filter(Boolean).join(' / ')}
                </button>}
              </td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>
      <fieldset disabled={busy || !!edit} className="flex flex-wrap gap-2">
        <select className="pq-input" aria-label={l('导出格式', 'Export format')} value={format} onChange={e => setFormat(e.target.value as Format)}>
          <option value="csv">CSV</option><option value="markdown">Markdown</option><option value="latex-booktabs">LaTeX booktabs</option>
        </select>
        <button className="pq-button" onClick={() => perform(() => output(matrix,'copy'))}>{l('复制', 'Copy')}</button>
        <button className="pq-button" onClick={() => perform(() => output(matrix,'save'))}>{l('另存为…', 'Save as…')}</button>
        <button className="pq-button" onClick={() => perform(() => output(matrix,'note'))}>{l('创建带锚点的综合笔记', 'Create anchored synthesis note')}</button>
      </fieldset>
    </>}
  </Dialog>;
}
