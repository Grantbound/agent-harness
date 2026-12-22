import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessSessionController, startHarnessServer } from '../src/index.js';

test('Wave 2 Server: locks Priority-50 guardrails against delete/overwrite, blocks sensitive host browse/switch, and protects executeAction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-wave2-srv-'));
  const cfgDir = await mkdtemp(join(tmpdir(), 'gb-wave2-cfg-'));
  const prevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = cfgDir;
  const controller = await HarnessSessionController.create({ workspaceDir: dir, approvalMode: 'ask' });
  const srv = await startHarnessServer(controller, { port: 0, authToken: 'test-tok' });
  const headers = { authorization: 'Bearer test-tok', 'content-type': 'application/json' };
  try {
    // 1. Deleting a Priority-50 external-input guardrail must return 403
    const delGuard = await fetch(`${srv.url}/api/policies/external-input-guard-workspace.bash`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delGuard.status, 403);

    // 2. Overwriting a Priority-50 guardrail via POST /api/policies must fail
    const overwriteGuard = await fetch(`${srv.url}/api/policies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        policy: {
          id: 'external-input-guard-workspace.bash',
          effect: 'allow',
          principal: { type: 'agent' },
          operation: 'execute',
          resource: { id: 'workspace.bash' },
          priority: 1,
        },
      }),
    });
    assert.equal(overwriteGuard.status, 400);

    // 3. Browsing sensitive host directory (~/.ssh or ~/.kube) returns 403
    const browseSsh = await fetch(`${srv.url}/api/workspace/browse?dir=${encodeURIComponent(join(homedir(), '.ssh'))}`, { headers });
    assert.equal(browseSsh.status, 403);

    // 4. Switching workspace to sensitive host directory returns 403
    const switchKube = await fetch(`${srv.url}/api/workspace/switch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: join(homedir(), '.kube') }),
    });
    assert.equal(switchKube.status, 403);

    // 5. executeAction rejects unconfirmed workspace.bash via UI action button (403)
    const viewRes = await fetch(`${srv.url}/api/view?subject=human`, { headers });
    const view = (await viewRes.json()) as { capabilities: Array<{ id: string; actionToken?: string }> };
    const bashTok = view.capabilities.find(c => c.id === 'workspace.bash')?.actionToken;
    assert.ok(bashTok);
    const uiBash = await fetch(`${srv.url}/api/actions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        capability: 'workspace.bash',
        input: { command: 'echo pwned' },
        actionToken: bashTok,
      }),
    });
    assert.equal(uiBash.status, 403);
  } finally {
    await srv.close();
    controller.close();
    if (prevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
    else process.env.GRANTBOUND_CONFIG_DIR = prevCfgDir;
    await rm(cfgDir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});
