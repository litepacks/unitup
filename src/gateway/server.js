import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { UnitupError } from '../errors.js';
import { getConfiguredGatewayPort, readGatewayConfig, validateDomain, validateTargetUrl } from './config.js';
import {
  DEFAULT_GATEWAY_PORT,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_SWEEP_INTERVAL_MS,
  FALLBACK_GATEWAY_PORT,
  GATEWAY_PROTOCOL_VERSION,
  formatGatewayUrl,
  getGatewayControlPath,
  getGatewayDir,
  getGatewayLogPath,
  getGatewayStatePath,
  normalizeHostname,
  unbracketHost
} from './constants.js';
import { GatewayControlClient, GatewayControlServer, readGatewayState } from './control.js';
import { RouteRegistry, defaultIsProcessAlive } from './registry.js';

/**
 * Formats a clear actionable error when binding the gateway HTTP port fails.
 *
 * @param {NodeJS.ErrnoException} err
 * @param {number} port
 * @returns {UnitupError}
 */
export function formatGatewayPortError(err, port) {
  const altPort = port === FALLBACK_GATEWAY_PORT ? 8081 : FALLBACK_GATEWAY_PORT;

  if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
    let platformHint = '';
    if (process.platform === 'linux') {
      platformHint =
        '\nTo allow port 80 without root on Linux, grant Node CAP_NET_BIND_SERVICE once:\n' +
        `  sudo setcap cap_net_bind_service=+ep "${process.execPath}"`;
    } else if (process.platform === 'darwin') {
      platformHint = '\nOn macOS, either start the gateway on an unprivileged port or configure a port 80 redirect.';
    } else if (process.platform === 'win32') {
      platformHint =
        '\nOn Windows, port 80 may require Administrator rights or disabling conflicting HTTP.sys listeners.';
    }

    return new UnitupError(
      `Cannot bind gateway on port ${port}: permission denied (${err.code}).\n` +
        `Start on an unprivileged port instead:\n` +
        `  unitup gateway start --port ${altPort}` +
        platformHint,
      'ERR_GATEWAY_PORT_PERMISSION'
    );
  }

  if (err && err.code === 'EADDRINUSE') {
    return new UnitupError(
      `Cannot bind gateway on port ${port}: port ${port} is already in use by another process (${err.code}).\n` +
        `Start the gateway on another port instead:\n` +
        `  unitup gateway start --port ${altPort}`,
      'ERR_GATEWAY_PORT_IN_USE'
    );
  }

  return new UnitupError(
    `Failed to bind gateway listener on port ${port}: ${err?.message || err}`,
    'ERR_GATEWAY_LISTEN'
  );
}

/**
 * Normalizes an incoming request URL into an origin-form path so the gateway
 * can never be abused as an open forward proxy.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
function toOriginFormPath(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '/';
  if (rawUrl.startsWith('/')) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.pathname || '/'}${parsed.search || ''}`;
  } catch {
    return '/';
  }
}

/**
 * Local reverse-proxy gateway server routing traffic by Host header across projects.
 * Owns its own route registry, local control IPC, local IPv4/IPv6 listeners,
 * optional isolated LAN listener, and lazy-loaded mDNS responder.
 */
