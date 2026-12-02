#!/usr/bin/env node
import fs from 'node:fs';
import { GatewayServer } from './server.js';

function parseDaemonArgs(argv) {
  const opts = {
    gatewayDir: undefined,
    port: undefined,
    lanEnabled: false,
    lanInterface: null,
    lanHost: null,
    enableMdns: true,
    errorFile: null
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--gateway-dir' && argv[i + 1]) {
      opts.gatewayDir = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === '--lan') {
      opts.lanEnabled = true;
    } else if (arg === '--lan-interface' && argv[i + 1]) {
      opts.lanInterface = argv[++i];
      opts.lanEnabled = true;
    } else if (arg === '--lan-host' && argv[i + 1]) {
      opts.lanHost = argv[++i];
      opts.lanEnabled = true;
    } else if (arg === '--no-mdns') {
      opts.enableMdns = false;
    } else if (arg === '--error-file' && argv[i + 1]) {
      opts.errorFile = argv[++i];
    }
  }

  return opts;
}

const opts = parseDaemonArgs(process.argv.slice(2));
const server = new GatewayServer({
  ...opts,
  onStopRequested: () => {
    process.exit(0);
  }
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await server.close();
  } finally {
    process.exit(0);
  }
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try {
  await server.start();
} catch (err) {
  const msg = `${err?.message || err}\n`;
  if (opts.errorFile) {
    try {
      fs.writeFileSync(opts.errorFile, msg, 'utf8');
    } catch {
      // ignore
    }
  }
  process.stderr.write(msg);
  process.exit(1);
}
