import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { ensureQaSessionSchema, createQaSessionStore } = require('../electron/backend/qaSessionStore.cjs');
const { getQaSession } = require('../electron/mcp/domains/qaSessions.cjs');

test('nullable skill metadata migrates old SQLite, round-trips per message and is exposed by read-only MCP', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-batch4-qa-'));
  const databasePath = path.join(dir, 'library.sqlite');
  let store;
  try {
    const legacy = new DatabaseSync(databasePath);
    ensureQaSessionSchema(legacy);
    legacy.exec('ALTER TABLE qa_messages DROP COLUMN skill_meta_json');
    legacy.exec(`INSERT INTO qa_sessions (id,title,created_at,updated_at) VALUES ('legacy','Old',1,1);
      INSERT INTO qa_messages (id,session_id,seq,role,content,created_at) VALUES ('old','legacy',0,'assistant','Old answer',1)`);
    legacy.close();
    const service = { getLibraryDb: () => new DatabaseSync(databasePath, { readOnly: true }) };
    assert.equal(getQaSession(service, { sessionId: 'legacy' }).messages[0].researchSkill, undefined);
    const readOnly = new DatabaseSync(databasePath);
    assert.equal(readOnly.prepare('PRAGMA table_info(qa_messages)').all().some((row) => row.name === 'skill_meta_json'), false);
    readOnly.close();

    store = createQaSessionStore({ databasePath });
    assert.equal(store.getSession('legacy').messages[0].evidenceAudit, undefined);
    const metadata = {
      researchSkill: { id: 'paper-card', version: '1.0.0', label: '结构化论文卡', labelEn: 'Paper Card' },
      locatorState: 'page-grounded',
      evidenceAudit: { danglingCitations: [], noteAsPaperWarnings: [], unanchoredQuantCount: 0, locatorState: 'page-grounded', singleRoundFallback: true },
    };
    const session = {
      id: 'research', title: 'Research', scopeType: 'global', createdAt: 10, updatedAt: 20,
      messages: [{ id: 'card', role: 'assistant', content: 'Evidence [S1]', createdAt: 10, ...metadata }],
    };
    const saved = store.upsertSession(session);
    assert.deepEqual(saved.messages[0].researchSkill, metadata.researchSkill);
    metadata.researchSkill.id = 'idea-stress';
    assert.equal(store.getSession('research').messages[0].researchSkill.id, 'paper-card');
    // Append another mode and then ordinary QA; prior rounds retain their snapshots.
    store.upsertSession({ ...saved, updatedAt: 30, messages: [
      ...saved.messages,
      { id: 'idea', role: 'assistant', content: 'Hypothesis', createdAt: 20, ...metadata },
      { id: 'plain', role: 'assistant', content: 'Plain answer', createdAt: 30 },
    ] });
    const messages = getQaSession(service, { sessionId: 'research' }).messages;
    assert.equal(messages[0].researchSkill.id, 'paper-card');
    assert.equal(messages[1].researchSkill.id, 'idea-stress');
    assert.equal(messages[2].researchSkill, undefined);
    assert.deepEqual(messages[0].evidenceAudit, metadata.evidenceAudit);
    assert.equal(messages[0].locatorState, 'page-grounded');
    store.close();
    store = createQaSessionStore({ databasePath });
    assert.equal(store.getSession('research').messages[0].researchSkill.id, 'paper-card');
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