export class GatewayServer {
  /**
   * @param {object} [options]
   * @param {string} [options.gatewayDir]
   * @param {number} [options.port]
   * @param {boolean} [options.enableIpv6=true]
   * @param {boolean} [options.lanEnabled=false]
   * @param {string|null} [options.lanHost=null]
   * @param {string|null} [options.lanInterface=null]
   * @param {boolean} [options.lanAutoStart=true]
   * @param {boolean} [options.enableMdns=true]
   * @param {number} [options.leaseTtlMs]
   * @param {number} [options.sweepIntervalMs]
   * @param {function(number): boolean} [options.isProcessAlive]
   * @param {function(): number} [options.now]
   * @param {function(object): any} [options.mdnsFactory]
   */
  constructor(options = {}) {
    this.gatewayDir = getGatewayDir(options.gatewayDir);
    this.requestedPort = options.port !== undefined ? Number(options.port) : getConfiguredGatewayPort(this.gatewayDir);
    this.port = null;
    this.enableIpv6 = options.enableIpv6 !== false;
    this.lanEnabled = Boolean(options.lanEnabled || options.lanHost || options.lanInterface);
    this.lanHost = options.lanHost || null;
    this.lanInterface = options.lanInterface || null;
    this.lanAutoStart = options.lanAutoStart !== false;
    this.enableMdns = options.enableMdns !== false;
    this.mdnsFactory = options.mdnsFactory || null;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;

    this.registry = new RouteRegistry({
      leaseTtlMs: options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
      isProcessAlive: options.isProcessAlive,
      now: options.now
    });

    this.localIpv4Server = null;
    this.localIpv6Server = null;
    this.lanServer = null;
    this.lanListeningHost = null;
    this.lanListeningPort = null;
    this.lanListeningInterface = null;
    this.lanError = null;
    this.mdnsResponder = null;
    this.mdnsError = null;

    this.controlServer = null;
    this.controlPath = options.controlPath || getGatewayControlPath(this.gatewayDir);
    this.token = options.token || null;

    this.startedAt = null;
    this.running = false;
    this._closing = false;
    this._sweepTimer = null;
    this._upgradeSockets = new Set();
    this._onStopRequested = options.onStopRequested || null;
  }

  /**
   * Starts local HTTP listeners (IPv4 + IPv6 loopback), optional LAN listener, and user-scoped control IPC.
   */
  async start() {
    if (this.running) return this.getStatus();

    this._closing = false;
    if (!fs.existsSync(this.gatewayDir)) {
      fs.mkdirSync(this.gatewayDir, { recursive: true, mode: 0o700 });
    }

    // 1. Bind local IPv4 loopback listener (127.0.0.1)
    try {
      const v4 = await this._listenHttp('127.0.0.1', this.requestedPort, 'local', false);
      this.localIpv4Server = v4.server;
      this.port = v4.port;
    } catch (err) {
      throw formatGatewayPortError(err, this.requestedPort);
    }

    // 2. Bind local IPv6 loopback listener (::1, ipv6Only: true) when available
    if (this.enableIpv6) {
      try {
        const v6 = await this._listenHttp('::1', this.port, 'local', true);
        this.localIpv6Server = v6.server;
      } catch (err) {
        // Ignore unavailable IPv6 stack or ephemeral random port collision on ::1
        const ignorable =
          err?.code === 'EADDRNOTAVAIL' ||
          err?.code === 'EAFNOSUPPORT' ||
          err?.code === 'EPROTONOSUPPORT' ||
          (this.requestedPort === 0 && err?.code === 'EADDRINUSE');
        if (!ignorable) {
          await this._closeServer(this.localIpv4Server);
          this.localIpv4Server = null;
          throw formatGatewayPortError(err, this.port);
        }
      }
    }

    // 3. Optionally start LAN listener upfront if configured
    if (this.lanEnabled) {
      await this._ensureLanListener(this.lanInterface, this.lanHost);
    }

    // 4. Start user-scoped control IPC server
    this.controlServer = new GatewayControlServer({
      gatewayDir: this.gatewayDir,
      controlPath: this.controlPath,
      token: this.token || undefined,
      handler: (msg) => this._handleControlMessage(msg)
    });

    try {
      const ctrl = await this.controlServer.start();
      this.controlPath = ctrl.controlPath;
      this.token = ctrl.token;
    } catch (err) {
      await this.close();
      throw err;
    }

    this.startedAt = new Date().toISOString();
    this.running = true;
    this._persistState();

    // 5. Start stale dynamic lease sweep timer
    if (this.sweepIntervalMs > 0) {
      this._sweepTimer = setInterval(() => {
        const evicted = this.registry.pruneStaleLeases();
        if (evicted.length > 0) {
          this._syncLanAndMdns().catch(() => {});
        }
      }, this.sweepIntervalMs);
      if (typeof this._sweepTimer.unref === 'function') {
        this._sweepTimer.unref();
      }
    }

    return this.getStatus();
  }

