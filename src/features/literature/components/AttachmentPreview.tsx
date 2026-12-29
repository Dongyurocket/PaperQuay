import { Button } from '../../../ui/button';
import { lazy, Suspense, useMemo, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';
import { getPdfSourceSignature } from '../../pdf/pdfDocumentSource';

const PdfViewer = lazy(() => import('../../pdf/PdfViewer'));

export default function AttachmentPreview({ path, onClose }: { path: string; onClose: () => void }) {
  const l = useLocaleText();
  const source = useMemo(() => ({ kind: 'local-path' as const, path }), [path]);
  const [count, setCount] = useState(0);
  const [signal, setSignal] = useState<{ context: string; page: number; token: number } | null>(null);
  const jump = (page: number) => setSignal(previous => ({
    context: getPdfSourceSignature(source), page, token: (previous?.token ?? 0) + 1,
  }));

  return (
    <Dialog open size="xl" labelledBy="attachment-preview-name" onClose={onClose}>
      <div className="flex flex-wrap items-center gap-2 p-2 text-xs">
        <h3 id="attachment-preview-name" className="min-w-0 flex-1 truncate" title={path}>{path}</h3>
        <Button size="sm" onClick={onClose}>{l('关闭', 'Close')}</Button>
        <Button size="sm" disabled={!count} onClick={() => jump(1)}>{l('首页', 'First page')}</Button>
        <Button size="sm" disabled={!count} onClick={() => jump(count)}>{l('末页', 'Last page')}</Button>
      </div>
      <div className="h-[72vh]">
        <Suspense fallback={l('正在打开…', 'Opening…')}>
          <PdfViewer pane="compare-translated" source={source} pdfData={null} hideToolbar
            pageSyncSignal={signal} onPageCountChange={setCount} blocks={[]} annotations={[]}
            activeBlockId={null} hoveredBlockId={null} activeHighlight={null} smoothScroll={false}
            softPageShadow={false} onBlockHover={() => {}} onBlockSelect={() => {}} />
        </Suspense>
      </div>
    </Dialog>
  );
}
