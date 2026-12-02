import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { getConfiguredGatewayPort, loadProjectConfig, normalizeRoutes } from './config.js';
import {
  classifyDomain,
  formatGatewayUrl,
  getGatewayDir,
  isCustomDomain,
  isLocalhostDomain,
  isMdnsLocalDomain,
  unbracketHost
} from './constants.js';
import { GatewayControlClient } from './control.js';
import { getDefaultHostsPath, inspectHostEntry } from './hosts.js';
import { getGatewayStatus } from './server.js';

/**
 * Probes whether a TCP target (host:port) accepts connections.
 *
 * @param {string} targetUrl
 * @param {number} [timeoutMs=1000]
 * @returns {Promise<{ reachable: boolean, host: string, port: number, code?: string, error?: string }>}
 */
export async function probeUpstreamTarget(targetUrl, timeoutMs = 1000) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch (err) {
    return { reachable: false, host: '', port: 0, code: 'ERR_INVALID_URL', error: err.message };
  }

  const host = unbracketHost(parsed.hostname);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;

  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let done = false;

    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!socket.destroyed) socket.destroy();
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({
        reachable: false,
        host,
        port,
        code: 'ETIMEDOUT',
        error: `Timed out connecting to ${host}:${port} after ${timeoutMs}ms`
      });
    }, timeoutMs);

    socket.once('connect', () => {
      finish({ reachable: true, host, port });
    });

    socket.once('error', (err) => {
      finish({
        reachable: false,
        host,
        port,
        code: err.code || 'ERR_CONNECT',
        error: err.message
      });
    });
  });
}

/**
 * Probes whether a local TCP port can be bound on 127.0.0.1.
 *
 * @param {number} port
 * @returns {Promise<{ available: boolean, code?: string, error?: string }>}
 */
export async function probePortBindable(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err) => {
      resolve({ available: false, code: err.code, error: err.message });
    });
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve({ available: true }));
    });
  });
}

/**
 * Checks domain resolution independently of gateway routing and upstream availability.
 *
 * @param {string} domain
 * @param {object} context
 * @returns {Promise<{ ok: boolean, kind: string, addresses: string[], detail: string, suggestion?: string }>}
 */