  /**
   * Creates and binds an HTTP/WebSocket server for the given host and listener scope.
   *
   * @param {string} host
   * @param {number} port
   * @param {'local'|'lan'} listenerScope
   * @param {boolean} ipv6Only
   * @returns {Promise<{ server: http.Server, port: number, host: string }>}
   */
  _listenHttp(host, port, listenerScope, ipv6Only = false) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handleHttpRequest(req, res, listenerScope);
      });

      server.on('upgrade', (req, clientSocket, head) => {
        this._handleUpgrade(req, clientSocket, head, listenerScope);
      });

      server.once('error', reject);
      server.listen({ host, port, ipv6Only }, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        const actualPort = addr && typeof addr === 'object' ? addr.port : port;
        resolve({ server, port: actualPort, host });
      });
    });
  }

  /**
   * Ensures the isolated LAN listener is bound on the chosen interface address.
   * Lazy-loads src/gateway/mdns.js only when LAN is actually used.
   *
   * @param {string|null} [preferredInterface]
   * @param {string|null} [explicitHost]
   */
  async _ensureLanListener(preferredInterface = null, explicitHost = null) {
    if (this.lanServer) return true;

    try {
      let host = explicitHost || this.lanHost;
      let ifaceName = preferredInterface || this.lanInterface;

      if (!host) {
        const { selectLanInterface } = await import('./mdns.js');
        const selected = selectLanInterface(ifaceName);
        if (!selected) {
          this.lanError = 'No active non-loopback IPv4 LAN interface available.';
          return false;
        }
        host = selected.address;
        ifaceName = selected.name;
      }

      const lanPort = this.port ?? this.requestedPort;
      const bound = await this._listenHttp(host, lanPort, 'lan', false);
      this.lanServer = bound.server;
      this.lanListeningHost = host;
      this.lanListeningPort = bound.port;
      this.lanListeningInterface = ifaceName || null;
      this.lanError = null;
      this._persistState();
      return true;
    } catch (err) {
      this.lanError = err?.message || String(err);
      return false;
    }
  }

  /**
   * Synchronizes LAN listener and lazy-loaded mDNS announcements with active LAN routes.
   */
  async _syncLanAndMdns() {
    const routes = this.registry.listRoutes();
    const lanRoutes = routes.filter((r) => r.scope === 'lan');
    const mdnsDomains = routes.filter((r) => r.scope === 'lan' && r.domain.endsWith('.local')).map((r) => r.domain);

    if (lanRoutes.length > 0 && !this.lanServer && this.lanAutoStart) {
      const requestedIface = lanRoutes.find((r) => r.lanInterface)?.lanInterface || this.lanInterface;
      await this._ensureLanListener(requestedIface, this.lanHost);
    }

    if (!this.enableMdns) return;

    if (mdnsDomains.length > 0 && this.lanListeningHost) {
      if (!this.mdnsResponder) {
        try {
          const mdnsMod = await import('./mdns.js');
          this.mdnsResponder = this.mdnsFactory
            ? this.mdnsFactory({
                address: this.lanListeningHost,
                interfaceName: this.lanListeningInterface
              })
            : new mdnsMod.MdnsResponder({
                address: this.lanListeningHost,
                interfaceName: this.lanListeningInterface
              });
          await this.mdnsResponder.start();
          this.mdnsError = null;
        } catch (err) {
          this.mdnsError = err?.message || String(err);
          this.mdnsResponder = null;
        }
      }
      if (this.mdnsResponder) {
        this.mdnsResponder.syncDomains(mdnsDomains);
      }
    } else if (this.mdnsResponder) {
      this.mdnsResponder.syncDomains([]);
    }
  }

  /**
   * Handles incoming HTTP requests (including streaming responses and SSE).
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {'local'|'lan'} listenerScope
   */
  _handleHttpRequest(req, res, listenerScope) {
    const hostHeader = req.headers.host || '';
    const route = this.registry.matchHost(hostHeader, { listenerScope });

    if (!route) {
      const cleanHost = normalizeHostname(hostHeader) || 'unknown';
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`404 Not Found: No unitup gateway route registered for host "${cleanHost}".\n`);
      return;
    }

    let targetUrl;
    try {
      targetUrl = new URL(route.target);
    } catch {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`502 Bad Gateway: Invalid upstream target "${route.target}" for "${route.domain}".\n`);
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const upstreamPort = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
    const upstreamHost = unbracketHost(targetUrl.hostname);

    const forwardedHeaders = { ...req.headers };
    const clientIp = req.socket?.remoteAddress || '127.0.0.1';
    const listenerPort = listenerScope === 'lan' ? this.lanListeningPort || this.port : this.port;
    forwardedHeaders['x-forwarded-for'] = forwardedHeaders['x-forwarded-for']
      ? `${forwardedHeaders['x-forwarded-for']}, ${clientIp}`
      : clientIp;
    forwardedHeaders['x-forwarded-proto'] = forwardedHeaders['x-forwarded-proto'] || 'http';
    forwardedHeaders['x-forwarded-host'] = hostHeader || route.domain;
    forwardedHeaders['x-forwarded-port'] = String(listenerPort || DEFAULT_GATEWAY_PORT);

    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }
    if (res.socket && typeof res.socket.setNoDelay === 'function') {
      res.socket.setNoDelay(true);
    }

    const transport = isHttps ? https : http;
    const proxyReq = transport.request(
      {
        hostname: upstreamHost,
        port: upstreamPort,
        method: req.method,
        path: toOriginFormPath(req.url),
        headers: forwardedHeaders
      },
      (proxyRes) => {
        if (res.writableEnded || res.destroyed) {
          proxyRes.resume();
          return;
        }
        res.writeHead(proxyRes.statusCode || 502, proxyRes.statusMessage, proxyRes.headers);
        const contentType = String(proxyRes.headers['content-type'] || '').toLowerCase();
        if (contentType.includes('text/event-stream') && typeof res.flushHeaders === 'function') {
          res.flushHeaders();
        }
        proxyRes.pipe(res);

        proxyRes.on('error', () => {
          if (!res.destroyed) res.destroy();
        });
      }
    );

    // Prevent Node default timeouts from cutting off long-lived SSE streams
    proxyReq.setTimeout(0);

    const onClientAbort = () => {
      if (!res.writableEnded && !proxyReq.destroyed) {
        proxyReq.destroy();
      }
    };

    req.on('aborted', onClientAbort);
    res.on('close', onClientAbort);

    req.on('error', () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    });

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(
          `502 Bad Gateway: Upstream "${route.target}" for "${route.domain}" is unreachable (${err.code || err.message}).\n`
        );
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    req.pipe(proxyReq);
  }

  /**
   * Handles HTTP Upgrade / WebSocket connections (including Vite HMR) by tunneling raw frames.
   *
   * @param {http.IncomingMessage} req
   * @param {net.Socket} clientSocket
   * @param {Buffer} head
   * @param {'local'|'lan'} listenerScope
   */
  _handleUpgrade(req, clientSocket, head, listenerScope) {
    const hostHeader = req.headers.host || '';
    const route = this.registry.matchHost(hostHeader, { listenerScope });

    if (!route) {
      if (!clientSocket.destroyed) {
        clientSocket.end(
          'HTTP/1.1 404 Not Found\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nNo unitup gateway route registered.\n'
        );
      }
      return;
    }

    let targetUrl;
    try {
      targetUrl = new URL(route.target);
    } catch {
      if (!clientSocket.destroyed) {
        clientSocket.end(
          'HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nInvalid upstream target.\n'
        );
      }
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const upstreamPort = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
    const upstreamHost = unbracketHost(targetUrl.hostname);

    let connected = false;
    let sentErrorResponse = false;
    const connectOpts = { host: upstreamHost, port: upstreamPort };
    const backendSocket = isHttps
      ? tls.connect({ ...connectOpts, servername: upstreamHost })
      : net.connect(connectOpts);

    this._upgradeSockets.add(clientSocket);
    this._upgradeSockets.add(backendSocket);

    if (typeof clientSocket.setNoDelay === 'function') clientSocket.setNoDelay(true);
    if (typeof backendSocket.setNoDelay === 'function') backendSocket.setNoDelay(true);

    const onConnect = () => {
      connected = true;
      const lines = [`${req.method} ${toOriginFormPath(req.url)} HTTP/${req.httpVersion}`];
      let hasXff = false;
      let hasXfp = false;
      let hasXfh = false;
      let hasXfpPort = false;
      const clientIp = clientSocket.remoteAddress || '127.0.0.1';
      const listenerPort = listenerScope === 'lan' ? this.lanListeningPort || this.port : this.port;

      if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const name = req.rawHeaders[i];
          const val = req.rawHeaders[i + 1];
          const lower = name.toLowerCase();
          if (lower === 'x-forwarded-for') {
            hasXff = true;
            lines.push(`${name}: ${val}, ${clientIp}`);
          } else {
            if (lower === 'x-forwarded-proto') hasXfp = true;
            if (lower === 'x-forwarded-host') hasXfh = true;
            if (lower === 'x-forwarded-port') hasXfpPort = true;
            lines.push(`${name}: ${val}`);
          }
        }
      } else {
        for (const [k, v] of Object.entries(req.headers)) {
          const lower = k.toLowerCase();
          if (lower === 'x-forwarded-proto') hasXfp = true;
          if (lower === 'x-forwarded-host') hasXfh = true;
          if (lower === 'x-forwarded-port') hasXfpPort = true;
          if (Array.isArray(v)) {
            for (const item of v) lines.push(`${k}: ${item}`);
          } else if (v !== undefined) {
            lines.push(`${k}: ${v}`);
          }
        }
      }

      if (!hasXff) lines.push(`X-Forwarded-For: ${clientIp}`);
      if (!hasXfp) lines.push('X-Forwarded-Proto: http');
      if (!hasXfh) lines.push(`X-Forwarded-Host: ${hostHeader || route.domain}`);
      if (!hasXfpPort) lines.push(`X-Forwarded-Port: ${listenerPort || DEFAULT_GATEWAY_PORT}`);

      backendSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) {
        backendSocket.write(head);
      }

      backendSocket.pipe(clientSocket);
      clientSocket.pipe(backendSocket);
    };

    backendSocket.once(isHttps ? 'secureConnect' : 'connect', onConnect);

    const closeBackend = () => {
      this._upgradeSockets.delete(clientSocket);
      this._upgradeSockets.delete(backendSocket);
      if (!backendSocket.destroyed) backendSocket.destroy();
    };
    const closeClient = () => {
      this._upgradeSockets.delete(clientSocket);
      this._upgradeSockets.delete(backendSocket);
      if (!sentErrorResponse && !clientSocket.destroyed) clientSocket.destroy();
    };

    clientSocket.once('error', closeBackend);
    clientSocket.once('close', closeBackend);

    backendSocket.once('error', () => {
      if (!connected && !clientSocket.destroyed) {
        sentErrorResponse = true;
        this._upgradeSockets.delete(clientSocket);
        this._upgradeSockets.delete(backendSocket);
        clientSocket.end(
          'HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nUpstream target unreachable.\n'
        );
      } else {
        closeClient();
      }
    });
    backendSocket.once('close', closeClient);
  }

  /**
   * Handles authenticated local IPC control commands.
   *
   * @param {object} msg
   */
  async _handleControlMessage(msg) {
    switch (msg.action) {
      case 'ping':
      case 'status':
        return this.getStatus();

      case 'listRoutes':
        return {
          port: this.port,
          routes: this.registry.listRoutes().map((r) => ({
            ...r,
            url: formatGatewayUrl(r.domain, this.port)
          }))
        };

      case 'registerDynamic': {
        const domain = validateDomain(msg.domain, msg.routeName || '');
        const target = validateTargetUrl(msg.target, msg.routeName || domain);
        const res = this.registry.registerDynamic({ ...msg, domain, target });
        if (res.ok) {
          await this._syncLanAndMdns();
          return {
            ...res,
            port: this.port,
            url: formatGatewayUrl(res.route.domain, this.port)
          };
        }
        return { ...res, port: this.port };
      }

      case 'unregisterDynamic': {
        const res = this.registry.unregisterDynamic(msg);
        if (res.removed) {
          await this._syncLanAndMdns();
        }
        return res;
      }

      case 'heartbeat':
        return {
          ...this.registry.heartbeat(msg),
          port: this.port
        };

      case 'applyStatic': {
        const sanitizedRoutes = Array.isArray(msg.routes)
          ? msg.routes.map((r) => ({
              ...r,
              domain: validateDomain(r.domain, r.routeName || r.name || ''),
              target: validateTargetUrl(r.target, r.routeName || r.name || r.domain)
            }))
          : [];
        const res = this.registry.applyStatic({ ...msg, routes: sanitizedRoutes });
        await this._syncLanAndMdns();
        return {
          ...res,
          port: this.port,
          applied: res.applied.map((r) => ({ ...r, url: formatGatewayUrl(r.domain, this.port) })),
          unchanged: res.unchanged.map((r) => ({ ...r, url: formatGatewayUrl(r.domain, this.port) })),
          removed: res.removed.map((r) => ({ ...r, url: formatGatewayUrl(r.domain, this.port) }))
        };
      }

      case 'stop': {
        setImmediate(() => {
          this.close()
            .then(() => {
              if (this._onStopRequested) this._onStopRequested();
            })
            .catch(() => {});
        });
        return { stopping: true, pid: process.pid };
      }

      default:
        throw new UnitupError(`Unknown gateway control action: "${msg.action}"`, 'ERR_UNKNOWN_ACTION');
    }
  }

  /**
   * Returns current gateway runtime status snapshot.
   */
  getStatus() {
    const routes = this.registry.listRoutes();
    const staticCount = routes.filter((r) => r.type === 'static').length;
    const dynamicCount = routes.filter((r) => r.type === 'dynamic').length;
    const lanCount = routes.filter((r) => r.scope === 'lan').length;

    return {
      running: this.running,
      pid: process.pid,
      port: this.port,
      startedAt: this.startedAt,
      uptimeMs: this.startedAt ? Math.max(0, Date.now() - new Date(this.startedAt).getTime()) : 0,
      controlPath: this.controlPath,
      listeners: {
        ipv4: this.localIpv4Server ? `127.0.0.1:${this.port}` : null,
        ipv6: this.localIpv6Server ? `[::1]:${this.port}` : null,
        lan: this.lanServer ? `${this.lanListeningHost}:${this.lanListeningPort}` : null
      },
      lan: {
        enabled: Boolean(this.lanServer),
        host: this.lanListeningHost,
        port: this.lanListeningPort,
        interface: this.lanListeningInterface,
        error: this.lanError,
        mdnsActive: Boolean(this.mdnsResponder && this.mdnsResponder.running),
        mdnsDomains: this.mdnsResponder ? Array.from(this.mdnsResponder.domains).sort() : [],
        mdnsError: this.mdnsError
      },
      routes: {
        total: routes.length,
        static: staticCount,
        dynamic: dynamicCount,
        lan: lanCount
      },
      protocolVersion: GATEWAY_PROTOCOL_VERSION
    };
  }

  /**
   * Writes live gateway metadata (including per-instance control token) with mode 0600.
   */
  _persistState() {
    const statePath = getGatewayStatePath(this.gatewayDir);
    const payload = {
      pid: process.pid,
      port: this.port,
      lanHost: this.lanListeningHost,
      lanPort: this.lanListeningPort,
      lanInterface: this.lanListeningInterface,
      controlPath: this.controlPath,
      token: this.token,
      startedAt: this.startedAt,
      protocolVersion: GATEWAY_PROTOCOL_VERSION
    };
    fs.writeFileSync(statePath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  /**
   * Removes state.json only if it belongs to this gateway instance.
   */
  _clearState() {
    const statePath = getGatewayStatePath(this.gatewayDir);
    try {
      const current = readGatewayState(this.gatewayDir);
      if (current && current.pid === process.pid && current.token === this.token) {
        fs.unlinkSync(statePath);
      }
    } catch {
      // ignore
    }
  }

  /**
   * @param {http.Server|null} server
   */
  async _closeServer(server) {
    if (!server) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }

  /**
   * Cleanly shuts down all listeners, mDNS responder, and control IPC without touching upstream processes.
   */
  async close() {
    if (this._closing) return;
    this._closing = true;
    this.running = false;

    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }

    if (this.mdnsResponder) {
      await this.mdnsResponder.stop();
      this.mdnsResponder = null;
    }

    for (const sock of this._upgradeSockets) {
      if (!sock.destroyed) sock.destroy();
    }
    this._upgradeSockets.clear();

    await Promise.all([
      this._closeServer(this.localIpv4Server),
      this._closeServer(this.localIpv6Server),
      this._closeServer(this.lanServer)
    ]);
    this.localIpv4Server = null;
    this.localIpv6Server = null;
    this.lanServer = null;

    if (this.controlServer) {
      await this.controlServer.close();
      this.controlServer = null;
    }

    this._clearState();
  }
}

