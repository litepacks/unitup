import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { GatewayControlClient, GatewayServer } from '../src/gateway/index.js';

function httpRequest({ host = '127.0.0.1', port, path: reqPath = '/', method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: host, port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function listenEphemeral(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    if (server._testSockets) {
      for (const s of server._testSockets) {
        if (!s.destroyed) s.destroy();
      }
      server._testSockets.clear();
    }
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

describe('Gateway Proxy: HTTP Streaming, SSE, WebSocket/HMR, 404/502, IPv6 & LAN Isolation', () => {
  let tmpDir;
  let gateway;
  let servers;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitup-gw-proxy-'));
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

  test('streams HTTP responses, SSE events, returns 404 for unknown hosts and 502 for dead upstreams without cross-route impact', async () => {
    // Healthy app A (supports streaming & SSE)
    let sseUpstreamClosed = false;
    const appA = http.createServer((req, res) => {
      if (req.url === '/sse') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write('data: hello-1\n\n');
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.write('data: hello-2\n\n');
          }
        }, 40);
        req.on('close', () => {
          clearTimeout(timer);
          sseUpstreamClosed = true;
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          app: 'studio',
          host: req.headers.host,
          xfh: req.headers['x-forwarded-host'],
          url: req.url
        })
      );
    });
    servers.push(appA);
    const portA = await listenEphemeral(appA);

    // Ephemeral dead port for app B
    const tempB = http.createServer();
    const deadPortB = await listenEphemeral(tempB);
    await closeServer(tempB);

    gateway = new GatewayServer({ gatewayDir: tmpDir, port: 0, enableMdns: false });
    const status = await gateway.start();

    const client = new GatewayControlClient({ gatewayDir: tmpDir });
    await client.request('applyStatic', {
      projectRoot: tmpDir,
      routes: [
        {
          routeName: 'studio',
          domain: 'studio.webspresso.localhost',
          target: `http://127.0.0.1:${portA}`,
          scope: 'local'
        },
        {
          routeName: 'api',
          domain: 'api.webspresso.localhost',
          target: `http://127.0.0.1:${deadPortB}`,
          scope: 'local'
        }
      ]
    });

    // 1. Unknown hostname -> 404
    const unknown = await httpRequest({
      port: status.port,
      headers: { host: `unknown.webspresso.localhost:${status.port}` }
    });
    assert.equal(unknown.statusCode, 404);

    // 2. Registered unreachable upstream -> 502
    const badGw = await httpRequest({
      port: status.port,
      headers: { host: `api.webspresso.localhost:${status.port}` }
    });
    assert.equal(badGw.statusCode, 502);
    assert.match(badGw.body, /api\.webspresso\.localhost/);

    // 3. Healthy route unaffected by dead upstream
    const okRes = await httpRequest({
      port: status.port,
      path: '/hello?x=1',
      headers: { host: `studio.webspresso.localhost:${status.port}` }
    });
    assert.equal(okRes.statusCode, 200);
    const parsed = JSON.parse(okRes.body);
    assert.equal(parsed.app, 'studio');
    assert.equal(parsed.url, '/hello?x=1');
    assert.equal(parsed.xfh, `studio.webspresso.localhost:${status.port}`);

    // 4. SSE streaming delivers chunks incrementally and cleans up upstream on client close
    const receivedChunks = [];
    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: status.port,
          path: '/sse',
          headers: { host: 'studio.webspresso.localhost', accept: 'text/event-stream' }
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.on('data', (chunk) => {
            receivedChunks.push(chunk.toString('utf8'));
            if (receivedChunks.join('').includes('hello-2')) {
              req.destroy();
              resolve();
            }
          });
        }
      );
      req.on('error', (err) => {
        if (receivedChunks.join('').includes('hello-2')) resolve();
        else reject(err);
      });
      req.end();
    });

    assert.match(receivedChunks.join(''), /data: hello-1/);
    assert.match(receivedChunks.join(''), /data: hello-2/);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sseUpstreamClosed, true);

    // 5. IPv6 loopback listener (::1) works when available
    if (status.listeners.ipv6) {
      const v6Res = await httpRequest({
        host: '::1',
        port: status.port,
        path: '/ipv6',
        headers: { host: 'studio.webspresso.localhost' }
      });
      assert.equal(v6Res.statusCode, 200);
      assert.equal(JSON.parse(v6Res.body).url, '/ipv6');
    }
  });

  test('proxies WebSocket / Vite HMR upgrade connections across different gateway and upstream ports', async () => {
    // Upstream HTTP+WebSocket server mimicking Vite HMR upgrade
    const wsApp = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    wsApp._testSockets = new Set();
    wsApp.on('upgrade', (req, socket) => {
      wsApp._testSockets.add(socket);
      socket.once('close', () => wsApp._testSockets.delete(socket));
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          `X-Seen-Host: ${req.headers.host}`,
          `X-Seen-Proto: ${req.headers['sec-websocket-protocol'] || ''}`,
          '',
          ''
        ].join('\r\n')
      );
      socket.on('data', (buf) => {
        // Echo back HMR ping/update payload
        socket.write(Buffer.concat([Buffer.from('HMR-ACK:'), buf]));
      });
    });
    servers.push(wsApp);
    const wsPort = await listenEphemeral(wsApp);

    gateway = new GatewayServer({ gatewayDir: tmpDir, port: 0, enableMdns: false });
    const status = await gateway.start();
    assert.notEqual(status.port, wsPort);

    const client = new GatewayControlClient({ gatewayDir: tmpDir });
    await client.request('applyStatic', {
      projectRoot: tmpDir,
      routes: [
        {
          routeName: 'studio',
          domain: 'studio.webspresso.localhost',
          target: `http://127.0.0.1:${wsPort}`,
          scope: 'local'
        }
      ]
    });

    // Perform raw HTTP Upgrade through gateway
    const wsKey = crypto.randomBytes(16).toString('base64');
    const result = await new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: status.port }, () => {
        sock.write(
          [
            'GET /?token=hmr HTTP/1.1',
            `Host: studio.webspresso.localhost:${status.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${wsKey}`,
            'Sec-WebSocket-Version: 13',
            'Sec-WebSocket-Protocol: vite-hmr',
            '',
            ''
          ].join('\r\n')
        );
      });

      let stage = 'headers';
      let headerBuf = '';
      sock.on('data', (chunk) => {
        if (stage === 'headers') {
          headerBuf += chunk.toString('utf8');
          if (headerBuf.includes('\r\n\r\n')) {
            stage = 'frames';
            sock.write('update:App.tsx');
          }
        } else {
          const payload = chunk.toString('utf8');
          sock.destroy();
          resolve({ headers: headerBuf, payload });
        }
      });
      sock.on('error', reject);
    });

    assert.match(result.headers, /101 Switching Protocols/);
    assert.match(result.headers, new RegExp(`X-Seen-Host: studio\\.webspresso\\.localhost:${status.port}`));
    assert.match(result.headers, /X-Seen-Proto: vite-hmr/);
    assert.equal(result.payload, 'HMR-ACK:update:App.tsx');
  });

  test('LAN listener serves LAN-shared routes to loopback upstreams and strictly blocks machine-private routes even with forged Host header', async () => {
    const privateApp = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('SECRET-LOCAL-ONLY');
    });
    const sharedApp = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('PUBLIC-LAN-SHARED');
    });
    servers.push(privateApp, sharedApp);
    const privatePort = await listenEphemeral(privateApp, '127.0.0.1');
    const sharedPort = await listenEphemeral(sharedApp, '127.0.0.1');

    // Use a separate loopback/interface address or separate ephemeral LAN server to test strict scope enforcement
    // Bind LAN listener on 127.0.0.1 with a distinct port by starting with lanEnabled + explicit lanHost
    // Wait: on macOS/Linux/Windows, we can start GatewayServer with port: 0 and test LAN isolation cleanly via
    // _listenHttp('127.0.0.1', 0, 'lan') OR binding lanHost to an available non-loopback IPv4 interface if present.
    // Even better: test BOTH a real LAN server on 127.0.0.1:<separatePort> AND the actual GatewayServer LAN listener!
    gateway = new GatewayServer({ gatewayDir: tmpDir, port: 0, enableMdns: false, lanAutoStart: false });
    const status = await gateway.start();

    // Attach an explicit LAN listener on an ephemeral port bound to 127.0.0.1 so test works in offline sandboxes & all OSes
    const lanBound = await gateway._listenHttp('127.0.0.1', 0, 'lan', false);
    gateway.lanServer = lanBound.server;
    gateway.lanListeningHost = '127.0.0.1';
    gateway.lanListeningPort = lanBound.port;

    const client = new GatewayControlClient({ gatewayDir: tmpDir });
    await client.request('applyStatic', {
      projectRoot: tmpDir,
      routes: [
        {
          routeName: 'private',
          domain: 'studio.webspresso.localhost',
          target: `http://127.0.0.1:${privatePort}`,
          scope: 'local'
        },
        { routeName: 'shared', domain: 'studio.local', target: `http://127.0.0.1:${sharedPort}`, scope: 'lan' }
      ]
    });

    // Local listener serves BOTH private and shared routes
    const localPrivate = await httpRequest({
      port: status.port,
      headers: { host: 'studio.webspresso.localhost' }
    });
    assert.equal(localPrivate.statusCode, 200);
    assert.equal(localPrivate.body, 'SECRET-LOCAL-ONLY');

    const localShared = await httpRequest({
      port: status.port,
      headers: { host: 'studio.local' }
    });
    assert.equal(localShared.statusCode, 200);
    assert.equal(localShared.body, 'PUBLIC-LAN-SHARED');

    // LAN listener serves studio.local (proxying to loopback upstream 127.0.0.1:sharedPort)
    const lanShared = await httpRequest({
      port: lanBound.port,
      headers: { host: 'studio.local' }
    });
    assert.equal(lanShared.statusCode, 200);
    assert.equal(lanShared.body, 'PUBLIC-LAN-SHARED');

    // LAN client forging Host: studio.webspresso.localhost is strictly BLOCKED with 404!
    const lanSpoofed = await httpRequest({
      port: lanBound.port,
      headers: { host: 'studio.webspresso.localhost' }
    });
    assert.equal(lanSpoofed.statusCode, 404);
    assert.ok(!lanSpoofed.body.includes('SECRET-LOCAL-ONLY'));

    // LAN client attempting WebSocket upgrade to private route is also BLOCKED with 404!
    const wsSpoof = await new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: lanBound.port }, () => {
        sock.write(
          'GET / HTTP/1.1\r\nHost: studio.webspresso.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
        );
      });
      let data = '';
      sock.on('data', (c) => {
        data += c.toString('utf8');
      });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.match(wsSpoof, /404 Not Found/);
  });

  test('control IPC enforces per-instance auth token and Unix socket mode 0600', async () => {
    gateway = new GatewayServer({ gatewayDir: tmpDir, port: 0, enableMdns: false });
    const status = await gateway.start();

    if (process.platform !== 'win32') {
      const mode = fs.statSync(status.controlPath).mode & 0o777;
      assert.equal(mode, 0o600, 'Unix control socket must be owner-only (0600)');
    }

    const badClient = new GatewayControlClient({
      gatewayDir: tmpDir,
      controlPath: status.controlPath,
      token: 'wrong-token'
    });
    await assert.rejects(() => badClient.request('status'), /Unauthorized/);
  });
});
