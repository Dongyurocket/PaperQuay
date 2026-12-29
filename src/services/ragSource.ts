export interface RagSourceVersion {
  sourceRevision?: number;
  rebuild?: boolean;
}

// The shared indexing scheduler carries only a string key through retries and staging.
// Keep concurrent generations distinct in its caches, then unpack before IPC and UI events.
export function ragIndexTaskKey(documentKey: string, source: RagSourceVersion): string {
  if (source.sourceRevision === undefined) return documentKey;
  if (!Number.isSafeInteger(source.sourceRevision) || source.sourceRevision < 0) {
    throw new Error('rag_source_revision_mismatch');
  }
  return `rag-task:${source.sourceRevision}:${source.rebuild === true ? 1 : 0}:${documentKey}`;
}

export function ragSourceRequest<T extends { documentKey: string }>(request: T): T & RagSourceVersion {
  const match = /^rag-task:(\d+):([01]):(.+)$/.exec(request.documentKey);
  if (!match) return request;
  return {
    ...request,
    documentKey: match[3],
    sourceRevision: Number(match[1]),
    rebuild: match[2] === '1',
  };
}