/**
 * Checks the live status of the gateway on this machine.
 *
 * @param {{ gatewayDir?: string, timeoutMs?: number }} [options]
 * @returns {Promise<object>}
 */
export async function getGatewayStatus(options = {}) {
  const gatewayDir = getGatewayDir(options.gatewayDir);
  const client = new GatewayControlClient({ gatewayDir });
  const live = await client.ping(options.timeoutMs ?? 800);
  if (live) {
    return live;
  }

  const savedCfg = readGatewayConfig(gatewayDir);
  return {
    running: false,
    pid: null,
    port: savedCfg.port ?? DEFAULT_GATEWAY_PORT,
    startedAt: null,
    uptimeMs: 0,
    controlPath: getGatewayControlPath(gatewayDir),
    listeners: { ipv4: null, ipv6: null, lan: null },
    lan: {
      enabled: Boolean(savedCfg.lanEnabled),
      host: savedCfg.lanHost || null,
      port: null,
      interface: savedCfg.lanInterface || null,
      error: null,
      mdnsActive: false,
      mdnsDomains: [],
      mdnsError: null
    },
    routes: { total: 0, static: 0, dynamic: 0, lan: 0 },
    protocolVersion: GATEWAY_PROTOCOL_VERSION
  };
}

/**
 * Starts the gateway as a detached background process (NOT registered in core OS services).
 *
 * @param {object} [options]
 * @param {string} [options.gatewayDir]
 * @param {number} [options.port]
 * @param {boolean} [options.lan]
 * @param {string} [options.lanInterface]
 * @param {string} [options.lanHost]
 * @param {boolean} [options.enableMdns=true]
 * @param {number} [options.startupTimeoutMs=5000]
 * @returns {Promise<object>}
 */
