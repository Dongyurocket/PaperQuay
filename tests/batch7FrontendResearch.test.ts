import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop } from 'esbuild';
import { JSDOM } from 'jsdom';
import { PDFDocument } from 'pdf-lib';
import { createHash } from 'node:crypto';
import type { MatrixCell } from '../src/services/comparisonMatrix.ts';

const require = createRequire(import.meta.url);
const dom = new JSDOM('<!doctype html><html lang="zh-CN"><head><title>Reader</title></head><body><main></main></body></html>', {
  url:'http://localhost/', runScripts:'outside-only', pretendToBeVisual:true,
});
for (const key of ['window','document','navigator','HTMLElement','Node','Element','CustomEvent','Event','KeyboardEvent','localStorage','getComputedStyle']) {
  Object.defineProperty(globalThis,key,{ configurable:true, value:dom.window[key] });
}
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
dom.window.eval(require('axe-core').source);
const React = require('react');
const {act} = React;
const root = require('react-dom/client').createRoot(document.querySelector('main'));
test.after(async () => {
  await act(() => root.unmount());
  dom.window.close();
  stop();
});

const bundle = await build({
  stdin:{ resolveDir:process.cwd(), contents:`
    export * from './src/features/literature/components/ComparisonMatrixModal';
    export * from './src/features/literature/components/MissingCitedPapersModal';
    export * from './src/features/literature/components/DuplicateMergeModal';
    export * from './src/features/literature/components/ReadingAnalyticsModal';
    export * from './src/features/literature/hooks/useTierTriageHotkeys';
    export * from './src/features/pdf/PdfAnnotationLayer';
    export * from './src/features/pdf/PdfAnnotationsBookmarksSidebar';
    export * from './src/app/appEvents';
    export * from './src/services/comparisonMatrix';
    export * from './src/services/libraryResearch';
    export * from './src/services/pdfBookmarks';
  `},
  platform:'node', packages:'external', format:'cjs', bundle:true, write:false, jsx:'automatic', logLevel:'silent',
});
const mod = { exports:{} };
new Function('require','module','exports',bundle.outputFiles[0].text)(require,mod,mod.exports);
const ui = mod.exports as Record<string, (...args: unknown[]) => unknown> & {
  readingSummary: typeof import('../src/features/literature/components/ReadingAnalyticsModal').readingSummary;
};
const calls: {command:string; args:Record<string,unknown>}[] = [];
const matrix = { id:'m',title:'Comparison',paperIds:['a','b'],columns:[{id:'x',label:'Method'}] };
const cell = {id:'c',matrixId:'m',columnId:'x',paperId:'a',pageIndex:0,blockId:'b1',value:'Data',quote:'Evidence',status:'done',editedByUser:false,updatedAt:1} satisfies MatrixCell;
const responses:Record<string,unknown> = {
  matrix_list:{matrices:[matrix]}, matrix_get:{matrix,cells:[cell]}, matrix_create:{matrix},
  matrix_update_cell:{cell}, matrix_cancel_extraction:{canceled:true}, matrix_delete:{deleted:true},
  matrix_export:{content:'test',format:'csv'}, matrix_extract_cells:{cells:[cell],completed:1,failed:0,canceled:false,runId:'run'},
  library_query_papers:{papers:matrix.paperIds.map(id => ({id,title:id,attachments:[],readingProgress:0})),total:2},
  library_list_missing_cited_papers:{items:[{key:'x',title:'Research',authors:[],citationCount:2,citingPaperIds:['a','b'],citingPaperTitles:['Alpha','Beta']}]},
  library_find_duplicate_papers:{clusters:[{id:'g',paperIds:['a','b'],reason:'doi',suggestedPrimaryId:'a',confidence:1}]},
  pdf_bookmarks_list:{bookmarks:[{id:'b',paperId:'a',pageNumber:2,title:'Results'}]},
  pdf_bookmarks_upsert:{bookmark:{id:'b'}}, pdf_bookmarks_delete:{deleted:true},
  notes_create:{id:'note',updatedAt:1},
};
Object.assign(window,{paperquay:{invoke:async (command:string,args:Record<string,unknown>) => {
  calls.push({command,args});
  return responses[command];
}}});

