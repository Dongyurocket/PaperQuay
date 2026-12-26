import type { ReparseBlockRequest } from '../../services/blockReparse.ts';

type Mutation = 'save' | 'restore' | 'delete';
type Failure = { action: Mutation | 'image' | 'text' | 'empty'; message: string };
function compareText(before: string, after: string) {
  const left = Array.from(before);
  const right = Array.from(after);
  const limit = Math.min(left.length, right.length);
  let start = 0;
  while (start < limit && left[start] === right[start]) start++;
  let end = 0;
  while (end < limit - start && left[left.length - end - 1] === right[right.length - end - 1]) end++;
  return {
    prefix: left.slice(0, start).join(''),
    removed: left.slice(start, left.length - end).join(''),
    added: right.slice(start, right.length - end).join(''),
    suffix: left.slice(left.length - end).join(''),
  };
}

interface RepairState {
  phase: 'editing' | 'recognizing' | 'preview' | 'saving' | 'saved' | 'error';
  crop: { status: 'loading' | 'ready' | 'unavailable'; dataUrl?: string };
  draft: string;
  preview?: { diff: ReturnType<typeof compareText>; after: string; source: 'image' | 'text' };
  failure?: Failure;
}

function messageOf(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

export class BlockVisualRepairSession {
  private state: RepairState;
  private readonly original: string;
  private readonly baseline: string;
  private readonly listeners = new Set<() => void>();
  private cropRequest?: AbortController;
  private recognition?: AbortController;
  private revision = 0;

  constructor(original: string, current = original) {
    this.original = original;
    this.baseline = current;
    this.state = { phase: 'editing', draft: current, crop: { status: 'unavailable' } };
  }

  getSnapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<RepairState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  get dirty() {
    return this.state.draft.trim() !== this.baseline.trim();
  }

  private get locked() {
    return ['recognizing', 'saving', 'saved'].includes(this.state.phase);
  }

  edit(draft: string) {
    if (!this.locked) this.update({ draft, phase: 'editing', failure: undefined });
  }

  async prepareCrop(crop?: (signal: AbortSignal) => Promise<string | null | undefined>) {
    this.cropRequest?.abort();
    if (!crop) {
      this.update({ crop: { status: 'unavailable' } });
      return;
    }
    const request = new AbortController();
    this.cropRequest = request;
    this.update({ crop: { status: 'loading' } });
    let dataUrl;
    try {
      dataUrl = await crop(request.signal);
    } catch {
      // A failed crop enables explicit text repair. Never submit automatically.
    }
    if (request.signal.aborted) return;
    this.cropRequest = undefined;
    this.update({ crop: dataUrl ? { status: 'ready', dataUrl } : { status: 'unavailable' } });
  }

  stop() {
    if (!this.recognition) return;
    this.recognition.abort();
    this.recognition = undefined;
    this.update({ phase: this.state.preview ? 'preview' : 'editing' });
  }

  async recognize(
    options: { presetId: string; vision: boolean; blockType: string; prompt: string },
    run: (request: ReparseBlockRequest) => Promise<{ reparsedText: string }>,
  ) {
    if (this.locked || !options.presetId || (options.vision && this.state.crop.status === 'loading')) return false;
    const imageDataUrl = options.vision ? this.state.crop.dataUrl : undefined;
    if (!this.original.trim() && !imageDataUrl) return false;
    const source = imageDataUrl ? 'image' : 'text';
    const request = new AbortController();
    this.recognition = request;
    this.update({ phase: 'recognizing', failure: undefined });
    try {
      const { reparsedText } = await run({
        text: this.original,
        blockType: options.blockType,
        preferredPresetId: options.presetId,
        customPrompt: options.prompt.trim() || undefined,
        imageDataUrl,
        signal: request.signal,
      });
      if (request.signal.aborted) return false;
      if (!reparsedText.trim()) {
        this.update({ phase: 'error', failure: { action: 'empty', message: '' } });
        return false;
      }
      const preview = {
        diff: compareText(this.state.draft, reparsedText),
        after: reparsedText,
        source,
      } as const;
      this.update({ phase: 'preview', preview, draft: reparsedText });
      return true;
    } catch (reason) {
      if (request.signal.aborted) return false;
      const message = messageOf(reason);
      if ((reason instanceof Error && reason.name === 'AbortError')
        || (reason as { code?: string } | null)?.code === 'BLOCK_REPARSE_CANCELLED'
        || message.includes('BLOCK_REPARSE_CANCELLED')) {
        this.stop();
      } else {
        this.update({ phase: 'error', failure: { action: source, message } });
      }
      return false;
    } finally {
      if (this.recognition === request) this.recognition = undefined;
    }
  }

  async persist(action: Mutation, ready: boolean, write?: (markdown: string) => Promise<void>) {
    const markdown = this.state.draft.trim();
    if (!ready || !write || this.locked || (action === 'save' && (!markdown || !this.dirty))) return false;
    const revision = this.revision;
    this.update({ phase: 'saving', failure: undefined });
    try {
      await write(markdown);
      if (revision !== this.revision) return false;
      this.update({ phase: 'saved' });
      return true;
    } catch (reason) {
      if (revision === this.revision) {
        this.update({ phase: 'error', failure: { action, message: messageOf(reason) } });
      }
      return false;
    }
  }

  dispose() {
    this.revision++;
    this.cropRequest?.abort();
    this.recognition?.abort();
    this.listeners.clear();
  }
}