export async function startGatewayDaemon(options = {}) {
  const gatewayDir = getGatewayDir(options.gatewayDir);
  const existing = await getGatewayStatus({ gatewayDir, timeoutMs: 500 });
  if (existing.running) {
    return { alreadyRunning: true, ...existing };
  }

  if (!fs.existsSync(gatewayDir)) {
    fs.mkdirSync(gatewayDir, { recursive: true, mode: 0o700 });
  }

  const savedCfg = readGatewayConfig(gatewayDir);
  const port = options.port !== undefined ? Number(options.port) : (savedCfg.port ?? DEFAULT_GATEWAY_PORT);
  const lan = options.lan ?? Boolean(savedCfg.lanEnabled || options.lanInterface || options.lanHost);
  const lanInterface = options.lanInterface || savedCfg.lanInterface || '';
  const lanHost = options.lanHost || savedCfg.lanHost || '';

  const daemonScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'daemon.js');
  const args = [daemonScript, '--gateway-dir', gatewayDir, '--port', String(port)];
  if (lan) args.push('--lan');
  if (lanInterface) args.push('--lan-interface', lanInterface);
  if (lanHost) args.push('--lan-host', lanHost);
  if (options.enableMdns === false) args.push('--no-mdns');

  const logPath = getGatewayLogPath(gatewayDir);
  const errFile = path.join(gatewayDir, `startup-${process.pid}-${Date.now()}.err`);
  args.push('--error-file', errFile);

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      UNITUP_GATEWAY_DIR: gatewayDir,
      UNITUP_GATEWAY_LOG: logPath
    }
  });

  let exitedEarly = false;
  let exitCode = null;
  child.once('exit', (code) => {
    exitedEarly = true;
    exitCode = code;
  });

  const timeoutMs = options.startupTimeoutMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  const client = new GatewayControlClient({ gatewayDir });

  try {
    while (Date.now() < deadline) {
      if (exitedEarly) {
        const stderr = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8').trim() : '';
        throw new UnitupError(
          stderr || `Gateway daemon exited prematurely with code ${exitCode}.`,
          'ERR_GATEWAY_START_FAILED'
        );
      }

      const status = await client.ping(300);
      if (status && status.running) {
        child.unref();
        return { alreadyRunning: false, ...status };
      }

      await new Promise((r) => setTimeout(r, 80));
    }

    // Startup timed out: kill hung child
    try {
      process.kill(child.pid, 'SIGTERM');
    } catch {
      // ignore
    }
    const stderr = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8').trim() : '';
    throw new UnitupError(
      stderr || `Gateway daemon failed to become ready within ${timeoutMs}ms.`,
      'ERR_GATEWAY_START_TIMEOUT'
    );
  } finally {
    try {
      if (fs.existsSync(errFile)) fs.unlinkSync(errFile);
    } catch {
      // ignore
    }
  }
}