async function mount(component:string,props:Record<string,unknown>={}) {
  await act(async () => root.render(React.createElement(ui[component],{ onClose:()=>{},...props })));
}

async function click(text:string) {
  const button = Array.from(document.querySelectorAll('button')).find(el => el.textContent?.trim() === text);
  assert.ok(button,text);
  await act(async () => button.click());
}

async function audit() {
  const result = await dom.window.axe.run(document.body, {rules:{'color-contrast':{enabled:false}}});
  assert.deepEqual(Array.from(result.violations,(v:{id:string}) => v.id),[]);
}

test('research IPC uses flat payloads, including explicit false, page zero and null',async () => {
  await ui.listPdfBookmarks('a');
  await ui.upsertPdfBookmark({paperId:'a',pageNumber:2,title:'Results'});
  await ui.deletePdfBookmark('b');
  await ui.extractMineruReferences('a',false);
  await ui.mergeDuplicatePapers({primaryPaperId:'b',duplicatePaperIds:['a'],deleteMergedFiles:false});
  await ui.updateMatrixCell({matrixId:'m',paperId:'a',columnId:'x',value:'',pageIndex:0,quote:null,editedByUser:false});
  await ui.cancelMatrixExtraction('run');
  assert.deepEqual(calls.map(c => [c.command,c.args]),[
    ['pdf_bookmarks_list',{paperId:'a'}],['pdf_bookmarks_upsert',{paperId:'a',pageNumber:2,title:'Results'}],
    ['pdf_bookmarks_delete',{id:'b'}],['library_extract_mineru_references',{paperId:'a',force:false}],
    ['library_merge_duplicate_papers',{primaryPaperId:'b',duplicatePaperIds:['a'],deleteMergedFiles:false}],
    ['matrix_update_cell',{matrixId:'m',paperId:'a',columnId:'x',value:'',pageIndex:0,quote:null,editedByUser:false}],
    ['matrix_cancel_extraction',{runId:'run'}],
  ]);
});

test('tier keyboard mapping excludes editors, repeated keys, IME and active dialogs',async () => {
  const key = (k:string,options = {}) => ui.tierShortcut(new KeyboardEvent('keydown',{key:k,...options}));
  assert.deepEqual(Array.from('123450',k => key(k)),['T1','T2','T3','ref','archive',null]);
  for (const options of [{repeat:true},{isComposing:true},{ctrlKey:true},{altKey:true}]) assert.equal(key('1',options),undefined);
  for (const tag of ['textarea','input','div']) {
    const el = document.createElement(tag);
    if (tag === 'div') el.setAttribute('contenteditable','true');
    document.body.append(el);
    el.focus();
    assert.equal(key('1'),undefined);
    el.remove();
  }
  await mount('ReadingAnalyticsModal');
  assert.equal(key('1'),undefined);
  await audit();
});

test('duration coverage uses distinct PDF pages and complete library read states',() => {
  assert.equal(ui.estimatedPages([200,100,0,300],2),2);
  const result = ui.readingSummary([{tier:'ref',readingProgress:1,lastReadAt:42},{lastReadAt:42,readingProgress:0},{readingProgress:0,lastReadAt:null}]);
  assert.equal(result.tiers.unassigned,2);
  assert.deepEqual([result.total,result.read,result.reading,result.unread],[3,1,1,1]);
});

test('discovery and duplicate dialogs expose citing papers and primary choice with zero axe violations',async () => {
  await mount('MissingCitedPapersModal');
  assert.match(document.body.textContent!,/Alpha/);
  await audit();
  await mount('DuplicateMergeModal');
  assert.equal(document.querySelectorAll('input[type=radio]').length,2);
  await audit();
});

