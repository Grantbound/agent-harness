import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Receipt } from '@grantbound/core';
import { openGrantboundStore } from '../src/grantbound-store.js';
import { Workspace } from '../src/workspace.js';

const CODER = 'agent:coder';
const REVIEWER = 'agent:sub:reviewer';

async function setup() {
  const root = join(tmpdir(), `harness-${randomUUID()}`);
  await mkdir(join(root, '.harness'), { recursive: true });
  const workspace = new Workspace(root);
  return { workspace, store: openGrantboundStore(workspace) };
}

function fakeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    id: randomUUID(),
    status: 'succeeded',
    actor: { id: CODER, type: 'agent' },
    capability: 'workspace.read',
    inputHash: 'hash',
    decision: {
      requestId: randomUUID(),
      effect: 'allow',
      reasonCode: 'MATCHED_ALLOW',
      matchedPolicies: [],
      obligations: [],
      policyVersion: '0',
    },
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test('progress and memory_json round-trip per subject', async () => {
  const { store } = await setup();
  try {
    await store.appendProgress(CODER, 'did step one');
    await store.appendProgress(CODER, 'did step two');
    const progress = await store.readProgress(CODER, CODER);
    assert.match(progress, /did step one/);
    assert.match(progress, /did step two/);

    await store.writeMemoryJson(CODER, { plan: ['a', 'b'], count: 2 });
    const memory = await store.readMemoryJson(CODER, CODER);
    assert.deepEqual(memory, { plan: ['a', 'b'], count: 2 });

    // A different subject keeps its own separate rows.
    await store.appendProgress(REVIEWER, 'reviewer note');
    assert.match(await store.readProgress(REVIEWER, REVIEWER), /reviewer note/);
    assert.doesNotMatch(await store.readProgress(REVIEWER, REVIEWER), /did step one/);
  } finally {
    store.close();
  }
});

test('session events append and read back in order', async () => {
  const { store } = await setup();
  try {
    const runId = 'run-1';
    await store.appendSessionEvent(CODER, runId, { kind: 'user', text: 'hi' });
    await store.appendSessionEvent(CODER, runId, { kind: 'assistant', text: 'hello' });
    const events = await store.readSession(CODER, CODER, runId);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], { kind: 'user', text: 'hi' });
    assert.deepEqual(events[1], { kind: 'assistant', text: 'hello' });
  } finally {
    store.close();
  }
});

test('receipt persists and receiptSink.all reflects it', async () => {
  const { store } = await setup();
  try {
    const receipt = fakeReceipt();
    await store.receiptSink.append(receipt);
    const all = store.receiptSink.all();
    assert.ok(all.some(item => item.id === receipt.id));
    const persisted = await store.persistence.receipts();
    assert.ok(persisted.some(item => item.id === receipt.id));
    const found = store.receiptSink.find?.({ actorId: CODER }) ?? [];
    assert.ok(found.some(item => item.id === receipt.id));
    const none = store.receiptSink.find?.({ actorId: 'agent:nobody' }) ?? [];
    assert.equal(none.length, 0);
  } finally {
    store.close();
  }
});

test('access model: coder may read a sub-agent, sub-agent may not read coder', async () => {
  const { store } = await setup();
  try {
    await store.appendProgress(REVIEWER, 'reviewer progress');
    await store.writeMemoryJson(REVIEWER, { note: 'reviewer memory' });
    await store.appendSessionEvent(REVIEWER, 'run-x', { kind: 'user', text: 'review this' });

    await store.appendProgress(CODER, 'coder progress');
    await store.writeMemoryJson(CODER, { note: 'coder memory' });
    await store.appendSessionEvent(CODER, 'run-y', { kind: 'user', text: 'coder secret' });

    // The main coder may read any subject's memory and sessions.
    assert.match(await store.readProgress(CODER, REVIEWER), /reviewer progress/);
    assert.deepEqual(await store.readMemoryJson(CODER, REVIEWER), { note: 'reviewer memory' });
    const reviewerSession = await store.readSession(CODER, REVIEWER, 'run-x');
    assert.equal(reviewerSession.length, 1);

    // A sub-agent may read its own data.
    assert.match(await store.readProgress(REVIEWER, REVIEWER), /reviewer progress/);

    // A sub-agent may not read the coder's memory or sessions.
    await assert.rejects(() => store.readProgress(REVIEWER, CODER), /GB_NOT_AUTHORIZED/);
    await assert.rejects(() => store.readMemoryJson(REVIEWER, CODER), /GB_NOT_AUTHORIZED/);
    await assert.rejects(() => store.readSession(REVIEWER, CODER, 'run-y'), /GB_NOT_AUTHORIZED/);
  } finally {
    store.close();
  }
});

