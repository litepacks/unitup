import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { getUnitupDir } from '../utils.js';

export const DEFAULT_GATEWAY_PORT = 80;
export const FALLBACK_GATEWAY_PORT = 8080;
export const DEFAULT_LEASE_TTL_MS = 30_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 5_000;
export const GATEWAY_PROTOCOL_VERSION = 1;

export const CONFIG_FILENAMES = [
  'unitup.config.ts',
  'unitup.config.mts',
  'unitup.config.js',
  'unitup.config.mjs',
  'unitup.config.cjs',
  'unitup.config.json',
  '.unitup.json'
];

/**
 * Returns the gateway runtime/config directory (isolated from core services registry).
 * Honors explicit overrideDir, UNITUP_GATEWAY_DIR, or ~/.config/unitup/gateway.
 *
 * @param {string} [overrideDir]
 * @returns {string}
 */
export function getGatewayDir(overrideDir) {
  if (overrideDir) {
    return path.resolve(overrideDir);
  }
  if (process.env.UNITUP_GATEWAY_DIR) {
    return path.resolve(process.env.UNITUP_GATEWAY_DIR);
  }
  return path.join(getUnitupDir(), 'gateway');
}

/**
 * Machine-level gateway preferences file path.
 * @param {string} [overrideDir]
 * @returns {string}
 */
export function getGatewayConfigPath(overrideDir) {
  return path.join(getGatewayDir(overrideDir), 'config.json');
}

/**
 * Live gateway state file path (contains pid, port, controlPath, auth token).
 * @param {string} [overrideDir]
 * @returns {string}
 */
export function getGatewayStatePath(overrideDir) {
  return path.join(getGatewayDir(overrideDir), 'state.json');
}

/**
 * Gateway daemon log file path.
 * @param {string} [overrideDir]
 * @returns {string}
 */
export function getGatewayLogPath(overrideDir) {
  return path.join(getGatewayDir(overrideDir), 'gateway.log');
}

/**
 * Computes a short deterministic hash string for socket/pipe disambiguation.
 * @param {string} input
 * @returns {string}
 */
function shortHash(input) {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 12);
}

/**
 * Returns a user-scoped control IPC path (Unix domain socket or Windows Named Pipe).
 * Respects Unix sun_path length limits (~104 bytes on macOS).
 *
 * @param {string} [overrideDir]
 * @returns {string}
 */
export function getGatewayControlPath(overrideDir) {
  const dir = getGatewayDir(overrideDir);
  if (process.platform === 'win32') {
    let user = 'user';
    try {
      user = os.userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '') || 'user';
    } catch {
      user = 'user';
    }
    return `\\\\.\\pipe\\unitup-gw-${user}-${shortHash(dir)}`;
  }

  const candidate = path.join(dir, 'control.sock');
  // macOS sun_path max is 104 bytes (Linux 108); fall back to tmpdir when nested deeply (e.g. temp test dirs)
  if (Buffer.byteLength(candidate, 'utf8') > 96) {
    return path.join(os.tmpdir(), `ugw-${shortHash(dir)}.sock`);
  }
  return candidate;
}

/**
 * Normalizes a Host header or hostname string (strips port, trailing dot, lowercases).
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeHostname(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let host = raw.trim().toLowerCase();
  if (!host) return '';

  // Handle IPv6 bracketed Host headers like [::1]:8080
  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx !== -1) {
      host = host.slice(1, closeIdx);
    }
  } else {
    const colonIdx = host.indexOf(':');
    if (colonIdx !== -1) {
      host = host.slice(0, colonIdx);
    }
  }

  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

/**
 * Formats a public URL for a routed domain and active gateway port.
 * Port 80 is omitted for HTTP.
 *
 * @param {string} domain
 * @param {number} [port=80]
 * @param {string} [protocol='http']
 * @returns {string}
 */
export function formatGatewayUrl(domain, port = DEFAULT_GATEWAY_PORT, protocol = 'http') {
  const cleanDomain = normalizeHostname(domain);
  const numPort = Number(port);
  if (!numPort || (protocol === 'http' && numPort === 80) || (protocol === 'https' && numPort === 443)) {
    return `${protocol}://${cleanDomain}`;
  }
  return `${protocol}://${cleanDomain}:${numPort}`;
}

/**
 * @param {string} domain
 * @returns {boolean}
 */
export function isLocalhostDomain(domain) {
  const host = normalizeHostname(domain);
  return host === 'localhost' || host.endsWith('.localhost');
}

/**
 * @param {string} domain
 * @returns {boolean}
 */
export function isMdnsLocalDomain(domain) {
  const host = normalizeHostname(domain);
  return host.endsWith('.local') && host.length > '.local'.length;
}

/**
 * @param {string} domain
 * @returns {boolean}
 */
export function isCustomDomain(domain) {
  const host = normalizeHostname(domain);
  return Boolean(host) && !isLocalhostDomain(host) && !isMdnsLocalDomain(host);
}

/**
 * Classifies a domain into localhost | local | custom.
 * @param {string} domain
 * @returns {'localhost'|'local'|'custom'}
 */
export function classifyDomain(domain) {
  if (isLocalhostDomain(domain)) return 'localhost';
  if (isMdnsLocalDomain(domain)) return 'local';
  return 'custom';
}

/**
 * Converts a Node http.Server.address() result into a connectable local HTTP target URL.
 * Converts wildcard listening hosts (0.0.0.0, ::) to loopback (127.0.0.1 / [::1]).
 *
 * @param {import('node:net').AddressInfo|string|null} address
 * @param {string} [protocol='http']
 * @returns {string}
 */
export function addressToLocalTargetUrl(address, protocol = 'http') {
  if (!address || typeof address === 'string') {
    throw new Error('Cannot derive HTTP target URL from a non-TCP listening address.');
  }
  const port = Number(address.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid listening port: ${address.port}`);
  }

  let host = address.address || '127.0.0.1';
  if (host === '0.0.0.0' || host === '') {
    host = '127.0.0.1';
  } else if (host === '::' || host === '::0' || host === '0:0:0:0:0:0:0:0') {
    host = '::1';
  }

  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${protocol}://${formattedHost}:${port}`;
}

/**
 * Strips brackets from an IPv6 URL hostname for Node net/http connect options.
 * @param {string} hostname
 * @returns {string}
 */
export function unbracketHost(hostname) {
  if (typeof hostname === 'string' && hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}
