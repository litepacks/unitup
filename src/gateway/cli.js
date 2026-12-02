import { UnitupError } from '../errors.js';
import { formatDuration, formatTable } from '../utils.js';
import { applyProjectRoutes } from './apply.js';
import {
  getConfiguredGatewayPort,
  loadProjectConfig,
  normalizeRoutes,
  readGatewayConfig,
  saveGatewayConfig,
  validateDomain
} from './config.js';
import { DEFAULT_GATEWAY_PORT, FALLBACK_GATEWAY_PORT, getGatewayConfigPath, isCustomDomain } from './constants.js';
import { GatewayControlClient } from './control.js';
import { formatGatewayDoctorReport, probePortBindable, runGatewayDoctor } from './doctor.js';
import { addManagedHosts, readHostsFile, removeManagedHosts } from './hosts.js';
import { GatewayServer, getGatewayStatus, startGatewayDaemon, stopGatewayDaemon } from './server.js';

/**
 * Parses arguments specific to `unitup gateway <subcommand> [options]`.
 *
 * @param {string[]} argv
 */
export function parseGatewayArgs(argv = []) {
  const result = {
    subcommand: '',
    positionals: [],
    flags: {
      port: undefined,
      lan: false,
      lanInterface: '',
      lanHost: '',
      noMdns: false,
      foreground: false,
      config: '',
      cwd: '',
      gatewayDir: '',
      hostsFile: '',
      hosts: [],
      all: false,
      dryRun: false,
      json: false,
      help: false
    }
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      result.flags.help = true;
      i++;
    } else if (arg === '--json') {
      result.flags.json = true;
      i++;
    } else if (arg === '--dry-run') {
      result.flags.dryRun = true;
      i++;
    } else if (arg === '--lan') {
      result.flags.lan = true;
      i++;
    } else if (arg === '--no-mdns') {
      result.flags.noMdns = true;
      i++;
    } else if (arg === '--foreground') {
      result.flags.foreground = true;
      i++;
    } else if (arg === '--all') {
      result.flags.all = true;
      i++;
    } else if (arg === '--port' || arg === '-p') {
      result.flags.port = argv[i + 1];
      i += 2;
    } else if (arg.startsWith('--port=')) {
      result.flags.port = arg.slice(7);
      i++;
    } else if (arg === '--lan-interface' || arg === '--interface') {
      result.flags.lanInterface = argv[i + 1] || '';
      result.flags.lan = true;
      i += 2;
    } else if (arg.startsWith('--lan-interface=')) {
      result.flags.lanInterface = arg.slice(16);
      result.flags.lan = true;
      i++;
    } else if (arg.startsWith('--interface=')) {
      result.flags.lanInterface = arg.slice(12);
      result.flags.lan = true;
      i++;
    } else if (arg === '--lan-host') {
      result.flags.lanHost = argv[i + 1] || '';
      result.flags.lan = true;
      i += 2;
    } else if (arg.startsWith('--lan-host=')) {
      result.flags.lanHost = arg.slice(11);
      result.flags.lan = true;
      i++;
    } else if (arg === '--config') {
      result.flags.config = argv[i + 1] || '';
      i += 2;
    } else if (arg.startsWith('--config=')) {
      result.flags.config = arg.slice(9);
      i++;
    } else if (arg === '--cwd') {
      result.flags.cwd = argv[i + 1] || '';
      i += 2;
    } else if (arg.startsWith('--cwd=')) {
      result.flags.cwd = arg.slice(6);
      i++;
    } else if (arg === '--gateway-dir') {
      result.flags.gatewayDir = argv[i + 1] || '';
      i += 2;
    } else if (arg.startsWith('--gateway-dir=')) {
      result.flags.gatewayDir = arg.slice(14);
      i++;
    } else if (arg === '--hosts-file') {
      result.flags.hostsFile = argv[i + 1] || '';
      i += 2;
    } else if (arg.startsWith('--hosts-file=')) {
      result.flags.hostsFile = arg.slice(13);
      i++;
    } else if (arg === '--host') {
      if (argv[i + 1]) result.flags.hosts.push(argv[i + 1]);
      i += 2;
    } else if (arg.startsWith('--host=')) {
      result.flags.hosts.push(arg.slice(7));
      i++;
    } else if (!arg.startsWith('-')) {
      if (!result.subcommand) {
        result.subcommand = arg;
      } else {
        result.positionals.push(arg);
      }
      i++;
    } else {
      i++;
    }
  }

  return result;
}

