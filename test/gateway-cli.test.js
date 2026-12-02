import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { runCli } from '../src/cli.js';
import { formatGatewayPortError, runGatewayDoctor, stopGatewayDaemon } from '../src/gateway/index.js';
import { listServices, resetCommandRunner, setCommandRunner } from '../src/index.js';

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

function httpGet(port, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/', headers: { host: hostHeader } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function captureCli(argv) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => err.push(args.join(' '));
  try {
    await runCli(argv);
    return { stdout: out.join('\n'), stderr: err.join('\n'), exitCode: process.exitCode ?? 0 };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExitCode;
  }
}

describe('Gateway CLI Lifecycle, Doctor Diagnostics & Core Service Isolation', () => {
  let tmpDir;
  let gwDir;
  let servers;
  let origXdg;
  let origGwDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitup-gw-cli-'));
    gwDir = path.join(tmpDir, 'gateway');
    servers = [];
    origXdg = process.env.XDG_CONFIG_HOME;
    origGwDir = process.env.UNITUP_GATEWAY_DIR;
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'xdg');
    process.env.UNITUP_GATEWAY_DIR = gwDir;

    setCommandRunner(async () => ({ code: 0, stdout: '', stderr: '' }));
  });

  afterEach(async () => {
    try {
      await stopGatewayDaemon({ gatewayDir: gwDir });
    } catch {
      // ignore
    }
    for (const s of servers) {
      await closeServer(s);
    }
    resetCommandRunner();
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdg;
    if (origGwDir === undefined) delete process.env.UNITUP_GATEWAY_DIR;
    else process.env.UNITUP_GATEWAY_DIR = origGwDir;

    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('gateway setup/start/apply/routes/status/doctor/stop work end-to-end without affecting upstream app or core services', async () => {
    // Start a real upstream API app
    const apiApp = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('DIRECT-AND-PROXIED-API');
    });
    servers.push(apiApp);
    const apiPort = await listenEphemeral(apiApp);

    // Reserve a closed port to test doctor reporting unreachable upstream
    const tempDead = http.createServer();
    const deadPort = await listenEphemeral(tempDead);
    await closeServer(tempDead);

    // Find a free port for the gateway daemon
    const tempGw = http.createServer();
    const gwPort = await listenEphemeral(tempGw);
    await closeServer(tempGw);

    const projDir = path.join(tmpDir, 'project');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'unitup.config.json'),
      JSON.stringify({
        routes: {
          api: { domain: 'api.webspresso.localhost', target: `http://127.0.0.1:${apiPort}` },
          closedApi: { domain: 'down.webspresso.localhost', target: `http://127.0.0.1:${deadPort}` },
          custom: { domain: 'otelia.test', target: `http://127.0.0.1:${apiPort}` }
        }
      })
    );

    const hostsFixture = path.join(tmpDir, 'hosts');
    fs.writeFileSync(hostsFixture, '127.0.0.1 localhost\n', 'utf8');

    // 1. Setup saves machine port & manages custom hosts in fixture
    const setupRes = await captureCli([
      'gateway',
      'setup',
      '--port',
      String(gwPort),
      '--cwd',
      projDir,
      '--hosts-file',
      hostsFixture
    ]);
    assert.equal(setupRes.exitCode, 0);
    assert.match(setupRes.stdout, new RegExp(`port: ${gwPort}`));
    assert.match(fs.readFileSync(hostsFixture, 'utf8'), /127\.0\.0\.1 otelia\.test/);

    // 2. Start detached gateway daemon
    const startRes = await captureCli(['gateway', 'start', '--json']);
    assert.equal(startRes.exitCode, 0);
    const startJson = JSON.parse(startRes.stdout);
    assert.equal(startJson.running, true);
    assert.equal(startJson.port, gwPort);

    // Core service registry MUST remain completely untouched!
    const coreServices = await listServices();
    assert.equal(coreServices.length, 0, 'Gateway must NEVER be registered in Unitup core services');

    // 3. Apply static routes
    const applyRes = await captureCli(['gateway', 'apply', '--cwd', projDir]);
    assert.equal(applyRes.exitCode, 0);
    assert.match(applyRes.stdout, new RegExp(`http://api\\.webspresso\\.localhost:${gwPort}`));

    // Traffic flows through gateway
    const proxied = await httpGet(gwPort, `api.webspresso.localhost:${gwPort}`);
    assert.equal(proxied.statusCode, 200);
    assert.equal(proxied.body, 'DIRECT-AND-PROXIED-API');

    // 4. `unitup gateway routes` displays URL, UPSTREAM, PROJECT, SCOPE, STATUS
    const routesRes = await captureCli(['gateway', 'routes']);
    assert.equal(routesRes.exitCode, 0);
    assert.match(routesRes.stdout, /URL\s+UPSTREAM\s+PROJECT\s+SCOPE\s+STATUS/);
    assert.match(routesRes.stdout, new RegExp(`http://api\\.webspresso\\.localhost:${gwPort}`));
    assert.match(routesRes.stdout, new RegExp(`http://127\\.0\\.0\\.1:${apiPort}`));
    assert.ok(routesRes.stdout.includes(projDir));

    // 5. `unitup gateway status` reports running daemon
    const statusRes = await captureCli(['gateway', 'status']);
    assert.equal(statusRes.exitCode, 0);
    assert.match(statusRes.stdout, /Status: running/);
    assert.match(statusRes.stdout, new RegExp(`Port: ${gwPort}`));

    // 6. `unitup gateway doctor` separates DNS resolution, route match, and unreachable upstream host+port
    const doc = await runGatewayDoctor({
      cwd: projDir,
      gatewayDir: gwDir,
      hostsPath: hostsFixture,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }]
    });
    assert.equal(doc.gateway.running, true);
    const downDiag = doc.routes.find((r) => r.domain === 'down.webspresso.localhost');
    assert.equal(downDiag.resolution.ok, true);
    assert.equal(downDiag.routeMatch.ok, true);
    assert.equal(downDiag.upstream.ok, false);
    assert.equal(downDiag.upstream.port, deadPort);
    assert.match(downDiag.upstream.detail, new RegExp(`127\\.0\\.0\\.1:${deadPort}`));

    const upDiag = doc.routes.find((r) => r.domain === 'api.webspresso.localhost');
    assert.equal(upDiag.resolution.ok, true);
    assert.equal(upDiag.routeMatch.ok, true);
    assert.equal(upDiag.upstream.ok, true);

    // 7. `unitup gateway stop` stops gateway, leaves upstream app reachable directly on its own port, and core services unchanged
    const stopRes = await captureCli(['gateway', 'stop']);
    assert.equal(stopRes.exitCode, 0);
    assert.match(stopRes.stdout, /Unitup gateway stopped/);

    const directAfterStop = await httpGet(apiPort, '127.0.0.1');
    assert.equal(directAfterStop.statusCode, 200);
    assert.equal(directAfterStop.body, 'DIRECT-AND-PROXIED-API');

    const coreServicesAfter = await listServices();
    assert.equal(coreServicesAfter.length, 0);
  });

  test('formatGatewayPortError reports clear reason and alternative --port command for EACCES and EADDRINUSE', () => {
    const permErr = formatGatewayPortError(Object.assign(new Error('eacces'), { code: 'EACCES' }), 80);
    assert.match(permErr.message, /port 80.*permission denied/i);
    assert.match(permErr.message, /unitup gateway start --port 8080/);

    const inUseErr = formatGatewayPortError(Object.assign(new Error('eaddrinuse'), { code: 'EADDRINUSE' }), 80);
    assert.match(inUseErr.message, /port 80.*already in use/i);
    assert.match(inUseErr.message, /unitup gateway start --port 8080/);
  });
});