async function checkDomainResolution(domain, context) {
  const kind = classifyDomain(domain);
  const { hostsPath, gatewayStatus, scope, lookupFn } = context;
  const addresses = [];
  let lookupError = null;

  try {
    const records = await lookupFn(domain, { all: true });
    for (const rec of records) {
      if (rec?.address) addresses.push(rec.address);
    }
  } catch (err) {
    lookupError = err?.code || err?.message || 'ENOTFOUND';
  }

  if (isLocalhostDomain(domain)) {
    const resolvesLoopback = addresses.some((a) => a === '127.0.0.1' || a === '::1');
    if (resolvesLoopback) {
      return {
        ok: true,
        kind,
        addresses,
        detail: `Resolves to loopback (${addresses.join(', ')})`
      };
    }
    return {
      ok: true,
      kind,
      addresses,
      detail: `RFC 6761 .localhost domain (OS lookup returned ${lookupError || 'no loopback'}; modern browsers resolve *.localhost to loopback automatically)`
    };
  }

  if (isMdnsLocalDomain(domain)) {
    if (scope !== 'lan') {
      return {
        ok: false,
        kind,
        addresses,
        detail: 'Uses .local domain but LAN sharing is not enabled on this route.',
        suggestion: 'Enable `lan: true` on this route in unitup config to advertise via mDNS.'
      };
    }
    const mdnsActive = Boolean(gatewayStatus?.lan?.mdnsActive);
    const mdnsAdvertised = Array.isArray(gatewayStatus?.lan?.mdnsDomains)
      ? gatewayStatus.lan.mdnsDomains.includes(domain)
      : false;
    const lanHost = gatewayStatus?.lan?.host;

    if (mdnsActive && mdnsAdvertised && lanHost) {
      return {
        ok: true,
        kind,
        addresses: addresses.length > 0 ? addresses : [lanHost],
        detail: `Advertised over mDNS on ${gatewayStatus.lan.interface || 'LAN'} (${lanHost})`
      };
    }

    return {
      ok: false,
      kind,
      addresses,
      detail: gatewayStatus?.running
        ? `mDNS announcement not active for ${domain}${gatewayStatus?.lan?.mdnsError ? ` (${gatewayStatus.lan.mdnsError})` : ''}`
        : 'Gateway is stopped; mDNS announcement is inactive.',
      suggestion: 'Start the gateway with LAN enabled: unitup gateway start --lan'
    };
  }

  if (isCustomDomain(domain)) {
    const hostsInfo = inspectHostEntry(domain, hostsPath);
    const resolvesLoopback = addresses.some((a) => a === '127.0.0.1' || a === '::1');
    if (hostsInfo.managed && resolvesLoopback) {
      return {
        ok: true,
        kind,
        addresses,
        detail: `Managed hosts entry present in ${hostsPath} -> ${addresses.join(', ')}`
      };
    }
    if (hostsInfo.managed) {
      return {
        ok: true,
        kind,
        addresses,
        detail: `Managed hosts entry present in ${hostsPath}`
      };
    }
    if (hostsInfo.externalEntries.length > 0) {
      const ips = hostsInfo.externalEntries.map((e) => e.ip).join(', ');
      const pointsToLoopback = hostsInfo.externalEntries.some((e) => e.ip === '127.0.0.1' || e.ip === '::1');
      return {
        ok: pointsToLoopback,
        kind,
        addresses,
        detail: `External hosts entry in ${hostsPath} -> ${ips}`,
        ...(pointsToLoopback
          ? {}
          : { suggestion: `Update or remove conflicting hosts entry for ${domain} in ${hostsPath}` })
      };
    }
    if (resolvesLoopback) {
      return {
        ok: true,
        kind,
        addresses,
        detail: `Resolves to loopback via system DNS (${addresses.join(', ')})`
      };
    }
    return {
      ok: false,
      kind,
      addresses,
      detail: `No hosts entry found in ${hostsPath} and DNS lookup failed (${lookupError || 'ENOTFOUND'})`,
      suggestion: `Run: unitup gateway hosts add ${domain}`
    };
  }

  return {
    ok: addresses.length > 0,
    kind,
    addresses,
    detail: addresses.length > 0 ? `Resolves to ${addresses.join(', ')}` : `Unresolved (${lookupError || 'ENOTFOUND'})`
  };
}

/**
 * Runs multi-layer gateway diagnostics checking:
 * 1. Gateway listener (running, port, IPv4/IPv6, LAN/mDNS)
 * 2. Project config validity
 * 3. Per-route DNS/hosts resolution, gateway route match, and upstream TCP reachability
 *
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {string} [options.configPath]
 * @param {string} [options.gatewayDir]
 * @param {string} [options.hostsPath]
 * @param {function} [options.lookupFn]
 * @param {function} [options.probeUpstreamFn]
 * @returns {Promise<object>}
 */
