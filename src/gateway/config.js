import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { UnitupError } from '../errors.js';
import {
  CONFIG_FILENAMES,
  DEFAULT_GATEWAY_PORT,
  classifyDomain,
  getGatewayConfigPath,
  getGatewayDir,
  normalizeHostname
} from './constants.js';

/**
 * Type-safe identity helper for unitup.config.ts / unitup.config.js files.
 * Supports services, routes, or both in the same project config.
 *
 * @template T
 * @param {T} config
 * @returns {T}
 */
export function defineConfig(config) {
  return config;
}

/**
 * Reads machine-level gateway preferences (~/.config/unitup/gateway/config.json).
 *
 * @param {string} [gatewayDir]
 * @returns {{ port?: number, lanInterface?: string, lanHost?: string, lanEnabled?: boolean }}
 */
export function readGatewayConfig(gatewayDir) {
  try {
    const file = getGatewayConfigPath(gatewayDir);
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Saves machine-level gateway preferences (~/.config/unitup/gateway/config.json).
 *
 * @param {object} partial
 * @param {string} [gatewayDir]
 * @returns {object}
 */
export function saveGatewayConfig(partial = {}, gatewayDir) {
  const dir = getGatewayDir(gatewayDir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const file = getGatewayConfigPath(gatewayDir);
  const current = readGatewayConfig(gatewayDir);
  const next = { ...current, ...partial };
  for (const key of Object.keys(next)) {
    if (next[key] === undefined) {
      delete next[key];
    }
  }
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return next;
}

/**
 * Returns the configured default gateway port on this machine.
 *
 * @param {string} [gatewayDir]
 * @returns {number}
 */
export function getConfiguredGatewayPort(gatewayDir) {
  const cfg = readGatewayConfig(gatewayDir);
  if (cfg.port !== undefined && Number.isInteger(Number(cfg.port)) && Number(cfg.port) > 0) {
    return Number(cfg.port);
  }
  return DEFAULT_GATEWAY_PORT;
}

/**
 * Walks upward from startDir to find a unitup config file (monorepo-friendly).
 *
 * @param {string} [startDir=process.cwd()]
 * @returns {string|null}
 */
export function findGatewayProjectConfig(startDir = process.cwd()) {
  let current = path.resolve(startDir);
  while (true) {
    for (const filename of CONFIG_FILENAMES) {
      const candidate = path.join(current, filename);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Rewrites bare 'unitup' imports and relative imports to absolute file:// URLs
 * so a transpiled temporary module in os.tmpdir() resolves cleanly without touching project files.
 *
 * @param {string} code
 * @param {string} configDir
 * @returns {string}
 */
function rewriteConfigImports(code, configDir) {
  const pkgIndexUrl = new URL('../index.js', import.meta.url).href;
  const pkgGatewayUrl = new URL('./index.js', import.meta.url).href;
  const pkgViteUrl = new URL('../vite.js', import.meta.url).href;

  const rewriteSpecifier = (spec) => {
    if (spec === 'unitup') return pkgIndexUrl;
    if (spec === 'unitup/gateway') return pkgGatewayUrl;
    if (spec === 'unitup/vite') return pkgViteUrl;
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const resolved = path.resolve(configDir, spec);
      return pathToFileURL(resolved).href;
    }
    return spec;
  };

  return code
    .replace(
      /(\bfrom\s*['"])([^'"]+)(['"])/g,
      (_, prefix, spec, suffix) => `${prefix}${rewriteSpecifier(spec)}${suffix}`
    )
    .replace(
      /(\bimport\s*\(\s*['"])([^'"]+)(['"]\s*\))/g,
      (_, prefix, spec, suffix) => `${prefix}${rewriteSpecifier(spec)}${suffix}`
    );
}

/**
 * Lightweight zero-dependency TypeScript stripper for declarative config files on Node 20.x
 * when neither Node's built-in stripTypeScriptTypes nor project-local `typescript` is available.
 *
 * @param {string} source
 * @returns {string}
 */
export function stripSimpleTypeScript(source) {
  let code = source;
  // Remove `import type { ... } from '...'` and `import type Foo from '...'`
  code = code.replace(/^\s*import\s+type\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?\s*$/gm, '');
  // Remove inline `type ` modifiers inside named imports: `import { type Foo, defineConfig } from 'unitup'`
  code = code.replace(/import\s*\{([^}]+)\}\s*from/g, (_, inner) => {
    const kept = inner
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part && !/^type\s+/.test(part));
    return `import { ${kept.join(', ')} } from`;
  });
  // Remove `export type ...;` and `type Foo = ...;`
  code = code.replace(/^\s*(?:export\s+)?type\s+[A-Za-z_$][\w$]*\s*(?:<[^>]+>)?\s*=\s*[\s\S]*?;\s*$/gm, '');
  // Remove `interface Foo { ... }` blocks
  code = code.replace(/^\s*(?:export\s+)?interface\s+[A-Za-z_$][\w$]*\s*(?:<[^>]+>)?\s*\{[\s\S]*?\}\s*$/gm, '');
  // Remove `satisfies SomeType`
  code = code.replace(/\bsatisfies\s+[A-Za-z_$][\w$.<>[\]\s|&]*(?=[,;)\n\r}])/g, '');
  // Remove `as const` and `as SomeType` ONLY outside import/export specifier lists
  code = code
    .split('\n')
    .map((line) => {
      if (/^\s*(?:import|export)\s+(?:\*|\{)/.test(line)) {
        return line;
      }
      return line.replace(/\bas\s+(?:const|[A-Za-z_$][\w$.<>[\]|&\s]*)(?=[,;)\n\r}])/g, '');
    })
    .join('\n');
  // Remove simple variable type annotations: `const cfg: UnitupConfig = ...`
  code = code.replace(/\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$.<>[\]|&\s]*?(\s*=)/g, '$1 $2$3');
  return code;
}

