import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getGatewayControlPath, getGatewayDir, getGatewayStatePath } from './constants.js';

const MAX_MESSAGE_BYTES = 1024 * 1024; // 1 MiB safety limit

/**
 * Constant-time token comparison.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Reads the persisted live gateway state file (~/.config/unitup/gateway/state.json).
 * @param {string} [gatewayDir]
 * @returns {object|null}
 */
export function readGatewayState(gatewayDir) {
  try {
    const statePath = getGatewayStatePath(gatewayDir);
    if (!fs.existsSync(statePath)) return null;
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * User-scoped local control IPC server (Unix domain socket with 0600 perms or Windows Named Pipe + auth token).
 * Strictly isolated from normal browser HTTP traffic.
 */
export class GatewayControlServer {
  /**
   * @param {object} options
   * @param {string} [options.gatewayDir]
   * @param {string} [options.controlPath]
   * @param {string} [options.token]
   * @param {function(object): Promise<object>|object} options.handler
   */
  constructor(options) {
    this.gatewayDir = getGatewayDir(options.gatewayDir);
    this.controlPath = options.controlPath || getGatewayControlPath(this.gatewayDir);
    this.token = options.token || crypto.randomBytes(32).toString('hex');
    this.handler = options.handler;
    this.server = null;
    this.sockets = new Set();
  }

  /**
   * Checks if another live process is already accepting connections on this control socket.
   * @returns {Promise<boolean>}
   */
  async _isSocketActive() {
    if (process.platform === 'win32') return false;
    if (!fs.existsSync(this.controlPath)) return false;

    return new Promise((resolve) => {
      const probe = net.connect(this.controlPath);
      const timer = setTimeout(() => {
        probe.destroy();
        resolve(false);
      }, 300);

      probe.once('connect', () => {
        clearTimeout(timer);
        probe.destroy();
        resolve(true);
      });
      probe.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  }

  async start() {
    if (!fs.existsSync(this.gatewayDir)) {
      fs.mkdirSync(this.gatewayDir, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.gatewayDir, 0o700);
      } catch {
        // ignore on restricted filesystems
      }

      const sockDir = path.dirname(this.controlPath);
      if (!fs.existsSync(sockDir)) {
        fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
      }

      if (fs.existsSync(this.controlPath)) {
        const active = await this._isSocketActive();
        if (active) {
          throw new Error(`Another unitup gateway is already listening on control socket ${this.controlPath}.`);
        }
        try {
          fs.unlinkSync(this.controlPath);
        } catch {
          // ignore
        }
      }
    }

    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.sockets.add(socket);
        let buffer = '';
        let queue = Promise.resolve();

        socket.on('close', () => {
          this.sockets.delete(socket);
        });

        socket.on('error', () => {
          this.sockets.delete(socket);
        });

        const processLine = async (trimmed) => {
          let msg;
          try {
            msg = JSON.parse(trimmed);
          } catch {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify({ ok: false, error: 'Invalid JSON payload.' })}\n`);
            }
            return;
          }

          if (!safeTokenEqual(msg?.token, this.token)) {
            if (!socket.destroyed) {
              socket.write(
                `${JSON.stringify({ ok: false, code: 'ERR_UNAUTHORIZED', error: 'Unauthorized gateway control request.' })}\n`
              );
            }
            return;
          }

          try {
            const data = await this.handler(msg);
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify({ ok: true, data })}\n`);
            }
          } catch (err) {
            if (!socket.destroyed) {
              socket.write(
                `${JSON.stringify({
                  ok: false,
                  code: err?.code || 'ERR_GATEWAY_CONTROL',
                  error: err?.message || String(err)
                })}\n`
              );
            }
          }
        };

        socket.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          if (Buffer.byteLength(buffer, 'utf8') > MAX_MESSAGE_BYTES) {
            socket.write(`${JSON.stringify({ ok: false, error: 'Control message exceeds maximum size.' })}\n`);
            socket.destroy();
            return;
          }

          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            queue = queue.then(() => processLine(trimmed)).catch(() => {});
          }
        });
      });

      server.once('error', reject);
      server.listen(this.controlPath, () => {
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.controlPath, 0o600);
          } catch {
            // ignore
          }
        }
        this.server = server;
        resolve({ controlPath: this.controlPath, token: this.token });
      });
    });
  }

  async close() {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    if (!this.server) return;
    await new Promise((resolve) => {
      this.server.close(() => {
        this.server = null;
        if (process.platform !== 'win32' && fs.existsSync(this.controlPath)) {
          try {
            fs.unlinkSync(this.controlPath);
          } catch {
            // ignore
          }
        }
        resolve();
      });
    });
  }
}

