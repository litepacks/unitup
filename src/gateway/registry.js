import path from 'node:path';
import { DEFAULT_LEASE_TTL_MS, normalizeHostname } from './constants.js';

/**
 * Checks whether an OS process PID is currently alive.
 * Returns false only when the OS reports ESRCH (no such process).
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

/**
 * In-memory route registry owned exclusively by the running gateway process.
 * Completely decoupled from Unitup's core service registry.
 */
export class RouteRegistry {
  /**
   * @param {object} [options]
   * @param {number} [options.leaseTtlMs]
   * @param {function(number): boolean} [options.isProcessAlive]
   * @param {function(): number} [options.now]
   */
  constructor(options = {}) {
    this.routes = new Map(); // domain -> RouteRecord
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.isProcessAlive = options.isProcessAlive || defaultIsProcessAlive;
    this.now = options.now || (() => Date.now());
  }

  /**
   * Checks whether a dynamic route record's owning process and lease are still live.
   *
   * @param {object} record
   * @returns {boolean}
   */
  isRecordAlive(record) {
    if (!record) return false;
    if (record.type !== 'dynamic') return true;
    if (record.pid && !this.isProcessAlive(record.pid)) {
      return false;
    }
    if (this.leaseTtlMs > 0 && this.now() - record.lastSeenAt > this.leaseTtlMs) {
      return false;
    }
    return true;
  }

  /**
   * Evicts any stale dynamic route leases (crashed processes or expired heartbeats).
   *
   * @returns {Array<object>} Evicted route records
   */
  pruneStaleLeases() {
    const evicted = [];
    for (const [domain, record] of this.routes.entries()) {
      if (record.type === 'dynamic' && !this.isRecordAlive(record)) {
        this.routes.delete(domain);
        evicted.push(record);
      }
    }
    return evicted;
  }

  /**
   * Registers or refreshes a dynamic process-owned route.
   * Preserves existing live owners on conflict rather than overwriting.
   *
   * @param {object} entry
   * @returns {{ ok: boolean, action?: string, route?: object, code?: string, conflict?: object }}
   */
  registerDynamic(entry) {
    const domain = normalizeHostname(entry.domain);
    const projectRoot = entry.projectRoot ? path.resolve(entry.projectRoot) : process.cwd();
    const existing = this.routes.get(domain);

    if (existing) {
      if (existing.type === 'dynamic' && !this.isRecordAlive(existing)) {
        this.routes.delete(domain);
      } else if (!(existing.type === 'dynamic' && existing.instanceId === entry.instanceId)) {
        return {
          ok: false,
          code: 'DOMAIN_CONFLICT',
          conflict: {
            domain: existing.domain,
            routeName: existing.routeName,
            projectRoot: existing.projectRoot,
            configPath: existing.configPath,
            target: existing.target,
            type: existing.type,
            scope: existing.scope,
            pid: existing.pid || null,
            instanceId: existing.instanceId || null
          }
        };
      }
    }

    const nowMs = this.now();
    const current = this.routes.get(domain);
    const record = {
      domain,
      routeName: entry.routeName || domain,
      target: entry.target,
      type: 'dynamic',
      scope: entry.scope === 'lan' ? 'lan' : 'local',
      lanInterface: entry.lanInterface || null,
      projectRoot,
      configPath: entry.configPath ? path.resolve(entry.configPath) : null,
      pid: Number(entry.pid) || null,
      instanceId: String(entry.instanceId),
      registeredAt: current ? current.registeredAt : new Date(nowMs).toISOString(),
      lastSeenAt: nowMs,
      status: 'active'
    };

    this.routes.set(domain, record);
    return {
      ok: true,
      action: current ? 'updated' : 'registered',
      route: { ...record }
    };
  }

  /**
   * Unregisters a dynamic route ONLY if owned by the specified instanceId.
   * Delayed unregisters from a previous process cannot delete a newer owner's route.
   *
   * @param {{ domain: string, instanceId: string }} params
   * @returns {{ ok: boolean, removed: boolean, ignored?: boolean, reason?: string, route?: object }}
   */
  unregisterDynamic({ domain: rawDomain, instanceId }) {
    const domain = normalizeHostname(rawDomain);
    const existing = this.routes.get(domain);
    if (!existing) {
      return { ok: true, removed: false, reason: 'not_found' };
    }
    if (existing.type !== 'dynamic' || existing.instanceId !== String(instanceId)) {
      return { ok: true, removed: false, ignored: true, reason: 'stale_instance' };
    }
    this.routes.delete(domain);
    return { ok: true, removed: true, route: { ...existing } };
  }

  /**
   * Refreshes lease timestamps for dynamic routes owned by instanceId.
   *
   * @param {{ instanceId: string, domains?: string[] }} params
   * @returns {{ ok: boolean, refreshed: string[], missing: string[] }}
   */
  heartbeat({ instanceId, domains = [] }) {
    const nowMs = this.now();
    const refreshed = [];
    const missing = [];
    const targetDomains =
      domains.length > 0
        ? domains.map(normalizeHostname)
        : Array.from(this.routes.values())
            .filter((r) => r.type === 'dynamic' && r.instanceId === String(instanceId))
            .map((r) => r.domain);

    for (const domain of targetDomains) {
      const existing = this.routes.get(domain);
      if (existing && existing.type === 'dynamic' && existing.instanceId === String(instanceId)) {
        existing.lastSeenAt = nowMs;
        refreshed.push(domain);
      } else {
        missing.push(domain);
      }
    }

    return { ok: true, refreshed, missing };
  }