/**
 * Loads a TypeScript config file cleanly across Node 20+ without external dependencies.
 *
 * @param {string} resolvedPath
 * @param {number} mtimeMs
 * @returns {Promise<any>}
 */
async function loadTypeScriptConfig(resolvedPath, mtimeMs) {
  // 1. Try native import first (Node 22.18+/23+ or active TS loader)
  try {
    const mod = await import(`${pathToFileURL(resolvedPath).href}?t=${mtimeMs}`);
    return mod?.default ?? mod;
  } catch (nativeErr) {
    const code = nativeErr?.code;
    if (
      code !== 'ERR_UNKNOWN_FILE_EXTENSION' &&
      code !== 'ERR_MODULE_NOT_FOUND' &&
      code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' &&
      !(nativeErr instanceof SyntaxError)
    ) {
      throw nativeErr;
    }
  }

  const rawSource = fs.readFileSync(resolvedPath, 'utf8');
  let jsCode = null;

  // 2. Try Node 22.6+ built-in module.stripTypeScriptTypes
  try {
    const nodeModule = await import('node:module');
    if (typeof nodeModule.stripTypeScriptTypes === 'function') {
      jsCode = nodeModule.stripTypeScriptTypes(rawSource, { mode: 'transform' });
    }
  } catch {
    // fallback below
  }

  // 3. Try optional project-local TypeScript compiler if present in user's project
  if (jsCode === null) {
    try {
      const req = createRequire(resolvedPath);
      const ts = req('typescript');
      if (ts && typeof ts.transpileModule === 'function') {
        const out = ts.transpileModule(rawSource, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022
          }
        });
        jsCode = out.outputText;
      }
    } catch {
      // fallback below
    }
  }

  // 4. Built-in zero-dep fallback stripper
  if (jsCode === null) {
    jsCode = stripSimpleTypeScript(rawSource);
  }

  const rewritten = rewriteConfigImports(jsCode, path.dirname(resolvedPath));
  const tmpFile = path.join(os.tmpdir(), `unitup-cfg-${process.pid}-${crypto.randomBytes(6).toString('hex')}.mjs`);

  try {
    fs.writeFileSync(tmpFile, rewritten, { encoding: 'utf8', mode: 0o600 });
    const mod = await import(`${pathToFileURL(tmpFile).href}?t=${mtimeMs}`);
    return mod?.default ?? mod;
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup errors
    }
  }
}

/**
 * Loads a project config file (JSON, JS, MJS, CJS, TS, MTS).
 * Refuses to execute arbitrary JS/TS project configs when running as root unless explicitly allowed.
 *
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {string} [options.configPath]
 * @param {boolean} [options.allowRootCodeConfig=false]
 * @returns {Promise<{ configPath: string, projectRoot: string, config: object } | null>}
 */
