import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { GatewayControlClient, GatewayServer, RouteRegistry, applyProjectRoutes } from '../src/gateway/index.js';

describe('Gateway Route Ownership, Reconciliation, Conflicts & Hard Crash Recovery', () => {
  let tmpDir;
  let gateway;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitup-gw-own-'));
  });

  afterEach(async () => {
    if (gateway) {
      await gateway.close();
      gateway = null;
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('applyProjectRoutes is idempotent, prunes removed routes, and preserves other projects', async () => {
    const projA = path.join(tmpDir, 'proj-a');
    const projB = path.join(tmpDir, 'proj-b');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    const cfgA = path.join(projA, 'unitup.config.json');
    const cfgB = path.join(projB, 'unitup.config.json');

    fs.writeFileSync(
      cfgA,
      JSON.stringify({
        routes: {
          api: { domain: 'api.alpha.localhost', target: 'http://127.0.0.1:3030' },
          docs: { domain: 'docs.alpha.localhost', target: 'http://127.0.0.1:3031' }
        }
      })
    );
    fs.writeFileSync(
      cfgB,
      JSON.stringify({
        routes: {
          api: { domain: 'api.beta.localhost', target: 'http://127.0.0.1:4040' }
        }
      })
    );

    gateway = new GatewayServer({ gatewayDir: path.join(tmpDir, 'gw'), port: 0, enableMdns: false });
    await gateway.start();

    const gwDir = path.join(tmpDir, 'gw');
    const firstA = await applyProjectRoutes({ cwd: projA, gatewayDir: gwDir });
    assert.equal(firstA.ok, true);
    assert.equal(firstA.applied.length, 2);
    assert.equal(firstA.removed.length, 0);

    // Apply projB alongside projA
    const firstB = await applyProjectRoutes({ cwd: projB, gatewayDir: gwDir });
    assert.equal(firstB.ok, true);
    assert.equal(firstB.applied.length, 1);

    // Re-apply projA -> idempotent (no duplicates, both unchanged)
    const repeatA = await applyProjectRoutes({ cwd: projA, gatewayDir: gwDir });
    assert.equal(repeatA.applied.length, 0);
    assert.equal(repeatA.unchanged.length, 2);
    assert.equal(repeatA.removed.length, 0);

    // Remove `docs` from projA config and re-apply -> prunes only projA's docs, preserves projB!
    fs.writeFileSync(
      cfgA,
      JSON.stringify({
        routes: {
          api: { domain: 'api.alpha.localhost', target: 'http://127.0.0.1:3030' }
        }
      })
    );
    const prunedA = await applyProjectRoutes({ cwd: projA, gatewayDir: gwDir });
    assert.equal(prunedA.removed.length, 1);
    assert.equal(prunedA.removed[0].domain, 'docs.alpha.localhost');
    assert.equal(prunedA.unchanged.length, 1);

    const client = new GatewayControlClient({ gatewayDir: gwDir });
    const list = await client.request('listRoutes');
    const domains = list.routes.map((r) => r.domain);
    assert.deepEqual(domains, ['api.alpha.localhost', 'api.beta.localhost']);
  });

  test('delayed unregister from an old process instance cannot delete a newer owner registration', () => {
    let clock = 1000;
    const alivePids = new Set([101, 202]);
    const registry = new RouteRegistry({
      leaseTtlMs: 5000,
      isProcessAlive: (pid) => alivePids.has(pid),
      now: () => clock
    });

    const reg1 = registry.registerDynamic({
      domain: 'studio.webspresso.localhost',
      routeName: 'studio',
      target: 'http://127.0.0.1:5173',
      projectRoot: '/work/proj-a',
      instanceId: 'inst-old',
      pid: 101
    });
    assert.equal(reg1.ok, true);

    // Simulate old process dying hard, then new process taking over
    alivePids.delete(101);
    clock += 100;

    const reg2 = registry.registerDynamic({
      domain: 'studio.webspresso.localhost',
      routeName: 'studio',
      target: 'http://127.0.0.1:5174',
      projectRoot: '/work/proj-a',
      instanceId: 'inst-new',
      pid: 202
    });
    assert.equal(reg2.ok, true);
    assert.equal(reg2.route.target, 'http://127.0.0.1:5174');

    // Delayed unregister arrives from old instance -> must be ignored!
    const delayedUnreg = registry.unregisterDynamic({
      domain: 'studio.webspresso.localhost',
      instanceId: 'inst-old'
    });
    assert.equal(delayedUnreg.removed, false);
    assert.equal(delayedUnreg.ignored, true);
    assert.equal(delayedUnreg.reason, 'stale_instance');

    // New owner is still active and untouched
    const active = registry.matchHost('studio.webspresso.localhost');
    assert.ok(active);
    assert.equal(active.instanceId, 'inst-new');
    assert.equal(active.target, 'http://127.0.0.1:5174');
  });

  test('hard SIGKILL crash of owning process releases domain so a new process can immediately reclaim it', async () => {
    const gwDir = path.join(tmpDir, 'gw');
    gateway = new GatewayServer({ gatewayDir: gwDir, port: 0, enableMdns: false, sweepIntervalMs: 50 });
    await gateway.start();

    // Spawn a real dummy child process to own a dynamic route
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
      stdio: 'ignore'
    });

    const client = new GatewayControlClient({ gatewayDir: gwDir });
    try {
      const reg1 = await client.request('registerDynamic', {
        domain: 'studio.webspresso.localhost',
        routeName: 'studio',
        target: 'http://127.0.0.1:5173',
        projectRoot: path.join(tmpDir, 'worktree-1'),
        instanceId: 'child-inst-1',
        pid: child.pid
      });
      assert.equal(reg1.ok, true);

      // While child is alive, a second worktree receives DOMAIN_CONFLICT with owner details
      const conflict = await client.request('registerDynamic', {
        domain: 'studio.webspresso.localhost',
        routeName: 'studio',
        target: 'http://127.0.0.1:5174',
        projectRoot: path.join(tmpDir, 'worktree-2'),
        instanceId: 'child-inst-2',
        pid: process.pid
      });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.code, 'DOMAIN_CONFLICT');
      assert.equal(conflict.conflict.projectRoot, path.join(tmpDir, 'worktree-1'));
      assert.equal(conflict.conflict.target, 'http://127.0.0.1:5173');

      // Hard-kill the owning process with SIGKILL (no graceful unregister possible)
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;

      // Second worktree can now reclaim the domain immediately without waiting forever
      const reclaim = await client.request('registerDynamic', {
        domain: 'studio.webspresso.localhost',
        routeName: 'studio',
        target: 'http://127.0.0.1:5174',
        projectRoot: path.join(tmpDir, 'worktree-2'),
        instanceId: 'child-inst-2',
        pid: process.pid
      });
      assert.equal(reclaim.ok, true);
      assert.equal(reclaim.route.projectRoot, path.join(tmpDir, 'worktree-2'));
      assert.equal(reclaim.route.target, 'http://127.0.0.1:5174');
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
  });

  test('parallel registrations from distinct projects never lose routes', async () => {
    const gwDir = path.join(tmpDir, 'gw');
    gateway = new GatewayServer({ gatewayDir: gwDir, port: 0, enableMdns: false });
    await gateway.start();

    const client = new GatewayControlClient({ gatewayDir: gwDir });
    const count = 8;
    const results = await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        client.request('registerDynamic', {
          domain: `app-${idx}.webspresso.localhost`,
          routeName: `app-${idx}`,
          target: `http://127.0.0.1:${5200 + idx}`,
          projectRoot: path.join(tmpDir, `proj-${idx}`),
          instanceId: `inst-${idx}`,
          pid: process.pid
        })
      )
    );

    for (const r of results) {
      assert.equal(r.ok, true);
    }

    const listed = await client.request('listRoutes');
    assert.equal(listed.routes.length, count);
  });
});
