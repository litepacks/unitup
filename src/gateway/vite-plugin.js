import crypto from 'node:crypto';
import path from 'node:path';
import { applyProjectRoutes } from './apply.js';
import { getConfiguredGatewayPort, loadProjectConfig, normalizeRoutes, selectDynamicRoute } from './config.js';
import {
  DEFAULT_GATEWAY_PORT,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  addressToLocalTargetUrl,
  formatGatewayUrl,
  isCustomDomain
} from './constants.js';
import { GatewayControlClient } from './control.js';
import { inspectHostEntry } from './hosts.js';

const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_MAX_MS = 10_000;

/**
 * Merges a gateway route hostname with a user's existing Vite `server.allowedHosts` setting.
 *
 * @param {boolean|string[]|undefined} existing
 * @param {string} domain
 * @returns {boolean|string[]}
 */
export function mergeAllowedHosts(existing, domain) {
  if (existing === true) {
    return true;
  }
  const list = Array.isArray(existing) ? [...existing] : [];
  if (!list.includes(domain)) {
    list.push(domain);
  }
  return list;
}

/**
 * Formats a human-readable start hint for the gateway based on configured machine port.
 *
 * @param {string} [gatewayDir]
 * @returns {string}
 */
function getGatewayStartHint(gatewayDir) {
  const configuredPort = getConfiguredGatewayPort(gatewayDir);
  return configuredPort === DEFAULT_GATEWAY_PORT
    ? 'unitup gateway start'
    : `unitup gateway start --port ${configuredPort}`;
}

/**
 * Resolves a plugin logger (uses Vite's logger when available, falls back to console).
 *
 * @param {object|null} server
 * @param {object|null} customLogger
 */
function resolveLogger(server, customLogger) {
  if (customLogger) {
    return {
      info: (msg) => (customLogger.info ? customLogger.info(msg) : console.log(msg)),
      warn: (msg) => (customLogger.warn ? customLogger.warn(msg) : console.warn(msg)),
      error: (msg) => (customLogger.error ? customLogger.error(msg) : console.error(msg))
    };
  }
  if (server?.config?.logger) {
    return {
      info: (msg) => server.config.logger.info(msg, { clear: false }),
      warn: (msg) => server.config.logger.warn(msg, { clear: false }),
      error: (msg) => server.config.logger.error(msg, { clear: false })
    };
  }
  return {
    info: (msg) => console.log(msg),
    warn: (msg) => console.warn(msg),
    error: (msg) => console.error(msg)
  };
}

/**
 * Creates the thin Unitup Gateway Vite plugin (`unitup/vite`).
 * Zero runtime dependency on Vite; only activates during `vite serve` (`apply: 'serve'`).
 *
 * @param {object} [options]
 * @param {string} [options.route] - Explicit dynamic route name when multiple dynamic routes exist
 * @param {string} [options.config] - Explicit path to unitup.config.* file
 * @param {string} [options.gatewayDir] - Override gateway state/control directory
 * @param {boolean} [options.applyStatic=true] - Also apply static routes from the same project config
 * @param {number} [options.heartbeatIntervalMs=5000]
 * @param {number} [options.backoffInitialMs=500]
 * @param {number} [options.backoffMaxMs=10000]
 * @param {number} [options.retryBaseMs]
 * @param {number} [options.retryMaxMs]
 * @param {string} [options.hostsPath] - Optional override for hosts-file hint check (testing)
 * @param {{ info?: function(string): void, warn?: function(string): void, error?: function(string): void }} [options.logger]
 */