export async function loadProjectConfig(options = {}) {
  const baseDir = options.cwd ? path.resolve(options.cwd) : process.cwd();
  let resolvedPath = null;

  if (options.configPath) {
    resolvedPath = path.resolve(baseDir, options.configPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new UnitupError(`Config file not found: ${resolvedPath}`, 'ERR_CONFIG_NOT_FOUND');
    }
    if (fs.statSync(resolvedPath).isDirectory()) {
      const foundInDir = findGatewayProjectConfig(resolvedPath);
      if (!foundInDir) {
        throw new UnitupError(`No unitup config file found in directory: ${resolvedPath}`, 'ERR_CONFIG_NOT_FOUND');
      }
      resolvedPath = foundInDir;
    }
  } else {
    resolvedPath = findGatewayProjectConfig(baseDir);
    if (!resolvedPath) {
      return null;
    }
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const projectRoot = path.dirname(resolvedPath);
  const stat = fs.statSync(resolvedPath);

  if (ext === '.json') {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
    } catch (err) {
      throw new UnitupError(`Failed to parse JSON config "${resolvedPath}": ${err.message}`, 'ERR_INVALID_CONFIG');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new UnitupError(`Config "${resolvedPath}" must export an object.`, 'ERR_INVALID_CONFIG');
    }
    return { configPath: resolvedPath, projectRoot, config: parsed };
  }

  // Privilege boundary: do not execute user JS/TS project config as root
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot && !options.allowRootCodeConfig && !process.env.UNITUP_ALLOW_ROOT_CONFIG) {
    throw new UnitupError(
      `Refusing to execute JS/TS project config "${resolvedPath}" with root privileges. ` +
        'Load project config as your normal user and pass explicit --host flags for privileged hosts updates.',
      'ERR_ROOT_CONFIG_DISALLOWED'
    );
  }

  let loaded;
  if (ext === '.ts' || ext === '.mts') {
    try {
      loaded = await loadTypeScriptConfig(resolvedPath, stat.mtimeMs);
    } catch (err) {
      if (err instanceof UnitupError) throw err;
      throw new UnitupError(`Failed to load config "${resolvedPath}": ${err.message}`, 'ERR_INVALID_CONFIG');
    }
  } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    try {
      const mod = await import(`${pathToFileURL(resolvedPath).href}?t=${stat.mtimeMs}`);
      loaded = mod?.default ?? mod;
    } catch (err) {
      if (ext !== '.cjs' && (err?.code === 'ERR_MODULE_NOT_FOUND' || err instanceof SyntaxError)) {
        const rawSource = fs.readFileSync(resolvedPath, 'utf8');
        const rewritten = rewriteConfigImports(rawSource, path.dirname(resolvedPath));
        const tmpFile = path.join(
          os.tmpdir(),
          `unitup-cfg-${process.pid}-${crypto.randomBytes(6).toString('hex')}.mjs`
        );
        try {
          fs.writeFileSync(tmpFile, rewritten, { encoding: 'utf8', mode: 0o600 });
          const mod = await import(`${pathToFileURL(tmpFile).href}?t=${stat.mtimeMs}`);
          loaded = mod?.default ?? mod;
        } catch (fallbackErr) {
          throw new UnitupError(
            `Failed to load config "${resolvedPath}": ${fallbackErr.message}`,
            'ERR_INVALID_CONFIG'
          );
        } finally {
          try {
            fs.unlinkSync(tmpFile);
          } catch {
            // ignore cleanup errors
          }
        }
      } else {
        throw new UnitupError(`Failed to load config "${resolvedPath}": ${err.message}`, 'ERR_INVALID_CONFIG');
      }
    }
  } else {
    throw new UnitupError(
      `Unsupported config file extension "${ext}" for "${resolvedPath}". Supported: .ts, .mts, .js, .mjs, .cjs, .json.`,
      'ERR_INVALID_CONFIG'
    );
  }

  if (typeof loaded === 'function') {
    loaded = await loaded();
  }

  if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
    throw new UnitupError(`Config "${resolvedPath}" must default-export an object.`, 'ERR_INVALID_CONFIG');
  }

  return { configPath: resolvedPath, projectRoot, config: loaded };
}

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Validates and normalizes a route hostname.
 *
 * @param {string} rawDomain
 * @param {string} [routeName]
 * @returns {string}
 */
