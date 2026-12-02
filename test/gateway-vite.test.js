import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { GatewayControlClient, GatewayServer } from '../src/gateway/index.js';
import { mergeAllowedHosts, unitup } from '../src/vite.js';

const execFileAsync = promisify(execFile);

function httpGet(port, hostHeader, reqPath = '/') {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, headers: { host: hostHeader } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function listenEphemeral(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

async function waitFor(fn, timeoutMs = 3000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe('unitup/vite Plugin & Package Boundary Tests', () => {
  let tmpDir;
  let gateway;
  let servers;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitup-vite-test-'));
    servers = [];
  });

  afterEach(async () => {
    if (gateway) {
      await gateway.close();
      gateway = null;
    }
    for (const s of servers) {
      await closeServer(s);
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('importing main unitup package does not start gateway or load vite/mdns modules', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const indexSrc = fs.readFileSync(path.join(repoRoot, 'src/index.js'), 'utf8');
    assert.ok(!indexSrc.includes('gateway/'), 'src/index.js must not import gateway modules');
    assert.ok(!indexSrc.includes('vite'), 'src/index.js must not import vite modules');
    assert.ok(!indexSrc.includes('mdns'), 'src/index.js must not import mdns modules');

    const probeScript = `
      const pkg = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, 'src/index.js')).href)});
      if (typeof pkg.defineConfig !== 'function') throw new Error('defineConfig missing');
      const active = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];
      const hasServer = active.some((r) => r === 'TCPServerWrap' || r === 'PipeServerWrap' || r === 'UDPWrap');
      process.stdout.write(JSON.stringify({ ok: true, hasDefineConfig: true, hasServer }));
    `;
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: repoRoot,
      timeout: 5000
    });
    assert.deepEqual(JSON.parse(stdout), { ok: true, hasDefineConfig: true, hasServer: false });
  });

  test('mergeAllowedHosts merges domain while preserving user allowedHosts and HMR settings', async () => {
    assert.deepEqual(mergeAllowedHosts(undefined, 'studio.webspresso.localhost'), ['studio.webspresso.localhost']);
    assert.deepEqual(mergeAllowedHosts(['custom.local'], 'studio.webspresso.localhost'), [
      'custom.local',
      'studio.webspresso.localhost'
    ]);
    assert.deepEqual(mergeAllowedHosts(['studio.webspresso.localhost'], 'studio.webspresso.localhost'), [
      'studio.webspresso.localhost'
    ]);
    assert.equal(mergeAllowedHosts(true, 'studio.webspresso.localhost'), true);

    const projDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'unitup.config.json'),
      JSON.stringify({ routes: { studio: { domain: 'studio.webspresso.localhost' } } })
    );

    const plugin = unitup();
    assert.equal(plugin.apply, 'serve');

    const userHmr = { overlay: false, path: '/custom-hmr' };
    const patch = await plugin.config(
      { root: projDir, server: { allowedHosts: ['existing.test'], hmr: userHmr } },
      { command: 'serve' }
    );
    assert.deepEqual(patch.server.allowedHosts, ['existing.test', 'studio.webspresso.localhost']);
    if ('hmr' in patch.server) {
      assert.deepEqual(patch.server.hmr, userHmr, 'Must preserve user HMR settings unchanged');
    }

    // During vite build, plugin does nothing (no config patch, no gateway connection, no timers)
    const buildPlugin = unitup();
    const buildPatch = await buildPlugin.config({ root: projDir }, { command: 'build' });
    assert.equal(buildPatch, undefined);
    buildPlugin.configResolved({ command: 'build', root: projDir });
    const fakeServer = http.createServer();
    servers.push(fakeServer);
    await listenEphemeral(fakeServer);
    // Should be a complete no-op during build
    buildPlugin.configureServer({ httpServer: fakeServer, config: { root: projDir } });
  });

  test('registers actual listening port from httpServer.address() when preferred port is busy, and applies hybrid static API route', async () => {
    const gwDir = path.join(tmpDir, 'gw');
    const projDir = path.join(tmpDir, 'hybrid-proj');
    fs.mkdirSync(projDir, { recursive: true });

    // Start fixed API server
    const apiServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('API-OK');
    });
    servers.push(apiServer);
    const apiPort = await listenEphemeral(apiServer);

    fs.writeFileSync(
      path.join(projDir, 'unitup.config.json'),
      JSON.stringify({
        routes: {
          studio: { domain: 'studio.webspresso.localhost' },
          api: { domain: 'api.webspresso.localhost', target: `http://127.0.0.1:${apiPort}` }
        }
      })
    );

    // Occupy preferred port to simulate Vite auto-picking a different actual port
    const blocker = http.createServer();
    servers.push(blocker);
    const preferredBusyPort = await listenEphemeral(blocker);

    // Start Vite-like dev HTTP server on a DIFFERENT actual port (0.0.0.0 wildcard)
    const viteHttp = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('VITE-ACTUAL-PORT-OK');
    });
    servers.push(viteHttp);

    gateway = new GatewayServer({ gatewayDir: gwDir, port: 0, enableMdns: false });
    const gwStatus = await gateway.start();

    const logs = [];
    const plugin = unitup({
      gatewayDir: gwDir,
      heartbeatIntervalMs: 100,
      backoffInitialMs: 30,
      backoffMaxMs: 100,
      logger: {
        info: (m) => logs.push({ level: 'info', m }),
        warn: (m) => logs.push({ level: 'warn', m }),
        error: (m) => logs.push({ level: 'error', m })
      }
    });

    await plugin.config({ root: projDir, server: { port: preferredBusyPort } }, { command: 'serve' });
    plugin.configResolved({ command: 'serve', root: projDir });
    plugin.configureServer({
      httpServer: viteHttp,
      config: { root: projDir, server: { port: preferredBusyPort } }
    });

    const actualVitePort = await listenEphemeral(viteHttp, '0.0.0.0');
    assert.notEqual(actualVitePort, preferredBusyPort);

    // Wait for registration & static apply
    const client = new GatewayControlClient({ gatewayDir: gwDir });
    await waitFor(async () => {
      const { routes } = await client.request('listRoutes');
      return routes.length === 2;
    });

    // Both dynamic Vite app AND static API are served through gateway!
    const studioRes = await httpGet(gwStatus.port, `studio.webspresso.localhost:${gwStatus.port}`);
    assert.equal(studioRes.statusCode, 200);
    assert.equal(studioRes.body, 'VITE-ACTUAL-PORT-OK');

    const apiRes = await httpGet(gwStatus.port, `api.webspresso.localhost:${gwStatus.port}`);
    assert.equal(apiRes.statusCode, 200);
    assert.equal(apiRes.body, 'API-OK');

    // Verify logged URL includes non-80 gateway port
    assert.ok(
      logs.some((l) => l.m.includes(`http://studio.webspresso.localhost:${gwStatus.port}`)),
      `Expected gateway URL with port in logs: ${JSON.stringify(logs)}`
    );

    // Closing API does not affect Vite traffic
    await closeServer(apiServer);
    const apiDown = await httpGet(gwStatus.port, 'api.webspresso.localhost');
    assert.equal(apiDown.statusCode, 502);
    const studioStillOk = await httpGet(gwStatus.port, 'studio.webspresso.localhost');
    assert.equal(studioStillOk.statusCode, 200);

    // Closing Vite cleanly unregisters dynamic route while keeping static route registered
    await closeServer(viteHttp);
    await waitFor(async () => {
      const { routes } = await client.request('listRoutes');
      return routes.length === 1 && routes[0].domain === 'api.webspresso.localhost';
    });
  });

  test('continues when gateway is offline (logs once), auto-connects when gateway starts, survives gateway restart, and handles Vite restart & conflicts', async () => {
    const gwDir = path.join(tmpDir, 'gw');
    const projA = path.join(tmpDir, 'proj-a');
    const projB = path.join(tmpDir, 'proj-b');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    fs.writeFileSync(
      path.join(projA, 'unitup.config.json'),
      JSON.stringify({ routes: { studio: { domain: 'studio.webspresso.localhost' } } })
    );
    fs.writeFileSync(
      path.join(projB, 'unitup.config.json'),
      JSON.stringify({ routes: { studio: { domain: 'studio.webspresso.localhost' } } })
    );

    const viteA = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('VITE-A');
    });
    servers.push(viteA);

    const logsA = [];
    const pluginA = unitup({
      gatewayDir: gwDir,
      heartbeatIntervalMs: 60,
      backoffInitialMs: 30,
      backoffMaxMs: 80,
      logger: {
        info: (m) => logsA.push({ level: 'info', m }),
        warn: (m) => logsA.push({ level: 'warn', m }),
        error: (m) => logsA.push({ level: 'error', m })
      }
    });

    await pluginA.config({ root: projA }, { command: 'serve' });
    pluginA.configureServer({ httpServer: viteA, config: { root: projA } });
    const portA = await listenEphemeral(viteA);

    // Wait a couple of retry intervals while gateway is offline
    await new Promise((r) => setTimeout(r, 150));

    // Offline warning logged exactly ONCE with direct Vite URL and gateway start command
    const offlineWarns = logsA.filter((l) => l.level === 'warn' && l.m.includes('Gateway is not running'));
    assert.equal(offlineWarns.length, 1);
    assert.match(offlineWarns[0].m, new RegExp(`http://127\\.0\\.0\\.1:${portA}`));
    assert.match(offlineWarns[0].m, /unitup gateway start/);

    // Now start gateway AFTER Vite is already running -> Vite auto-connects without restart!
    gateway = new GatewayServer({ gatewayDir: gwDir, port: 0, enableMdns: false });
    let gwStatus = await gateway.start();

    const client = new GatewayControlClient({ gatewayDir: gwDir });
    await waitFor(async () => {
      const { routes } = await client.request('listRoutes');
      return routes.some((r) => r.domain === 'studio.webspresso.localhost');
    });

    const firstHit = await httpGet(gwStatus.port, 'studio.webspresso.localhost');
    assert.equal(firstHit.body, 'VITE-A');

    // Restart gateway completely -> Vite detects loss and re-registers automatically!
    await gateway.close();
    gateway = new GatewayServer({ gatewayDir: gwDir, port: 0, enableMdns: false });
    gwStatus = await gateway.start();

    await waitFor(async () => {
      const { routes } = await client.request('listRoutes');
      return routes.some((r) => r.domain === 'studio.webspresso.localhost');
    });

    const afterGwRestart = await httpGet(gwStatus.port, 'studio.webspresso.localhost');
    assert.equal(afterGwRestart.body, 'VITE-A');

    // Second project B attempts to claim the same domain -> active owner A preserved, B logs owner project + target
    const viteB = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('VITE-B');
    });
    servers.push(viteB);

    const logsB = [];
    const pluginB = unitup({
      gatewayDir: gwDir,
      heartbeatIntervalMs: 100,
      backoffInitialMs: 40,
      backoffMaxMs: 100,
      logger: {
        info: (m) => logsB.push({ level: 'info', m }),
        warn: (m) => logsB.push({ level: 'warn', m }),
        error: (m) => logsB.push({ level: 'error', m })
      }
    });
    await pluginB.config({ root: projB }, { command: 'serve' });
    pluginB.configureServer({ httpServer: viteB, config: { root: projB } });
    await listenEphemeral(viteB);

    await waitFor(() => logsB.some((l) => l.level === 'warn' && l.m.includes('Domain conflict')));
    const conflictMsg = logsB.find((l) => l.m.includes('Domain conflict')).m;
    assert.ok(conflictMsg.includes(projA), 'Conflict warning must display owning project path');
    assert.ok(conflictMsg.includes(`http://127.0.0.1:${portA}`), 'Conflict warning must display owning target');

    // Traffic still goes to active owner A
    const stillA = await httpGet(gwStatus.port, 'studio.webspresso.localhost');
    assert.equal(stillA.body, 'VITE-A');

    // Simulate Vite A restart/config reload (close old httpServer, start new httpServer on new port)
    await closeServer(viteB);
    await closeServer(viteA);
    await waitFor(async () => {
      const { routes } = await client.request('listRoutes');
      return routes.length === 0;
    });

    const viteA2 = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('VITE-A-RELOADED');
    });
    servers.push(viteA2);
    await pluginA.config({ root: projA }, { command: 'serve' });
    pluginA.configureServer({ httpServer: viteA2, config: { root: projA } });
    await listenEphemeral(viteA2);

    await waitFor(async () => {
      const { routes } = await client.request('listRoutes');
      return routes.length === 1;
    });
    const reloadedHit = await httpGet(gwStatus.port, 'studio.webspresso.localhost');
    assert.equal(reloadedHit.body, 'VITE-A-RELOADED');
  });

  test('server.close() awaits unregister before immediate restart (no self-conflict) and custom domains log hosts hint without modifying hosts', async () => {
    const gwDir = path.join(tmpDir, 'gw');
    const projDir = path.join(tmpDir, 'custom-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const hostsFixture = path.join(tmpDir, 'hosts');
    const originalHosts = '127.0.0.1 localhost\n';
    fs.writeFileSync(hostsFixture, originalHosts, 'utf8');

    const configPath = path.join(projDir, 'unitup.config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        routes: {
          studio: { domain: 'otelia.test' }
        }
      })
    );

    gateway = new GatewayServer({ gatewayDir: gwDir, port: 0, enableMdns: false });
    const gwStatus = await gateway.start();

    const logs = [];
    const logger = {
      info: (m) => logs.push({ level: 'info', m }),
      warn: (m) => logs.push({ level: 'warn', m }),
      error: (m) => logs.push({ level: 'error', m })
    };

    const plugin = unitup({
      gatewayDir: gwDir,
      hostsPath: hostsFixture,
      heartbeatIntervalMs: 100,
      backoffInitialMs: 30,
      backoffMaxMs: 80,
      logger
    });

    const http1 = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('GEN-1');
    });
    servers.push(http1);

    let restartCalls = 0;
    const watcherListeners = new Map();
    const fakeVite1 = {
      httpServer: http1,
      config: { root: projDir },
      close: () => closeServer(http1),
      restart: async () => {
        restartCalls += 1;
      },
      watcher: {
        add: () => {},
        on: (evt, fn) => watcherListeners.set(evt, fn),
        off: (evt) => watcherListeners.delete(evt)
      }
    };

    await plugin.config({ root: projDir }, { command: 'serve' });
    plugin.configureServer(fakeVite1);
    await listenEphemeral(http1);

    await waitFor(() => fakeVite1.__unitupGateway.isConnected());

    // Custom domain logs a non-privileged hint and NEVER writes to hosts file
    assert.ok(logs.some((l) => l.level === 'warn' && l.m.includes('unitup gateway hosts add otelia.test')));
    assert.equal(fs.readFileSync(hostsFixture, 'utf8'), originalHosts);

    // Config file watch triggers server.restart()
    watcherListeners.get('change')?.(configPath);
    assert.equal(restartCalls, 1);

    // Awaiting server.close() completes unregister BEFORE the new server starts -> zero self-conflict!
    await fakeVite1.close();

    const http2 = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('GEN-2');
    });
    servers.push(http2);
    const fakeVite2 = {
      httpServer: http2,
      config: { root: projDir },
      close: () => closeServer(http2)
    };
    await plugin.config({ root: projDir }, { command: 'serve' });
    plugin.configureServer(fakeVite2);
    await listenEphemeral(http2);

    await waitFor(() => fakeVite2.__unitupGateway.isConnected());
    assert.ok(!logs.some((l) => l.m.includes('Domain conflict')), 'Immediate restart must not trigger self-conflict');

    const hit = await httpGet(gwStatus.port, 'otelia.test');
    assert.equal(hit.statusCode, 200);
    assert.equal(hit.body, 'GEN-2');
    await fakeVite2.close();
  });
});