test('matrix restores source page zero and retries exact failures only',async () => {
  assert.deepEqual(ui.retryTargets([cell,{...cell,status:'error',columnId:'y'},{...cell,status:'error',paperId:'b'}]),
    [{paperIds:['a'],columnIds:['y']},{paperIds:['b'],columnIds:['x']}]);
  let closed = 0;
  await mount('ComparisonMatrixModal',{paperIds:['a','b'], onClose: () => { closed++; }});
  await audit();
  const select = document.querySelector('select')!;
  await act(async () => {
    select.value='m';
    select.dispatchEvent(new Event('change',{bubbles:true}));
  });
  await audit();
  const jumps:unknown[] = [];
  await click('Data');
  assert.equal(document.activeElement?.tagName, 'TEXTAREA');
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true}));
  });
  assert.equal(document.querySelector('textarea'), null);
  assert.equal(document.activeElement?.textContent, 'Data');
  assert.equal(closed, 0);
  window.addEventListener((mod.exports as {JUMP_TO_NOTE_ANCHOR_EVENT:string}).JUMP_TO_NOTE_ANCHOR_EVENT,(e:CustomEvent) => jumps.push(e.detail),{once:true});
  assert.ok(!document.body.textContent?.includes(cell.blockId));
  await click('第 1 页');
  assert.equal((jumps[0] as typeof cell).blockId, cell.blockId);
  assert.equal((jumps[0] as typeof cell).pageIndex,0);
  assert.equal((jumps[0] as {targetPaperId:string}).targetPaperId,'native-library:a');
  assert.equal(closed, 1);
});

test('matrix can be created from one selected paper by choosing another in the dialog', async () => {
  await act(async () => root.render(null));
  await mount('ComparisonMatrixModal', {paperIds:['b']});
  const create = [...document.querySelectorAll('button')].find(button => button.textContent === '创建矩阵')!;
  const [first, second] = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  assert.equal(create.disabled, true);
  assert.equal(second.checked, true);
  await act(async () => first.click());
  assert.equal(create.disabled, false);
  await act(async () => create.click());
  assert.deepEqual(calls.filter(call => call.command === 'matrix_create').at(-1)?.args.paperIds, ['b','a']);
});

test('PDF actions save SQLite geometry and ADR anchor cards, sidebar jumps to bookmarks',async () => {
  const location = {pageNumber:1,bbox:[0,0,100,100],bboxCoordinateSystem:'normalized-1000'};
  const props = {paperId:'a',name:'Paper',container:{current:null},selection:{text:'Quote',anchorClientX:30,pdfLocation:location},dismiss:()=>{},highlightRef:{current:null}};
  await mount('PdfSelectionActions',props);
  await act(async () => document.querySelector<HTMLButtonElement>('button[title="紫色"]')!.click());
  await click('摘录卡');
  await click('便签');
  await audit();
  const sticky = document.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(sticky,'Important');
    sticky.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await click('保存');
  const requests = calls.filter(c => c.command === 'notes_create').map(c => c.args.request as import('../src/types/notes').CreateNoteRequest);
  assert.deepEqual(requests[0].pdfLocation,{...location,highlightColor:'purple'});
  assert.equal(requests[1].contentJson?.content?.[0].type,'noteAnchorBlock');
  assert.equal(requests[1].anchors?.[0].excerpt,'Quote');
  assert.equal(requests[2].excerpt,'Quote');
  assert.equal(requests[2].content,'Important');
  assert.equal(calls.some(c => c.command === 'write_binary_file_base64'),false);
  let page = 0;
  await mount('PdfAnnotationsBookmarksSidebar',{paperId:'a',notes:[{id:'n',title:'Quote',pdfLocation:location}],page:1,jump:(n:number) => {page=n;}});
  await audit();
  await act(async () => document.querySelector<HTMLButtonElement>('button.w-full')!.click());
  assert.equal(page,0, 'Annotation page 1 maps to viewer index 0');
  await click('书签');
  await audit();
  await click('2 · Results');
  assert.equal(page,1, 'Bookmark page 2 maps to viewer index 1');
});

test('flatten export rejects both original and current PDF paths before binary writes', async () => {
  const paths = ['C:/library/original.pdf','C:/library/current.pdf'];
  for (const path of paths) {
    responses.select_save_pdf_path = path.toUpperCase();
    await assert.rejects(ui.exportFlattenedPdf({},'a','test.pdf','',paths,(zh:string) => zh) as Promise<void>,/其他文件/);
  }
  assert.equal(calls.some(c => c.command === 'write_binary_file_base64'),false);
});