export function validateDomain(rawDomain, routeName = '') {
  const ctx = routeName ? ` for route "${routeName}"` : '';
  if (!rawDomain || typeof rawDomain !== 'string') {
    throw new UnitupError(`Domain${ctx} must be a non-empty string.`, 'ERR_INVALID_DOMAIN');
  }

  const trimmed = rawDomain.trim();
  if (/[\s/\\:?#@]/.test(trimmed) || trimmed.includes('://')) {
    throw new UnitupError(
      `Invalid domain "${rawDomain}"${ctx}: provide a bare hostname without scheme, port, or path (e.g. "studio.webspresso.localhost").`,
      'ERR_INVALID_DOMAIN'
    );
  }

  const normalized = normalizeHostname(trimmed);
  if (!normalized || normalized.length > 253) {
    throw new UnitupError(`Invalid domain "${rawDomain}"${ctx}: hostname length is invalid.`, 'ERR_INVALID_DOMAIN');
  }

  if (net.isIP(normalized) !== 0) {
    throw new UnitupError(
      `Invalid domain "${rawDomain}"${ctx}: IP literals are not allowed as route domains.`,
      'ERR_INVALID_DOMAIN'
    );
  }

  const labels = normalized.split('.');
  for (const label of labels) {
    if (!HOSTNAME_LABEL_RE.test(label)) {
      throw new UnitupError(
        `Invalid domain "${rawDomain}"${ctx}: label "${label}" contains invalid characters.`,
        'ERR_INVALID_DOMAIN'
      );
    }
  }

  return normalized;
}

/**
 * Validates and normalizes an upstream target URL (http:// or https://).
 *
 * @param {string} rawTarget
 * @param {string} [routeName]
 * @returns {string}
 */
export function validateTargetUrl(rawTarget, routeName = '') {
  const ctx = routeName ? ` for route "${routeName}"` : '';
  if (!rawTarget || typeof rawTarget !== 'string') {
    throw new UnitupError(`Target${ctx} must be a non-empty URL string.`, 'ERR_INVALID_TARGET');
  }

  let parsed;
  try {
    parsed = new URL(rawTarget.trim());
  } catch {
    throw new UnitupError(
      `Invalid target URL "${rawTarget}"${ctx}: expected an HTTP(S) URL such as "http://127.0.0.1:3030".`,
      'ERR_INVALID_TARGET'
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UnitupError(
      `Invalid target protocol "${parsed.protocol}"${ctx}: only http: and https: targets are supported.`,
      'ERR_INVALID_TARGET'
    );
  }

  if (!parsed.hostname) {
    throw new UnitupError(`Invalid target URL "${rawTarget}"${ctx}: missing host.`, 'ERR_INVALID_TARGET');
  }

  if (parsed.username || parsed.password) {
    throw new UnitupError(
      `Invalid target URL "${rawTarget}"${ctx}: embedded credentials are not supported.`,
      'ERR_INVALID_TARGET'
    );
  }

  return parsed.origin;
}

/**
 * Normalizes and validates `routes` from a loaded project config.
 * Coexists cleanly with `services` or single-service config properties.
 *
 * @param {object} config
 * @param {object} [meta]
 * @param {string} [meta.projectRoot]
 * @param {string} [meta.configPath]
 * @returns {Array<{
 *   name: string,
 *   domain: string,
 *   target: string | null,
 *   type: 'static' | 'dynamic',
 *   lan: boolean,
 *   lanInterface: string | null,
 *   scope: 'local' | 'lan',
 *   domainKind: 'localhost' | 'local' | 'custom',
 *   hosts: boolean,
 *   projectRoot: string,
 *   configPath: string | null
 * }>}
 */
export function normalizeRoutes(config, meta = {}) {
  if (!config || typeof config !== 'object') {
    return [];
  }

  const rawRoutes = config.routes;
  if (rawRoutes === undefined || rawRoutes === null) {
    return [];
  }

  if (typeof rawRoutes !== 'object' || Array.isArray(rawRoutes)) {
    throw new UnitupError('Project config "routes" must be an object keyed by route name.', 'ERR_INVALID_CONFIG');
  }

  const projectRoot = meta.projectRoot ? path.resolve(meta.projectRoot) : process.cwd();
  const configPath = meta.configPath ? path.resolve(meta.configPath) : null;
  const seenDomains = new Map();
  const normalized = [];

  for (const [routeName, rawDef] of Object.entries(rawRoutes)) {
    if (!routeName || !routeName.trim()) {
      throw new UnitupError('Route name in config must be non-empty.', 'ERR_INVALID_CONFIG');
    }
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      throw new UnitupError(`Route "${routeName}" must be an object.`, 'ERR_INVALID_CONFIG');
    }

    const domain = validateDomain(rawDef.domain, routeName);
    if (seenDomains.has(domain)) {
      throw new UnitupError(
        `Duplicate domain "${domain}" configured in routes "${seenDomains.get(domain)}" and "${routeName}".`,
        'ERR_DUPLICATE_DOMAIN'
      );
    }
    seenDomains.set(domain, routeName);

    const hasTarget = rawDef.target !== undefined && rawDef.target !== null && rawDef.target !== '';
    const target = hasTarget ? validateTargetUrl(rawDef.target, routeName) : null;
    const type = hasTarget ? 'static' : 'dynamic';

    let lan = false;
    let lanInterface = null;
    if (rawDef.lan === true) {
      lan = true;
    } else if (rawDef.lan && typeof rawDef.lan === 'object') {
      lan = rawDef.lan.enabled !== false;
      if (rawDef.lan.interface && typeof rawDef.lan.interface === 'string') {
        lanInterface = rawDef.lan.interface.trim() || null;
      }
    }

    const domainKind = classifyDomain(domain);
    const scope = lan ? 'lan' : 'local';
    const hosts = rawDef.hosts !== undefined ? Boolean(rawDef.hosts) : domainKind === 'custom';

    normalized.push({
      name: routeName,
      domain,
      target,
      type,
      lan,
      lanInterface,
      scope,
      domainKind,
      hosts,
      projectRoot,
      configPath
    });
  }

  return normalized;
}

/**
 * Selects the dynamic route for a dev server (e.g. Vite plugin).
 * - If requestedRoute is provided: verifies it exists and is dynamic.
 * - If omitted and exactly 1 dynamic route exists: returns it.
 * - Otherwise throws an actionable error listing available candidates.
 *
 * @param {Array<object>} routes
 * @param {string} [requestedRoute]
 * @returns {object}
 */
export function selectDynamicRoute(routes, requestedRoute) {
  const list = Array.isArray(routes) ? routes : [];
  const dynamicRoutes = list.filter((r) => r.type === 'dynamic');

  if (requestedRoute) {
    const found = list.find((r) => r.name === requestedRoute);
    if (!found) {
      const available = list.length > 0 ? list.map((r) => `"${r.name}" (${r.type})`).join(', ') : 'none';
      throw new UnitupError(
        `Route "${requestedRoute}" was not found in unitup config. Available routes: ${available}.`,
        'ERR_ROUTE_NOT_FOUND'
      );
    }
    if (found.type !== 'dynamic') {
      const dynamicNames = dynamicRoutes.map((r) => `"${r.name}"`).join(', ');
      throw new UnitupError(
        `Route "${requestedRoute}" has a fixed target (${found.target}) and cannot be bound as a dynamic dev server route.` +
          (dynamicNames ? ` Dynamic routes in config: ${dynamicNames}.` : ''),
        'ERR_ROUTE_NOT_DYNAMIC'
      );
    }
    return found;
  }

  if (dynamicRoutes.length === 1) {
    return dynamicRoutes[0];
  }

  if (dynamicRoutes.length === 0) {
    throw new UnitupError(
      'No dynamic route found in unitup config (a route without a fixed "target" is required for Vite).',
      'ERR_NO_DYNAMIC_ROUTE'
    );
  }

  const candidates = dynamicRoutes.map((r) => `"${r.name}" (${r.domain})`).join(', ');
  throw new UnitupError(
    `Multiple dynamic routes found in unitup config: ${candidates}. ` +
      `Specify which one to bind: unitup({ route: '${dynamicRoutes[0].name}' }).`,
    'ERR_AMBIGUOUS_DYNAMIC_ROUTE'
  );
}