  /**
   * Idempotently reconciles all static routes belonging to a single projectRoot.
   * - Adds/updates static routes in desiredRoutes.
   * - Prunes static routes previously owned by projectRoot that are no longer in desiredRoutes.
   * - Never touches routes belonging to other projects.
   * - Reports conflicts without clobbering active routes owned by other projects or live dynamic instances.
   *
   * @param {{ projectRoot: string, configPath?: string|null, routes: Array<object> }} payload
   * @returns {{ ok: boolean, applied: Array<object>, unchanged: Array<object>, removed: Array<object>, conflicts: Array<object> }}
   */
  applyStatic({ projectRoot: rawRoot, configPath = null, routes: desiredRoutes = [] }) {
    const projectRoot = path.resolve(rawRoot);
    const resolvedConfigPath = configPath ? path.resolve(configPath) : null;
    const desiredMap = new Map();

    for (const r of desiredRoutes) {
      const domain = normalizeHostname(r.domain);
      desiredMap.set(domain, {
        domain,
        routeName: r.routeName || r.name || domain,
        target: r.target,
        scope: r.scope === 'lan' ? 'lan' : 'local',
        lanInterface: r.lanInterface || null
      });
    }

    // 1. Remove static routes previously owned by this project that are no longer configured
    const removed = [];
    for (const [domain, existing] of this.routes.entries()) {
      if (existing.type === 'static' && existing.projectRoot === projectRoot && !desiredMap.has(domain)) {
        this.routes.delete(domain);
        removed.push({ ...existing });
      }
    }

    // 2. Apply desired static routes
    const applied = [];
    const unchanged = [];
    const conflicts = [];
    const nowMs = this.now();

    for (const [domain, desired] of desiredMap.entries()) {
      const existing = this.routes.get(domain);
      if (existing) {
        if (existing.type === 'dynamic' && !this.isRecordAlive(existing)) {
          this.routes.delete(domain);
        } else if (existing.type !== 'static' || existing.projectRoot !== projectRoot) {
          conflicts.push({
            domain,
            requestedRoute: desired.routeName,
            requestedTarget: desired.target,
            owner: {
              domain: existing.domain,
              routeName: existing.routeName,
              projectRoot: existing.projectRoot,
              configPath: existing.configPath,
              target: existing.target,
              type: existing.type,
              scope: existing.scope,
              pid: existing.pid || null
            }
          });
          continue;
        }
      }

      const current = this.routes.get(domain);
      const isIdentical =
        current &&
        current.type === 'static' &&
        current.projectRoot === projectRoot &&
        current.target === desired.target &&
        current.scope === desired.scope &&
        current.routeName === desired.routeName &&
        current.lanInterface === desired.lanInterface;

      if (isIdentical) {
        unchanged.push({ ...current });
        continue;
      }

      const record = {
        domain,
        routeName: desired.routeName,
        target: desired.target,
        type: 'static',
        scope: desired.scope,
        lanInterface: desired.lanInterface,
        projectRoot,
        configPath: resolvedConfigPath,
        pid: null,
        instanceId: null,
        registeredAt: current ? current.registeredAt : new Date(nowMs).toISOString(),
        lastSeenAt: nowMs,
        status: 'active'
      };

      this.routes.set(domain, record);
      applied.push({ ...record });
    }

    return {
      ok: conflicts.length === 0,
      applied,
      unchanged,
      removed,
      conflicts
    };
  }

  /**
   * Matches an incoming HTTP Host header against registered routes,
   * strictly enforcing listener scope isolation (LAN listener may only serve LAN-shared routes).
   *
   * @param {string} hostHeader
   * @param {{ listenerScope?: 'local'|'lan' }} [opts]
   * @returns {object|null}
   */
  matchHost(hostHeader, opts = {}) {
    const domain = normalizeHostname(hostHeader);
    if (!domain) return null;

    const record = this.routes.get(domain);
    if (!record) return null;

    if (record.type === 'dynamic' && !this.isRecordAlive(record)) {
      this.routes.delete(domain);
      return null;
    }

    const listenerScope = opts.listenerScope || 'local';
    if (listenerScope === 'lan' && record.scope !== 'lan') {
      return null;
    }

    return record;
  }

  /**
   * Lists all active routes after pruning stale dynamic leases.
   *
   * @returns {Array<object>}
   */
  listRoutes() {
    this.pruneStaleLeases();
    return Array.from(this.routes.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => a.domain.localeCompare(b.domain));
  }

  /**
   * Returns all currently active LAN-scoped `.local` hostnames for mDNS announcement.
   *
   * @returns {string[]}
   */
  getMdnsDomains() {
    this.pruneStaleLeases();
    const domains = [];
    for (const r of this.routes.values()) {
      if (r.scope === 'lan' && r.domain.endsWith('.local')) {
        domains.push(r.domain);
      }
    }
    return domains;
  }
}