export function printGatewayHelp() {
  console.log(`
unitup gateway - Local domain reverse-proxy gateway & project route manager

Usage:
  unitup gateway setup [options]              One-time machine preparation (port, LAN defaults, custom hosts)
  unitup gateway start [options]              Start the local gateway process
  unitup gateway stop                         Stop the gateway (never stops your app processes)
  unitup gateway restart [options]            Restart the gateway process
  unitup gateway status                       Show gateway listeners, PID, LAN/mDNS, and route counts
  unitup gateway apply [--config <path>]      Apply static routes from the current project config
  unitup gateway routes                       List all active routes (URL, upstream, project, scope, status)
  unitup gateway doctor [--config <path>]     Diagnose DNS/hosts, gateway listener, route match, and upstream
  unitup gateway hosts list                   List Unitup-managed entries in the system hosts file
  unitup gateway hosts add [domains...]       Add custom domains (e.g. otelia.test) to the hosts file
  unitup gateway hosts remove [domains...]    Remove Unitup-managed domains (--all to clean all)

Options:
  --port <port>              HTTP port for the gateway (default: configured port or 80)
  --lan                      Enable isolated LAN listener for routes with lan: true
  --lan-interface <name>     Network interface for LAN listener & mDNS (e.g. en0, eth0)
  --lan-host <ip>            Explicit IPv4 bind address for the LAN listener
  --no-mdns                  Disable built-in mDNS announcements for .local routes
  --foreground               Run gateway in the foreground instead of detaching
  --config <path>            Explicit path to unitup.config.*
  --cwd <dir>                Working directory for config discovery
  --host <domain>            Explicit hostname for hosts add/remove (avoids loading JS/TS config as root)
  --hosts-file <path>        Custom hosts file path (for inspection or testing)
  --dry-run                  Preview setup or hosts changes without writing
  --json                     Output structured JSON

Examples:
  unitup gateway setup --port 8080
  unitup gateway start
  unitup gateway apply
  unitup gateway routes
  unitup gateway doctor
  unitup gateway hosts add otelia.test
  unitup gateway stop
`);
}

/**
 * Executes `unitup gateway <subcommand> ...`.
 *
 * @param {string[]} argv - Arguments after `gateway`
 */