export function unitup(options = {}) {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const retryBaseMs = options.backoffInitialMs ?? options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const retryMaxMs = options.backoffMaxMs ?? options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
  const applyStaticEnabled = options.applyStatic !== false;

  /** @type {{ loaded: object, configPath: string, projectRoot: string, routes: Array<object>, selectedRoute: object } | null} */
  let resolvedState = null;
  let activeCommand = 'serve';

  /**
   * Loads project config and selects the dynamic route from the given root directory.
   *
   * @param {string} rootDir
   */
  async function loadAndSelect(rootDir) {
    const loaded = await loadProjectConfig({
      cwd: rootDir,
      configPath: options.config
    });

    if (!loaded) {
      throw new Error(
        `[unitup] No unitup config file found from "${rootDir}". ` +
          'Create unitup.config.ts, unitup.config.js, or unitup.config.json with a "routes" entry, or pass unitup({ config: "..." }).'
      );
    }

    const routes = normalizeRoutes(loaded.config, {
      projectRoot: loaded.projectRoot,
      configPath: loaded.configPath
    });
    const selectedRoute = selectDynamicRoute(routes, options.route);

    resolvedState = {
      loaded,
      configPath: loaded.configPath,
      projectRoot: loaded.projectRoot,
      routes,
      selectedRoute
    };
    return resolvedState;
  }

  return {
    name: 'unitup:gateway',
    apply: 'serve',

    /**
     * Merges gateway hostname into Vite's allowedHosts while preserving user HMR settings untouched.
     * Does nothing during `vite build` / `vite preview`.
     *
     * @param {object} userConfig
     * @param {{ command?: string }} env
     */
    async config(userConfig = {}, env = {}) {
      activeCommand = env.command || 'serve';
      if (activeCommand !== 'serve') {
        return undefined;
      }

      const rootDir = userConfig.root ? path.resolve(process.cwd(), userConfig.root) : process.cwd();
      const state = await loadAndSelect(rootDir);
      const domain = state.selectedRoute.domain;
      const existingServer = userConfig.server || {};

      // Only merge allowedHosts; leave user's server.hmr completely untouched so Vite preserves
      // custom HMR config and default @vite/client connects over window.location.host (gateway port).
      return {
        server: {
          allowedHosts: mergeAllowedHosts(existingServer.allowedHosts, domain)
        }
      };
    },

    /**
     * Captures resolved Vite command so `configureServer` is strictly a no-op outside `serve`.
     *
     * @param {{ command?: string, root?: string }} resolvedConfig
     */
    configResolved(resolvedConfig = {}) {
      if (resolvedConfig.command) {
        activeCommand = resolvedConfig.command;
      }
    },

    /**
     * Hooks into the Vite dev server lifecycle after the HTTP server actually binds a port.
     *
     * @param {object} server
     */
    configureServer(server) {
      if (activeCommand !== 'serve') {
        return;
      }

      const rootDir = server?.config?.root ? path.resolve(server.config.root) : process.cwd();
      const stateSnapshot = resolvedState;
      resolvedState = null;

      const logger = resolveLogger(server, options.logger);
      const client = new GatewayControlClient({ gatewayDir: options.gatewayDir });
      const instanceId = `vite-${process.pid}-${crypto.randomUUID()}`;

      let activeState = stateSnapshot;
      let activeTargetUrl = null;
      let activeGatewayUrl = null;
      let activeGatewayPort = null;
      let connected = false;
      let closed = false;
      let retryAttempt = 0;
      let retryTimer = null;
      let heartbeatTimer = null;
      let offlineLogged = false;
      let lastConflictSignature = null;
      const hintedCustomDomains = new Set();
      let connectingPromise = null;
      let cleanupPromise = null;
      let watchedConfigPath = null;
      let onConfigWatchChange = null;

      // Wrap server.printUrls so Vite's banner also includes the Unitup gateway URL once connected
      if (typeof server.printUrls === 'function') {
        const originalPrintUrls = server.printUrls.bind(server);
        server.printUrls = () => {
          originalPrintUrls();
          if (activeGatewayUrl && activeState) {
            logger.info(`  ➜  Unitup:  ${activeGatewayUrl} (${activeState.selectedRoute.name})`);
          }
        };
      }

      const clearTimers = () => {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      };

      const scheduleRetry = () => {
        if (closed || retryTimer) return;
        const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** retryAttempt);
        retryAttempt = Math.min(retryAttempt + 1, 20);
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (!closed) {
            void attemptConnect();
          }
        }, delay);
        if (typeof retryTimer.unref === 'function') {
          retryTimer.unref();
        }
      };

      const startHeartbeat = () => {
        if (closed || heartbeatTimer || heartbeatIntervalMs <= 0 || !activeState) return;
        const domain = activeState.selectedRoute.domain;
        heartbeatTimer = setInterval(() => {
          if (closed || !connected) return;
          void (async () => {
            try {
              const res = await client.request(
                'heartbeat',
                { instanceId, domains: [domain] },
                Math.min(2000, Math.max(500, heartbeatIntervalMs))
              );
              if (res && Array.isArray(res.missing) && res.missing.includes(domain)) {
                connected = false;
                activeGatewayUrl = null;
                clearTimers();
                retryAttempt = 0;
                void attemptConnect();
              }
            } catch {
              connected = false;
              activeGatewayUrl = null;
              clearTimers();
              retryAttempt = 0;
              scheduleRetry();
            }
          })();
        }, heartbeatIntervalMs);
        if (typeof heartbeatTimer.unref === 'function') {
          heartbeatTimer.unref();
        }
      };

      const maybeLogCustomHostHints = (routes) => {
        for (const r of routes || []) {
          if (!isCustomDomain(r.domain) || hintedCustomDomains.has(r.domain)) continue;
          const entry = inspectHostEntry(r.domain, options.hostsPath);
          if (!entry.present) {
            hintedCustomDomains.add(r.domain);
            logger.warn(
              `[unitup] Custom domain "${r.domain}" is not in your hosts file yet.\n` +
                `[unitup] Run once in your terminal: unitup gateway hosts add ${r.domain}`
            );
          }
        }
      };

      const attemptConnect = async () => {
        if (closed || !activeTargetUrl) return;
        if (connectingPromise) return connectingPromise;

        connectingPromise = (async () => {
          try {
            if (!activeState) {
              activeState = await loadAndSelect(rootDir);
            }
            const { selectedRoute, projectRoot, configPath, loaded } = activeState;

            const regRes = await client.request('registerDynamic', {
              domain: selectedRoute.domain,
              routeName: selectedRoute.name,
              target: activeTargetUrl,
              scope: selectedRoute.scope,
              lanInterface: selectedRoute.lanInterface || null,
              projectRoot,
              configPath,
              pid: process.pid,
              instanceId
            });

            if (closed) {
              await client
                .request('unregisterDynamic', { domain: selectedRoute.domain, instanceId }, 1000)
                .catch(() => {});
              return;
            }

            if (!regRes?.ok && regRes?.code === 'DOMAIN_CONFLICT') {
              connected = false;
              activeGatewayUrl = null;
              const owner = regRes.conflict || {};
              const sig = `${owner.domain}|${owner.projectRoot}|${owner.target}|${owner.pid}`;
              if (sig !== lastConflictSignature) {
                lastConflictSignature = sig;
                logger.warn(
                  `[unitup] Domain conflict for "${selectedRoute.domain}": already owned by ` +
                    `${owner.projectRoot || 'another project'} -> ${owner.target || 'unknown target'}` +
                    `${owner.pid ? ` (PID ${owner.pid})` : ''}.\n` +
                    `[unitup] Keeping existing route active. Direct Vite URL: ${activeTargetUrl}`
                );
              }
              scheduleRetry();
              return;
            }

            const wasConnected = connected;
            connected = true;
            retryAttempt = 0;
            offlineLogged = false;
            lastConflictSignature = null;
            activeGatewayPort = regRes.port;
            activeGatewayUrl = regRes.url || formatGatewayUrl(selectedRoute.domain, regRes.port);

            if (!wasConnected) {
              logger.info(`[unitup] Gateway route ready: ${activeGatewayUrl} -> ${activeTargetUrl}`);
            }

            maybeLogCustomHostHints(activeState.routes);

            // Reconcile static routes from the same project config via shared apply helper
            if (applyStaticEnabled) {
              const staticRes = await applyProjectRoutes({
                client,
                loaded
              });
              for (const item of staticRes.applied || []) {
                logger.info(`[unitup] Static route applied: ${item.url} -> ${item.target}`);
              }
              for (const item of staticRes.removed || []) {
                logger.info(`[unitup] Static route removed: ${item.domain}`);
              }
              for (const conflict of staticRes.conflicts || []) {
                logger.warn(
                  `[unitup] Static route conflict for "${conflict.domain}": already owned by ` +
                    `${conflict.owner?.projectRoot || 'another project'} -> ${conflict.owner?.target || 'unknown target'}.`
                );
              }
            }

            startHeartbeat();
          } catch (err) {
            connected = false;
            activeGatewayUrl = null;
            if (!offlineLogged) {
              offlineLogged = true;
              const domainLabel = activeState?.selectedRoute?.domain || 'configured domain';
              const startHint = getGatewayStartHint(options.gatewayDir);
              logger.warn(
                `[unitup] Gateway is not running (${err?.code || 'offline'}). ` +
                  `Vite is available directly at ${activeTargetUrl}.\n` +
                  `[unitup] Start the gateway to enable ${domainLabel}: ${startHint}`
              );
            }
            scheduleRetry();
          } finally {
            connectingPromise = null;
          }
        })();

        return connectingPromise;
      };

      const cleanup = () => {
        if (cleanupPromise) return cleanupPromise;
        closed = true;
        clearTimers();

        if (watchedConfigPath && onConfigWatchChange && server.watcher && typeof server.watcher.off === 'function') {
          server.watcher.off('change', onConfigWatchChange);
          watchedConfigPath = null;
          onConfigWatchChange = null;
        }

        cleanupPromise = (async () => {
          if (activeTargetUrl && activeState) {
            try {
              await client.request('unregisterDynamic', { domain: activeState.selectedRoute.domain, instanceId }, 1000);
            } catch {
              // Gateway may already be stopped; ignore on shutdown
            }
          }
        })();

        return cleanupPromise;
      };

      // Await dynamic route unregistration during server.close() so Vite config reload / server.restart()
      // releases ownership cleanly before the restarted dev server registers its new instanceId.
      if (typeof server.close === 'function') {
        const originalClose = server.close.bind(server);
        server.close = async (...args) => {
          await cleanup();
          return originalClose(...args);
        };
      }

      // Reload Vite cleanly when unitup.config.* is edited during dev
      if (
        activeState?.configPath &&
        server.watcher &&
        typeof server.watcher.add === 'function' &&
        typeof server.watcher.on === 'function' &&
        typeof server.restart === 'function'
      ) {
        watchedConfigPath = path.resolve(activeState.configPath);
        onConfigWatchChange = (changedFile) => {
          if (closed) return;
          if (path.resolve(changedFile) === watchedConfigPath) {
            void server.restart();
          }
        };
        server.watcher.add(watchedConfigPath);
        server.watcher.on('change', onConfigWatchChange);
      }

      const onListening = () => {
        if (closed || !server.httpServer) return;
        const addr = server.httpServer.address();
        if (!addr || typeof addr === 'string') return;
        const protocol = server.config?.server?.https ? 'https' : 'http';
        activeTargetUrl = addressToLocalTargetUrl(addr, protocol);
        void attemptConnect();
      };

      if (server.httpServer) {
        server.httpServer.once('close', () => {
          void cleanup();
        });

        if (server.httpServer.listening) {
          onListening();
        } else {
          server.httpServer.once('listening', onListening);
        }
      }

      server.__unitupGateway = {
        instanceId,
        getGatewayUrl: () => activeGatewayUrl,
        getGatewayPort: () => activeGatewayPort,
        getTargetUrl: () => activeTargetUrl,
        isConnected: () => connected,
        reconnectNow: () => attemptConnect(),
        cleanup
      };
    }
  };
}

export default unitup;