test('openGrantboundStore migrates legacy harness_checkpoints and harness_views without session_id', async () => {
  const { openNodeSqlite } = await import('@grantbound/core');
  const root = join(tmpdir(), `harness-legacy-${randomUUID()}`);
  await mkdir(join(root, '.harness'), { recursive: true });
  const dbPath = join(root, '.harness', 'grantbound.db');
  const legacy = openNodeSqlite(dbPath);
  legacy.exec(`
    create table harness_checkpoints (
      id text primary key,
      receipt_id text,
      path text not null,
      existed integer not null,
      previous_content text,
      created_at text not null
    );
    create table harness_views (
      id text primary key,
      payload text not null,
      created_at text not null
    );
  `);
  legacy.close?.();

  const workspace = new Workspace(root);
  const store = openGrantboundStore(workspace);
  try {
    await store.saveCheckpoint({
      id: 'cp-1',
      receiptId: 'rec-1',
      path: 'README.md',
      existed: true,
      previousContent: 'old',
      sessionId: 'sess-1',
      createdAt: new Date().toISOString(),
    });
    const list = await store.listCheckpointsBySession?.('sess-1');
    assert.equal(list?.length, 1);
    assert.equal(list?.[0]?.id, 'cp-1');
  } finally {
    store.close();
  }
});

test('openGrantboundStore migrates pre-v0.7 gb_receipts and gb_delegation_grants tables synchronously', async () => {
  const { openNodeSqlite } = await import('@grantbound/core');
  const root = join(tmpdir(), `harness-legacy-v07-${randomUUID()}`);
  await mkdir(join(root, '.harness'), { recursive: true });
  const dbPath = join(root, '.harness', 'grantbound.db');
  const legacy = openNodeSqlite(dbPath);
  legacy.exec(`
    create table gb_subjects (
      id text primary key,
      subject_type text not null,
      authenticated integer not null default 1,
      attributes text not null default '{}'
    );
    create table gb_delegation_grants (
      id text primary key,
      from_subject_id text not null,
      to_subject_id text not null,
      capability_id text not null,
      operations text not null,
      expires_at text not null,
      revoked_at text
    );
    create table gb_policies (
      id text primary key,
      policy_key text not null unique,
      effect text not null,
      principal text not null,
      operation text not null,
      resource_id text not null,
      conditions text not null default '[]',
      obligations text not null default '[]',
      priority integer not null,
      active integer not null default 1
    );
    create table gb_receipts (
      id text primary key,
      request_id text not null,
      status text not null,
      actor_id text not null,
      actor_type text not null,
      capability_id text not null,
      input_hash text,
      decision text not null,
      result_summary text,
      created_at text not null
    );
  `);
  legacy.close?.();

  const workspace = new Workspace(root);
  const store = openGrantboundStore(workspace);
  try {
    await store.ready;
    const rcptCols = (await store.client.query<{ name: string }>('pragma table_info(gb_receipts)')).rows.map(r => r.name);
    assert.ok(rcptCols.includes('confirmation'), 'gb_receipts must have v0.7 confirmation column');
    assert.ok(rcptCols.includes('content_hash'), 'gb_receipts must have content_hash column');
    const delCols = (await store.client.query<{ name: string }>('pragma table_info(gb_delegation_grants)')).rows.map(r => r.name);
    assert.ok(delCols.includes('parent_grant_id'), 'gb_delegation_grants must have parent_grant_id column');
    assert.ok(delCols.includes('provenance_json'), 'gb_delegation_grants must have provenance_json column');
    const polCols = (await store.client.query<{ name: string }>('pragma table_info(gb_policies)')).rows.map(r => r.name);
    assert.ok(polCols.includes('resource_json'), 'gb_policies must have resource_json column');
    const quotas = await store.client.query<{ name: string }>("select name from sqlite_master where type = 'table' and name = 'gb_quotas'");
    assert.equal(quotas.rows.length, 1, 'gb_quotas table must exist after v0.7 migration');
  } finally {
    store.close();
  }
});

