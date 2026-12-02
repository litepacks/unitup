import { UnitupError } from '../errors.js';
import { loadProjectConfig, normalizeRoutes } from './config.js';
import { GatewayControlClient } from './control.js';

/**
 * Shared project static-route reconciliation used by BOTH `unitup gateway apply`
 * and the `unitup/vite` plugin for hybrid configs.
 *
 * - Idempotent: repeated calls do not duplicate routes.
 * - Prunes static routes removed from this project's config.
 * - Never modifies routes belonging to other projects.
 * - Never starts or stops any upstream application process.
 *
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {string} [options.configPath]
 * @param {string} [options.gatewayDir]
 * @param {GatewayControlClient} [options.client]
 * @param {{ configPath: string, projectRoot: string, config: object }} [options.loaded]
 * @returns {Promise<object>}
 */
export async function applyProjectRoutes(options = {}) {
  const loaded =
    options.loaded ||
    (await loadProjectConfig({
      cwd: options.cwd,
      configPath: options.configPath
    }));

  if (!loaded) {
    throw new UnitupError(
      'No unitup project config file found (expected unitup.config.ts, unitup.config.js, unitup.config.json, or --config <path>).',
      'ERR_CONFIG_NOT_FOUND'
    );
  }

  const routes = normalizeRoutes(loaded.config, {
    projectRoot: loaded.projectRoot,
    configPath: loaded.configPath
  });
  const staticRoutes = routes
    .filter((r) => r.type === 'static')
    .map((r) => ({
      routeName: r.name,
      domain: r.domain,
      target: r.target,
      scope: r.scope,
      lanInterface: r.lanInterface
    }));
  const dynamicRoutes = routes.filter((r) => r.type === 'dynamic');

  const client = options.client || new GatewayControlClient({ gatewayDir: options.gatewayDir });
  const result = await client.request('applyStatic', {
    projectRoot: loaded.projectRoot,
    configPath: loaded.configPath,
    routes: staticRoutes
  });

  return {
    projectRoot: loaded.projectRoot,
    configPath: loaded.configPath,
    staticCount: staticRoutes.length,
    dynamicCount: dynamicRoutes.length,
    ...result
  };
}