export async function runGatewayCli(argv = []) {
  const { subcommand, positionals, flags } = parseGatewayArgs(argv);

  if (flags.help || !subcommand || subcommand === 'help') {
    printGatewayHelp();
    return;
  }

  const gatewayDir = flags.gatewayDir || undefined;
  const parsedPort = flags.port !== undefined && flags.port !== '' ? Number(flags.port) : undefined;
  if (parsedPort !== undefined && (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535)) {
    throw new UnitupError(`Invalid --port value: "${flags.port}".`, 'ERR_INVALID_PORT');
  }

  switch (subcommand) {
    case 'setup':
    case 'init': {
      const existingCfg = readGatewayConfig(gatewayDir);
      const liveStatus = await getGatewayStatus({ gatewayDir, timeoutMs: 400 });
      let chosenPort = parsedPort ?? existingCfg.port ?? DEFAULT_GATEWAY_PORT;
      let portCheck =
        liveStatus.running && liveStatus.port === chosenPort
          ? { available: true, bound: true }
          : await probePortBindable(chosenPort);

      let fallbackReason = null;
      if (!portCheck.available && parsedPort === undefined && chosenPort === DEFAULT_GATEWAY_PORT) {
        fallbackReason =
          portCheck.code === 'EACCES' || portCheck.code === 'EPERM'
            ? `Port 80 requires elevated privileges (${portCheck.code})`
            : portCheck.code === 'EADDRINUSE'
              ? 'Port 80 is already in use (EADDRINUSE)'
              : portCheck.error || `Port 80 unavailable (${portCheck.code})`;
        chosenPort = FALLBACK_GATEWAY_PORT;
        portCheck =
          liveStatus.running && liveStatus.port === chosenPort
            ? { available: true, bound: true }
            : await probePortBindable(chosenPort);
      }

      let selectedLan = null;
      if (flags.lan || flags.lanInterface || flags.lanHost) {
        if (flags.lanHost) {
          selectedLan = { name: flags.lanInterface || null, address: flags.lanHost };
        } else {
          const { selectLanInterface } = await import('./mdns.js');
          selectedLan = selectLanInterface(flags.lanInterface || existingCfg.lanInterface || null);
        }
      }

      const nextCfg = {
        port: chosenPort,
        ...(flags.lan ? { lanEnabled: true } : {}),
        ...(selectedLan?.name ? { lanInterface: selectedLan.name } : {}),
        ...(flags.lanHost ? { lanHost: flags.lanHost } : {})
      };

      if (!flags.dryRun) {
        saveGatewayConfig(nextCfg, gatewayDir);
      }

      // Optionally sync custom domains from explicit --host flags or current project config
      let hostsResult = null;
      let customDomains = flags.hosts.map((d) => validateDomain(d));
      if (customDomains.length === 0) {
        try {
          const loaded = await loadProjectConfig({
            cwd: flags.cwd || process.cwd(),
            configPath: flags.config || undefined
          });
          if (loaded) {
            const routes = normalizeRoutes(loaded.config, {
              projectRoot: loaded.projectRoot,
              configPath: loaded.configPath
            });
            customDomains = routes.filter((r) => r.hosts || isCustomDomain(r.domain)).map((r) => r.domain);
          }
        } catch (err) {
          // Ignore missing/invalid project config during machine-wide setup unless explicit --config was passed
          if (flags.config) throw err;
        }
      }

      if (customDomains.length > 0) {
        hostsResult = addManagedHosts(customDomains, {
          hostsPath: flags.hostsFile || undefined,
          dryRun: flags.dryRun
        });
      }

      const payload = {
        configPath: getGatewayConfigPath(gatewayDir),
        dryRun: flags.dryRun,
        port: chosenPort,
        portCheck,
        fallbackReason,
        lan: selectedLan,
        hosts: hostsResult
      };

      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }

      console.log(
        flags.dryRun
          ? `Dry-run: Gateway machine configuration (${payload.configPath})`
          : `✓ Gateway configured (${payload.configPath})`
      );
      console.log(`Configured port: ${chosenPort}${chosenPort === DEFAULT_GATEWAY_PORT ? ' (portless URLs)' : ''}`);
      if (fallbackReason) {
        console.log(`! ${fallbackReason} — configured fallback port ${chosenPort}.`);
      } else if (!portCheck.available) {
        console.log(
          `! Port ${chosenPort} is currently unavailable (${portCheck.code || portCheck.error}). ` +
            'Run: unitup gateway setup --port 8080'
        );
      }
      if (selectedLan) {
        console.log(`LAN interface: ${selectedLan.name || 'custom'} (${selectedLan.address})`);
      }
      if (hostsResult) {
        for (const d of hostsResult.added) {
          console.log(`${flags.dryRun ? '[dry-run] Would add host' : '✓ Added host'}: ${d} -> 127.0.0.1, ::1`);
        }
        for (const c of hostsResult.conflicts) {
          console.error(`✗ Hosts conflict: "${c.domain}" already has an unmanaged entry in ${hostsResult.hostsPath}.`);
        }
      }
      if (!liveStatus.running) {
        const startCmd =
          chosenPort === DEFAULT_GATEWAY_PORT ? 'unitup gateway start' : `unitup gateway start --port ${chosenPort}`;
        console.log(`\nNext step: ${startCmd}`);
      }
      return;
    }

    case 'start': {
      if (flags.foreground) {
        const server = new GatewayServer({
          gatewayDir,
          port: parsedPort,
          lanEnabled: flags.lan,
          lanInterface: flags.lanInterface || null,
          lanHost: flags.lanHost || null,
          enableMdns: !flags.noMdns
        });
        const status = await server.start();
        if (flags.json) {
          console.log(JSON.stringify(status, null, 2));
        } else {
          console.log(`✓ Unitup gateway listening on port ${status.port} (PID ${status.pid}, foreground)`);
          console.log(`  Local IPv4: ${status.listeners.ipv4}`);
          if (status.listeners.ipv6) console.log(`  Local IPv6: ${status.listeners.ipv6}`);
          if (status.listeners.lan) console.log(`  LAN:        ${status.listeners.lan}`);
          console.log(`  Control:    ${status.controlPath}`);
        }
        const shutdown = async () => {
          await server.close();
          process.exit(0);
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
        return;
      }

      const status = await startGatewayDaemon({
        gatewayDir,
        port: parsedPort,
        lan: flags.lan ? true : undefined,
        lanInterface: flags.lanInterface || undefined,
        lanHost: flags.lanHost || undefined,
        enableMdns: !flags.noMdns
      });

      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }

      if (status.alreadyRunning) {
        console.log(`✓ Unitup gateway is already running on port ${status.port} (PID ${status.pid}).`);
        if (parsedPort !== undefined && parsedPort !== status.port) {
          console.log(`  Tip: Run "unitup gateway restart --port ${parsedPort}" to switch ports.`);
        }
      } else {
        console.log(`✓ Unitup gateway started on port ${status.port} (PID ${status.pid}).`);
      }
      console.log(`  Local IPv4: ${status.listeners.ipv4}`);
      if (status.listeners.ipv6) console.log(`  Local IPv6: ${status.listeners.ipv6}`);
      if (status.listeners.lan) {
        console.log(
          `  LAN:        ${status.listeners.lan}${status.lan?.interface ? ` (${status.lan.interface})` : ''}`
        );
      }
      console.log(`  Control:    ${status.controlPath}`);
      return;
    }

    case 'stop': {
      const res = await stopGatewayDaemon({ gatewayDir });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (res.alreadyStopped) {
        console.log('Unitup gateway is not running.');
      } else {
        console.log(
          `✓ Unitup gateway stopped${res.pid ? ` (PID ${res.pid})` : ''}. Target applications were not affected.`
        );
      }
      return;
    }

    case 'restart': {
      await stopGatewayDaemon({ gatewayDir });
      const status = await startGatewayDaemon({
        gatewayDir,
        port: parsedPort,
        lan: flags.lan ? true : undefined,
        lanInterface: flags.lanInterface || undefined,
        lanHost: flags.lanHost || undefined,
        enableMdns: !flags.noMdns
      });
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(`✓ Unitup gateway restarted on port ${status.port} (PID ${status.pid}).`);
      return;
    }

    case 'status': {
      const status = await getGatewayStatus({ gatewayDir });
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(`Status: ${status.running ? 'running' : 'stopped'}`);
      if (status.running) {
        console.log(`PID: ${status.pid}`);
        console.log(`Port: ${status.port}`);
        console.log(`Uptime: ${formatDuration(status.uptimeMs)}`);
        console.log(`IPv4: ${status.listeners.ipv4 || 'disabled'}`);
        console.log(`IPv6: ${status.listeners.ipv6 || 'unavailable'}`);
        console.log(
          `LAN: ${status.listeners.lan ? `${status.listeners.lan} (${status.lan?.interface || 'custom'})` : 'disabled'}`
        );
        console.log(
          `mDNS: ${status.lan?.mdnsActive ? `active (${status.lan.mdnsDomains.join(', ') || 'idle'})` : 'inactive'}`
        );
        console.log(
          `Routes: ${status.routes.total} total (${status.routes.dynamic} dynamic, ${status.routes.static} static, ${status.routes.lan} LAN)`
        );
      } else {
        const cfgPort = getConfiguredGatewayPort(gatewayDir);
        console.log(`Port: ${cfgPort} (configured)`);
        console.log(
          `Start: ${cfgPort === DEFAULT_GATEWAY_PORT ? 'unitup gateway start' : `unitup gateway start --port ${cfgPort}`}`
        );
      }
      console.log(`Control: ${status.controlPath}`);
      return;
    }

    case 'apply': {
      const res = await applyProjectRoutes({
        cwd: flags.cwd || process.cwd(),
        configPath: flags.config || undefined,
        gatewayDir
      });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        if (!res.ok) process.exitCode = 1;
        return;
      }

      console.log(`Config: ${res.configPath}`);
      for (const r of res.applied || []) {
        console.log(`✓ Applied:   ${r.url} -> ${r.target} [${r.scope}]`);
      }
      for (const r of res.unchanged || []) {
        console.log(`• Unchanged: ${r.url} -> ${r.target} [${r.scope}]`);
      }
      for (const r of res.removed || []) {
        console.log(`- Removed:   ${r.domain}`);
      }
      for (const c of res.conflicts || []) {
        console.error(
          `✗ Conflict:  ${c.domain} is already owned by ${c.owner.projectRoot} -> ${c.owner.target} (${c.owner.type})`
        );
      }

      if (
        (res.applied || []).length === 0 &&
        (res.unchanged || []).length === 0 &&
        (res.removed || []).length === 0 &&
        (res.conflicts || []).length === 0
      ) {
        if (res.dynamicCount > 0) {
          console.log(
            `No static routes to apply (${res.dynamicCount} dynamic route(s) are registered automatically by your dev server).`
          );
        } else {
          console.log('No routes configured in project config.');
        }
      }

      if (!res.ok) {
        process.exitCode = 1;
      }
      return;
    }

    case 'routes':
    case 'ls':
    case 'list': {
      const client = new GatewayControlClient({ gatewayDir });
      const res = await client.request('listRoutes', {});
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      const routes = res.routes || [];
      if (routes.length === 0) {
        console.log('No active gateway routes registered.');
        return;
      }

      const rows = routes.map((r) => ({
        url: r.url,
        upstream: r.target,
        project: r.projectRoot || '-',
        scope: r.scope,
        status: `${r.status || 'active'} (${r.type})`
      }));

      console.log(
        formatTable(rows, [
          { key: 'url', label: 'URL' },
          { key: 'upstream', label: 'UPSTREAM' },
          { key: 'project', label: 'PROJECT' },
          { key: 'scope', label: 'SCOPE' },
          { key: 'status', label: 'STATUS' }
        ])
      );
      return;
    }

    case 'doctor': {
      const report = await runGatewayDoctor({
        cwd: flags.cwd || process.cwd(),
        configPath: flags.config || undefined,
        gatewayDir,
        hostsPath: flags.hostsFile || undefined
      });

      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
        if (!report.healthy) process.exitCode = 1;
        return;
      }

      console.log(formatGatewayDoctorReport(report));
      if (!report.healthy) {
        process.exitCode = 1;
      }
      return;
    }

    case 'hosts': {
      const action = positionals[0] || 'list';
      const hostsPath = flags.hostsFile || undefined;
      const explicitDomains = [...flags.hosts, ...positionals.slice(1)];

      if (action === 'list' || action === 'ls') {
        const info = readHostsFile(hostsPath);
        if (flags.json) {
          console.log(
            JSON.stringify(
              {
                hostsPath: info.hostsPath,
                managedDomains: info.parsed.managedDomains
              },
              null,
              2
            )
          );
          return;
        }
        console.log(`Hosts file: ${info.hostsPath}`);
        if (info.parsed.managedDomains.length === 0) {
          console.log('No Unitup-managed host entries found.');
        } else {
          for (const d of info.parsed.managedDomains) {
            console.log(`  • ${d} -> 127.0.0.1 / ::1`);
          }
        }
        return;
      }

      if (action === 'add' || action === 'sync') {
        let domains = explicitDomains.map((d) => validateDomain(d));
        if (domains.length === 0) {
          const loaded = await loadProjectConfig({
            cwd: flags.cwd || process.cwd(),
            configPath: flags.config || undefined
          });
          if (!loaded) {
            throw new UnitupError(
              'Specify at least one domain (e.g. unitup gateway hosts add otelia.test) or run inside a project with unitup config.',
              'ERR_MISSING_DOMAINS'
            );
          }
          const routes = normalizeRoutes(loaded.config, {
            projectRoot: loaded.projectRoot,
            configPath: loaded.configPath
          });
          domains = routes.filter((r) => r.hosts || isCustomDomain(r.domain)).map((r) => r.domain);
        }

        if (domains.length === 0) {
          if (flags.json) {
            console.log(JSON.stringify({ added: [], alreadyManaged: [], conflicts: [], changed: false }, null, 2));
          } else {
            console.log('No custom domains require hosts file entries.');
          }
          return;
        }

        const res = addManagedHosts(domains, { hostsPath, dryRun: flags.dryRun });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
          if (res.conflicts.length > 0) process.exitCode = 1;
          return;
        }

        for (const d of res.added) {
          console.log(`${flags.dryRun ? '[dry-run] Would add' : '✓ Added'}: ${d} -> 127.0.0.1, ::1`);
        }
        for (const d of res.alreadyManaged) {
          console.log(`• Already managed: ${d}`);
        }
        for (const c of res.conflicts) {
          const details = c.entries.map((e) => `line ${e.lineNumber}: ${e.ip}`).join(', ');
          console.error(`✗ Conflict: "${c.domain}" already has an unmanaged entry in ${res.hostsPath} (${details}).`);
        }
        if (res.conflicts.length > 0) {
          process.exitCode = 1;
        }
        return;
      }

      if (action === 'remove' || action === 'rm' || action === 'clean') {
        let domains = explicitDomains.map((d) => validateDomain(d));
        if (!flags.all && domains.length === 0) {
          const loaded = await loadProjectConfig({
            cwd: flags.cwd || process.cwd(),
            configPath: flags.config || undefined
          });
          if (loaded) {
            const routes = normalizeRoutes(loaded.config, {
              projectRoot: loaded.projectRoot,
              configPath: loaded.configPath
            });
            domains = routes.filter((r) => r.hosts || isCustomDomain(r.domain)).map((r) => r.domain);
          }
        }

        if (!flags.all && domains.length === 0) {
          throw new UnitupError(
            'Specify domains to remove (e.g. unitup gateway hosts remove otelia.test) or pass --all.',
            'ERR_MISSING_DOMAINS'
          );
        }

        const res = removeManagedHosts({
          domains,
          all: flags.all,
          hostsPath,
          dryRun: flags.dryRun
        });

        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }

        for (const d of res.removed) {
          console.log(`${flags.dryRun ? '[dry-run] Would remove' : '✓ Removed'}: ${d}`);
        }
        for (const d of res.notManaged) {
          console.log(`• Not managed by unitup (left untouched): ${d}`);
        }
        if (res.removed.length === 0 && res.notManaged.length === 0) {
          console.log('No Unitup-managed host entries to remove.');
        }
        return;
      }

      throw new UnitupError(`Unknown hosts action "${action}". Expected: list, add, remove.`, 'ERR_UNKNOWN_ACTION');
    }

    default:
      throw new UnitupError(
        `Unknown gateway subcommand: "${subcommand}". Run "unitup gateway --help" for usage.`,
        'ERR_UNKNOWN_ACTION'
      );
  }
}