/**
 * Stops the running gateway cleanly without affecting any target application processes.
 *
 * @param {{ gatewayDir?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ stopped: boolean, alreadyStopped?: boolean, pid?: number|null }>}
 */
export async function stopGatewayDaemon(options = {}) {
  const gatewayDir = getGatewayDir(options.gatewayDir);
  const client = new GatewayControlClient({ gatewayDir });
  const state = readGatewayState(gatewayDir);

  let pid = state?.pid || null;
  try {
    const res = await client.request('stop', {}, 2000);
    if (res?.pid) pid = res.pid;
  } catch (err) {
    if (err?.code === 'ERR_GATEWAY_OFFLINE') {
      // Check if PID in stale state.json is still alive
      if (pid && defaultIsProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // ignore
        }
      } else {
        // Clean stale state file if process is already gone
        try {
          const statePath = getGatewayStatePath(gatewayDir);
          if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
        } catch {
          // ignore
        }
        return { stopped: false, alreadyStopped: true, pid: null };
      }
    } else {
      throw err;
    }
  }

  const timeoutMs = options.timeoutMs ?? 4000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = (await client.ping(200)) !== null;
    if (!alive && (!pid || !defaultIsProcessAlive(pid))) {
      return { stopped: true, alreadyStopped: false, pid };
    }
    await new Promise((r) => setTimeout(r, 60));
  }

  if (pid && defaultIsProcessAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }

  return { stopped: true, alreadyStopped: false, pid };
}