export async function runGatewayDoctor(options = {}) {
  const gatewayDir = getGatewayDir(options.gatewayDir);
  const hostsPath = options.hostsPath || getDefaultHostsPath();
  const lookupFn = options.lookupFn || ((host, opts) => dns.lookup(host, opts));
  const probeUpstreamFn = options.probeUpstreamFn || probeUpstreamTarget;

  const status = await getGatewayStatus({ gatewayDir });
  const configuredPort = status.running ? status.port : getConfiguredGatewayPort(gatewayDir);
  const portCheck = status.running ? { available: true, bound: true } : await probePortBindable(configuredPort);

  let registeredRoutes = [];
  if (status.running) {
    try {
      const client = new GatewayControlClient({ gatewayDir });
      const res = await client.request('listRoutes', {}, 1500);
      registeredRoutes = Array.isArray(res?.routes) ? res.routes : [];
    } catch {
      registeredRoutes = [];
    }
  }

  let loadedConfig = null;
  let configError = null;
  let configuredRoutes = [];

  try {
    loadedConfig = await loadProjectConfig({
      cwd: options.cwd,
      configPath: options.configPath
    });
    if (loadedConfig) {
      configuredRoutes = normalizeRoutes(loadedConfig.config, {
        projectRoot: loadedConfig.projectRoot,
        configPath: loadedConfig.configPath
      });
    }
  } catch (err) {
    configError = err.message;
  }

  // Merge configured routes + registered routes into one diagnostic list keyed by domain
  const domainMap = new Map();
  for (const cfgRoute of configuredRoutes) {
    domainMap.set(cfgRoute.domain, {
      domain: cfgRoute.domain,
      routeName: cfgRoute.name,
      configured: cfgRoute,
      registered: null
    });
  }
  for (const regRoute of registeredRoutes) {
    const existing = domainMap.get(regRoute.domain);
    if (existing) {
      existing.registered = regRoute;
    } else {
      domainMap.set(regRoute.domain, {
        domain: regRoute.domain,
        routeName: regRoute.routeName,
        configured: null,
        registered: regRoute
      });
    }
  }

  const routeChecks = [];
  for (const entry of domainMap.values()) {
    const scope = entry.registered?.scope || entry.configured?.scope || 'local';
    const resolution = await checkDomainResolution(entry.domain, {
      hostsPath,
      gatewayStatus: status,
      scope,
      lookupFn
    });

    // Route matching check
    let routeMatch;
    if (!status.running) {
      const startCmd = configuredPort === 80 ? 'unitup gateway start' : `unitup gateway start --port ${configuredPort}`;
      routeMatch = {
        ok: false,
        status: 'gateway_stopped',
        detail: 'Gateway is not running.',
        suggestion: `Start gateway with: ${startCmd}`
      };
    } else if (entry.registered) {
      const ownerMismatch =
        entry.configured &&
        entry.registered.projectRoot &&
        path.resolve(entry.registered.projectRoot) !== path.resolve(entry.configured.projectRoot);
      const targetMismatch =
        entry.configured && entry.configured.type === 'static' && entry.registered.target !== entry.configured.target;

      if (ownerMismatch) {
        routeMatch = {
          ok: false,
          status: 'conflict',
          detail: `Domain is currently owned by another project (${entry.registered.projectRoot} -> ${entry.registered.target})`,
          suggestion: 'Stop the conflicting project or assign a unique domain.'
        };
      } else if (targetMismatch) {
        routeMatch = {
          ok: false,
          status: 'drift',
          detail: `Registered target (${entry.registered.target}) differs from config (${entry.configured.target})`,
          suggestion: 'Run: unitup gateway apply'
        };
      } else {
        routeMatch = {
          ok: true,
          status: 'matched',
          detail: `Registered (${entry.registered.type}, scope=${entry.registered.scope}) -> ${entry.registered.target}`
        };
      }
    } else if (entry.configured?.type === 'static') {
      routeMatch = {
        ok: false,
        status: 'not_applied',
        detail: 'Static route is configured in project but not applied to gateway.',
        suggestion: 'Run: unitup gateway apply'
      };
    } else {
      routeMatch = {
        ok: false,
        status: 'not_registered',
        detail: 'Dynamic route is configured but no dev server is currently attached.',
        suggestion: 'Start your dev server (e.g. npm run dev).'
      };
    }

    // Upstream connectivity check
    const targetUrl = entry.registered?.target || entry.configured?.target || null;
    let upstream;
    if (!targetUrl) {
      upstream = {
        ok: null,
        status: 'pending_dynamic',
        target: null,
        detail: 'No upstream target yet (waiting for dev server to start).'
      };
    } else {
      const probe = await probeUpstreamFn(targetUrl, 1000);
      if (probe.reachable) {
        upstream = {
          ok: true,
          status: 'reachable',
          target: targetUrl,
          host: probe.host,
          port: probe.port,
          detail: `Upstream ${targetUrl} (${probe.host}:${probe.port}) is reachable.`
        };
      } else {
        upstream = {
          ok: false,
          status: 'unreachable',
          target: targetUrl,
          host: probe.host,
          port: probe.port,
          code: probe.code,
          detail: `Upstream ${targetUrl} (${probe.host}:${probe.port}) is unreachable (${probe.code || probe.error}).`,
          suggestion: `Start the upstream process listening on ${probe.host}:${probe.port}.`
        };
      }
    }

    routeChecks.push({
      domain: entry.domain,
      routeName: entry.routeName,
      url: formatGatewayUrl(entry.domain, configuredPort),
      scope,
      type: entry.registered?.type || entry.configured?.type || 'unknown',
      projectRoot: entry.registered?.projectRoot || entry.configured?.projectRoot || null,
      resolution,
      routeMatch,
      upstream
    });
  }

  const healthy =
    status.running &&
    !configError &&
    routeChecks.every((r) => r.resolution.ok && r.routeMatch.ok && (r.upstream.ok === true || r.upstream.ok === null));

  return {
    healthy,
    gateway: {
      running: status.running,
      pid: status.pid,
      port: configuredPort,
      listeners: status.listeners,
      lan: status.lan,
      portCheck
    },
    project: {
      found: Boolean(loadedConfig),
      configPath: loadedConfig?.configPath || null,
      projectRoot: loadedConfig?.projectRoot || null,
      error: configError,
      configuredRoutes: configuredRoutes.length
    },
    routes: routeChecks
  };
}