/**
 * Local IPC client used by the CLI and Vite plugin to manage routes on the running gateway.
 */
export class GatewayControlClient {
  /**
   * @param {object} [options]
   * @param {string} [options.gatewayDir]
   * @param {string} [options.controlPath]
   * @param {string} [options.token]
   */
  constructor(options = {}) {
    this.gatewayDir = getGatewayDir(options.gatewayDir);
    this.explicitControlPath = options.controlPath || null;
    this.explicitToken = options.token || null;
  }

  /**
   * Resolves current connection endpoint and token from explicit options or live state.json.
   * @returns {{ controlPath: string, token: string, state: object|null } | null}
   */
  _resolveConnection() {
    const state = readGatewayState(this.gatewayDir);
    const controlPath = this.explicitControlPath || state?.controlPath || getGatewayControlPath(this.gatewayDir);
    const token = this.explicitToken || state?.token || null;
    if (!controlPath || !token) {
      return null;
    }
    return { controlPath, token, state };
  }

  /**
   * Sends a single request over the local control socket/pipe.
   *
   * @param {string} action
   * @param {object} [payload={}]
   * @param {number} [timeoutMs=3000]
   * @returns {Promise<any>}
   */
  async request(action, payload = {}, timeoutMs = 3000) {
    const conn = this._resolveConnection();
    if (!conn) {
      const err = new Error('Unitup gateway is not running.');
      err.code = 'ERR_GATEWAY_OFFLINE';
      throw err;
    }

    return new Promise((resolve, reject) => {
      const socket = net.connect(conn.controlPath);
      let buffer = '';
      let settled = false;

      const finish = (err, data) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (!socket.destroyed) socket.destroy();
        if (err) reject(err);
        else resolve(data);
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const err = new Error(`Gateway control request "${action}" timed out after ${timeoutMs}ms.`);
              err.code = 'ERR_GATEWAY_TIMEOUT';
              finish(err);
            }, timeoutMs)
          : null;

      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }

      socket.once('connect', () => {
        const body = JSON.stringify({ action, ...payload, token: conn.token });
        socket.write(`${body}\n`);
      });

      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const idx = buffer.indexOf('\n');
        if (idx === -1) return;

        const line = buffer.slice(0, idx).trim();
        try {
          const msg = JSON.parse(line);
          if (msg.ok) {
            finish(null, msg.data);
          } else {
            const err = new Error(msg.error || `Gateway control action "${action}" failed.`);
            err.code = msg.code || 'ERR_GATEWAY_CONTROL';
            finish(err);
          }
        } catch (parseErr) {
          finish(parseErr);
        }
      });

      socket.once('error', (err) => {
        const offlineErr = new Error(`Could not connect to unitup gateway (${err.code || err.message}).`);
        offlineErr.code = 'ERR_GATEWAY_OFFLINE';
        offlineErr.cause = err;
        finish(offlineErr);
      });

      socket.once('close', () => {
        if (!settled) {
          const err = new Error('Gateway control connection closed unexpectedly.');
          err.code = 'ERR_GATEWAY_OFFLINE';
          finish(err);
        }
      });
    });
  }

  /**
   * Returns live gateway status or null if offline.
   * @param {number} [timeoutMs=1000]
   * @returns {Promise<object|null>}
   */
  async ping(timeoutMs = 1000) {
    try {
      return await this.request('status', {}, timeoutMs);
    } catch {
      return null;
    }
  }
}
