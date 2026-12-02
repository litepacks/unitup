import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  addressToLocalTargetUrl,
  defineConfig,
  findGatewayProjectConfig,
  formatGatewayUrl,
  loadProjectConfig,
  normalizeRoutes,
  selectDynamicRoute,
  validateDomain,
  validateTargetUrl
} from '../src/gateway/index.js';
import { defineConfig as rootDefineConfig } from '../src/index.js';

describe('Gateway Config Loader, Validation & Route Selection', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitup-gw-cfg-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('defineConfig is exported from main unitup package and gateway module', () => {
    const sample = { routes: { studio: { domain: 'studio.webspresso.localhost' } } };
    assert.strictEqual(rootDefineConfig(sample), sample);
    assert.strictEqual(defineConfig(sample), sample);
  });

  test('monorepo config discovery walks upward from nested Vite root and supports explicit configPath', async () => {
    const monorepoRoot = path.join(tmpDir, 'repo');
    const nestedApp = path.join(monorepoRoot, 'apps', 'studio');
    fs.mkdirSync(nestedApp, { recursive: true });

    const rootConfigPath = path.join(monorepoRoot, 'unitup.config.json');
    fs.writeFileSync(
      rootConfigPath,
      JSON.stringify({
        routes: {
          studio: { domain: 'studio.webspresso.localhost' },
          api: { domain: 'api.webspresso.localhost', target: 'http://127.0.0.1:3030' }
        }
      }),
      'utf8'
    );

    assert.equal(findGatewayProjectConfig(nestedApp), rootConfigPath);

    const loaded = await loadProjectConfig({ cwd: nestedApp });
    assert.equal(loaded.configPath, rootConfigPath);
    assert.equal(loaded.projectRoot, monorepoRoot);
    assert.equal(loaded.config.routes.studio.domain, 'studio.webspresso.localhost');

    // Explicit config path override
    const altConfigPath = path.join(nestedApp, 'custom.unitup.json');
    fs.writeFileSync(
      altConfigPath,
      JSON.stringify({ routes: { web: { domain: 'web.webspresso.localhost' } } }),
      'utf8'
    );
    const explicitLoaded = await loadProjectConfig({ cwd: nestedApp, configPath: './custom.unitup.json' });
    assert.equal(explicitLoaded.configPath, altConfigPath);
    assert.equal(explicitLoaded.projectRoot, nestedApp);
    assert.equal(explicitLoaded.config.routes.web.domain, 'web.webspresso.localhost');
  });

  test('loads TypeScript unitup.config.ts with aliased import, defineConfig and coexisting services + routes', async () => {
    const tsConfigPath = path.join(tmpDir, 'unitup.config.ts');
    fs.writeFileSync(
      tsConfigPath,
      [
        "import { defineConfig as defineUnitupConfig, type UnitupProjectConfig } from 'unitup';",
        'const extra: string = "studio.webspresso.localhost";',
        'export default defineUnitupConfig({',
        '  services: {',
        '    worker: { script: "./worker.js" }',
        '  },',
        '  routes: {',
        '    studio: {',
        '      domain: extra,',
        '    },',
        '    api: {',
        '      domain: "api.webspresso.localhost",',
        '      target: "http://127.0.0.1:3030",',
        '    },',
        '    mobile: {',
        '      domain: "studio.local",',
        '      target: "http://127.0.0.1:5173",',
        '      lan: { enabled: true, interface: "en0" }',
        '    }',
        '  }',
        '} satisfies UnitupProjectConfig);'
      ].join('\n'),
      'utf8'
    );

    const loaded = await loadProjectConfig({ cwd: tmpDir });
    assert.ok(loaded);
    assert.equal(loaded.configPath, tsConfigPath);
    assert.equal(loaded.config.services.worker.script, './worker.js');

    const routes = normalizeRoutes(loaded.config, {
      projectRoot: loaded.projectRoot,
      configPath: loaded.configPath
    });
    assert.equal(routes.length, 3);

    const studio = routes.find((r) => r.name === 'studio');
    assert.equal(studio.type, 'dynamic');
    assert.equal(studio.scope, 'local');
    assert.equal(studio.domainKind, 'localhost');

    const api = routes.find((r) => r.name === 'api');
    assert.equal(api.type, 'static');
    assert.equal(api.target, 'http://127.0.0.1:3030');
    assert.equal(api.scope, 'local');

    const mobile = routes.find((r) => r.name === 'mobile');
    assert.equal(mobile.type, 'static');
    assert.equal(mobile.scope, 'lan');
    assert.equal(mobile.lan, true);
    assert.equal(mobile.lanInterface, 'en0');
    assert.equal(mobile.domainKind, 'local');
  });

  test('loads routes-only ESM unitup.config.mjs without services', async () => {
    const mjsPath = path.join(tmpDir, 'unitup.config.mjs');
    fs.writeFileSync(
      mjsPath,
      'export default { routes: { app: { domain: "otelia.test", target: "http://127.0.0.1:4000" } } };\n',
      'utf8'
    );

    const loaded = await loadProjectConfig({ cwd: tmpDir });
    const routes = normalizeRoutes(loaded.config, loaded);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].domain, 'otelia.test');
    assert.equal(routes[0].domainKind, 'custom');
    assert.equal(routes[0].hosts, true);
  });

  test('loads ESM unitup.config.js with defineConfig inside a CommonJS project directory', async () => {
    const cjsProj = path.join(tmpDir, 'cjs-proj');
    fs.mkdirSync(cjsProj, { recursive: true });
    fs.writeFileSync(path.join(cjsProj, 'package.json'), JSON.stringify({ name: 'cjs-proj', type: 'commonjs' }));
    fs.writeFileSync(
      path.join(cjsProj, 'unitup.config.js'),
      "import { defineConfig } from 'unitup';\nexport default defineConfig({ routes: { web: { domain: 'web.cjs.localhost' } } });\n",
      'utf8'
    );

    const loaded = await loadProjectConfig({ cwd: cjsProj });
    assert.ok(loaded);
    const routes = normalizeRoutes(loaded.config, loaded);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].domain, 'web.cjs.localhost');
  });

  test('validates domains, target URLs, and rejects duplicate domains', () => {
    assert.equal(validateDomain('Studio.Webspresso.LOCALHOST'), 'studio.webspresso.localhost');
    assert.throws(() => validateDomain('http://studio.localhost'), /bare hostname/);
    assert.throws(() => validateDomain('studio.localhost:8080'), /bare hostname/);
    assert.throws(() => validateDomain('127.0.0.1'), /IP literals/);
    assert.throws(() => validateDomain('bad_host!.localhost'), /invalid characters/);

    assert.equal(validateTargetUrl('http://127.0.0.1:3030/'), 'http://127.0.0.1:3030');
    assert.equal(validateTargetUrl('http://[::1]:5173'), 'http://[::1]:5173');
    assert.throws(() => validateTargetUrl('ftp://127.0.0.1:21'), /only http: and https:/);
    assert.throws(() => validateTargetUrl('http://user:pass@127.0.0.1:3030'), /credentials/);

    assert.throws(
      () =>
        normalizeRoutes({
          routes: {
            a: { domain: 'dup.webspresso.localhost' },
            b: { domain: 'DUP.webspresso.localhost', target: 'http://127.0.0.1:3000' }
          }
        }),
      /Duplicate domain/
    );
  });

  test('selectDynamicRoute picks sole dynamic route, supports explicit route, and lists candidates on ambiguity', () => {
    const singleDynamic = normalizeRoutes({
      routes: {
        studio: { domain: 'studio.webspresso.localhost' },
        api: { domain: 'api.webspresso.localhost', target: 'http://127.0.0.1:3030' }
      }
    });
    assert.equal(selectDynamicRoute(singleDynamic).name, 'studio');
    assert.equal(selectDynamicRoute(singleDynamic, 'studio').name, 'studio');
    assert.throws(() => selectDynamicRoute(singleDynamic, 'api'), /fixed target/);
    assert.throws(() => selectDynamicRoute(singleDynamic, 'missing'), /Available routes/);

    const multiDynamic = normalizeRoutes({
      routes: {
        studio: { domain: 'studio.webspresso.localhost' },
        admin: { domain: 'admin.webspresso.localhost' }
      }
    });
    assert.throws(() => selectDynamicRoute(multiDynamic), /Multiple dynamic routes.*studio.*admin.*unitup\(\{ route:/);
    assert.equal(selectDynamicRoute(multiDynamic, 'admin').name, 'admin');
  });

  test('formats gateway URLs and normalizes wildcard listening addresses', () => {
    assert.equal(formatGatewayUrl('studio.webspresso.localhost', 80), 'http://studio.webspresso.localhost');
    assert.equal(formatGatewayUrl('studio.webspresso.localhost', 8080), 'http://studio.webspresso.localhost:8080');

    assert.equal(addressToLocalTargetUrl({ address: '0.0.0.0', family: 'IPv4', port: 5174 }), 'http://127.0.0.1:5174');
    assert.equal(addressToLocalTargetUrl({ address: '::', family: 'IPv6', port: 5175 }), 'http://[::1]:5175');
    assert.equal(
      addressToLocalTargetUrl({ address: '127.0.0.1', family: 'IPv4', port: 5176 }),
      'http://127.0.0.1:5176'
    );
  });
});