/**
 * Formats a gateway doctor report into human-readable CLI output.
 *
 * @param {object} report
 * @returns {string}
 */
export function formatGatewayDoctorReport(report) {
  const lines = ['=== Unitup Gateway Doctor ===', ''];

  // 1. Gateway listener
  if (report.gateway.running) {
    lines.push(`✓ Gateway listener: running (PID ${report.gateway.pid}, port ${report.gateway.port})`);
    if (report.gateway.listeners.ipv4) lines.push(`  IPv4: ${report.gateway.listeners.ipv4}`);
    if (report.gateway.listeners.ipv6) lines.push(`  IPv6: ${report.gateway.listeners.ipv6}`);
    if (report.gateway.listeners.lan) {
      lines.push(
        `  LAN:  ${report.gateway.listeners.lan} (${report.gateway.lan.interface || 'custom'}, mDNS: ${report.gateway.lan.mdnsActive ? 'active' : 'inactive'})`
      );
    }
  } else {
    lines.push(`✗ Gateway listener: stopped (configured port ${report.gateway.port})`);
    if (report.gateway.portCheck && !report.gateway.portCheck.available) {
      lines.push(
        `  ! Port ${report.gateway.port} check: ${report.gateway.portCheck.code || report.gateway.portCheck.error}`
      );
      lines.push('  Tip: Run "unitup gateway start --port 8080"');
    } else {
      lines.push('  Tip: Run "unitup gateway start"');
    }
  }

  // 2. Project config
  if (report.project.error) {
    lines.push(`✗ Project config: ${report.project.error}`);
  } else if (report.project.found) {
    lines.push(`✓ Project config: ${report.project.configPath} (${report.project.configuredRoutes} route(s))`);
  } else {
    lines.push('• Project config: none found in current directory hierarchy');
  }

  // 3. Routes
  if (report.routes.length > 0) {
    lines.push('');
    lines.push('Routes:');
    for (const r of report.routes) {
      lines.push(`  ${r.url} (${r.routeName}, ${r.type}, scope: ${r.scope})`);
      lines.push(`    ${r.resolution.ok ? '✓' : '✗'} Resolution: ${r.resolution.detail}`);
      if (r.resolution.suggestion) lines.push(`      -> ${r.resolution.suggestion}`);

      lines.push(`    ${r.routeMatch.ok ? '✓' : '✗'} Route match: ${r.routeMatch.detail}`);
      if (r.routeMatch.suggestion) lines.push(`      -> ${r.routeMatch.suggestion}`);

      const upIcon = r.upstream.ok === true ? '✓' : r.upstream.ok === false ? '✗' : '•';
      lines.push(`    ${upIcon} Upstream: ${r.upstream.detail}`);
      if (r.upstream.suggestion) lines.push(`      -> ${r.upstream.suggestion}`);
    }
  } else {
    lines.push('');
    lines.push('• No configured or registered routes to diagnose.');
  }

  return lines.join('\n');
}