test('flatten a synthetic PDF into a separate readable share copy with unchanged input bytes',async () => {
  const source = await PDFDocument.create();
  source.addPage([300,400]);
  const bytes = await source.save();
  const hash = () => createHash('sha256').update(bytes).digest('hex');
  const original = hash();
  const {getDocument} = await import('pdfjs-dist');
  const pdf = await getDocument({data:bytes.slice()}).promise;
  try {
    const output = 'C:/library/share.pdf';
    responses.select_save_pdf_path = output;
    responses.notes_list = [{paperId:'a',anchors:[],content:'comment',excerpt:'quote',
      pdfLocation:{pageNumber:1,bbox:[20,30,70,50],bboxCoordinateSystem:'normalized-1000',highlightColor:'pink'}}];
    const before = calls.length;
    await ui.exportFlattenedPdf(pdf,'a','original.pdf','',['C:/library/original.pdf'],(zh:string)=>zh);
    const writes = calls.slice(before).filter(c => c.command === 'write_binary_file_base64');
    assert.deepEqual(writes.map(c => c.args.path),[output]);
    const copy = await PDFDocument.load(Buffer.from(writes[0].args.contentBase64 as string,'base64'));
    assert.equal(copy.getPageCount(),1);
    assert.deepEqual(copy.getPage(0).getSize(),{width:300,height:400});
    assert.equal(hash(),original);
    assert.deepEqual(await pdf.getData(),bytes);
  } finally {
    await pdf.destroy();
  }
});

test('rapid triage persists the selected revision, skips assigned papers and clears without advancing',async () => {
  const papers = [{id:'a',updatedAt:71},{id:'b',tier:'ref'},{id:'c'}];
  const selected:string[] = [];
  responses.library_update_paper = {...papers[0],tier:'T1'};
  const catalog = {
    papers, selectedPaper:papers[0], papersTotal:3, filters:{tiers:[]}, paperSort:{sortBy:'manual'},
    papersQueryGenerationRef:{current:0}, setSelectedPaperId:(id:string) => selected.push(id),
  };
  Object.assign(globalThis,{CSS:{escape:(id:string) => id},requestAnimationFrame:(fn:()=>void) => fn()});
  function Library() {
    ui.useTierTriageHotkeys(catalog,true,true);
    return null;
  }
  await act(async () => root.render(React.createElement(Library)));
  for (const key of ['1','0']) {
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown',{key})); });
  }
  assert.deepEqual(selected,['c']);
  assert.deepEqual(calls.filter(c => c.command === 'library_update_paper').map(c => c.args.request),[
    {paperId:'a',expectedUpdatedAt:71,tier:'T1'},{paperId:'a',expectedUpdatedAt:71,tier:null},
  ]);
});

test('matrix saves manual evidence and cancels the exact ten-paper extraction run',async () => {
  const paperIds = Array.from({length:10},(_,i) => String.fromCharCode(97+i));
  const ten = {...matrix,paperIds};
  responses.matrix_list = {matrices:[]};
  responses.matrix_create = {matrix:ten};
  responses.matrix_get = {matrix:ten,cells:[cell]};
  let finish:(value:unknown)=>void;
  responses.matrix_extract_cells = new Promise(resolve => { finish=resolve; });
  await mount('ComparisonMatrixModal',{paperIds});
  await click('创建矩阵');
  assert.deepEqual(calls.filter(c => c.command === 'matrix_create').at(-1)?.args.paperIds,paperIds);
  await click('开始抽取');
  const runId = calls.find(c => c.command === 'matrix_extract_cells')?.args.runId;
  assert.ok(runId);
  await click('取消抽取');
  assert.deepEqual(calls.at(-1)?.args,{runId});
  await act(async () => { finish({completed:0,failed:0,canceled:true,cells:[]}); });
  await click('Data');
  const input = document.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(input,'Corrected');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await click('保存');
  assert.deepEqual(calls.at(-1)?.args,{
    matrixId:'m',paperId:'a',columnId:'x',editedByUser:true,value:'Corrected',quote:'Evidence',blockId:'b1',pageIndex:0,
  });
});
