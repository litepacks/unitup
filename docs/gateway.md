# Local Domain Gateway & Vite Plugin (`unitup/gateway` & `unitup/vite`)

`unitup` includes an optional, zero-dependency **local domain reverse-proxy gateway** and a thin **Vite plugin (`unitup/vite`)** so every project on your machine keeps a stable, memorable local URL even when dev-server ports shift.

---

## Table of Contents

- [Key Guarantees](#key-guarantees)
- [Architecture & Runtime Layout](#architecture--runtime-layout)
- [Domain Modes](#domain-modes)
- [Project Configuration (`unitup.config.*`)](#project-configuration-unitupconfig)
- [Gateway CLI Reference](#gateway-cli-reference)
- [Vite Plugin (`unitup/vite`)](#vite-plugin-unitupvite)
- [End-to-End Examples](#end-to-end-examples)
- [Programmatic API (`unitup/gateway`)](#programmatic-api-unitupgateway)
- [Security & Ownership Model](#security--ownership-model)
- [Diagnostics & Troubleshooting](#diagnostics--troubleshooting)

---

## Key Guarantees

1. **Completely isolated from OS services**: The gateway manages its own route registry, local control IPC, and daemon lifecycle under `~/.config/unitup/gateway/`. It is never registered in Unitup's OS service manager (`unitup ls`) and never starts, restarts, or stops your application processes.
2. **Zero external runtime dependencies**: Built exclusively with Node.js built-ins (`node:http`, `node:https`, `node:net`, `node:dgram`, `node:crypto`, etc.).
3. **Optional Vite peer dependency**: Importing `unitup` never loads Vite, gateway, or mDNS code. Projects without Vite can use fixed-target gateway routes (`unitup gateway apply`) and all standard `unitup` service commands.
4. **Full streaming & WebSocket support**: Proxies HTTP responses, Server-Sent Events (SSE), WebSocket upgrades, and Vite HMR seamlessly across mismatched gateway and upstream ports.
5. **Cross-platform**: Works on Linux, macOS, and Windows with user-scoped control IPC (Unix domain socket `0600` on POSIX, Named Pipe + per-instance auth token on Windows).

---

## Architecture & Runtime Layout

```mermaid
flowchart LR
    Browser["Browser / Phone<br/>(HTTP, SSE, WS / HMR)"]
    LocalListener["Local Listener<br/>127.0.0.1 & ::1"]
    LanListener["Isolated LAN Listener<br/>(opt-in lan: true only)"]
    MDNS["Built-in mDNS Responder<br/>224.0.0.251:5353 (.local)"]
    Registry["RouteRegistry<br/>(static + leased dynamic routes)"]
    IPC["Control IPC<br/>control.sock (0600) / Named Pipe + token"]
    Vite["unitup/vite Plugin<br/>(registerDynamic + heartbeat)"]
    CLI["unitup gateway apply<br/>(applyStatic)"]
    App1["Vite Dev Server<br/>127.0.0.1:5173"]
    App2["Fixed API / Docker<br/>127.0.0.1:3030"]

    Browser --> LocalListener
    Browser --> LanListener
    MDNS -. announces .local .-> Browser
    LocalListener --> Registry
    LanListener --> Registry
    Registry --> App1
    Registry --> App2
    Vite --> IPC
    CLI --> IPC
    IPC --> Registry
```

### Runtime Directory (`~/.config/unitup/gateway/`)

Override the runtime directory at any time with `--gateway-dir <dir>` or the `UNITUP_GATEWAY_DIR` environment variable.

| File | Purpose |
| :--- | :--- |
| `config.json` | Machine-level gateway defaults (`port`, `lanEnabled`, `lanInterface`, `lanHost`) saved by `unitup gateway setup`. |
| `state.json` | Live running gateway state (`pid`, `port`, `controlPath`, per-instance auth `token`, listeners). |
| `control.sock` | User-scoped Unix domain socket (`0600`, POSIX) for control IPC. On Windows, uses `\\.\pipe\unitup-gw-<user>-<hash>`. Falls back to `os.tmpdir()` on POSIX if the socket path exceeds Unix `sun_path` limits. |
| `gateway.log` | Background gateway process stdout/stderr log file. |

---

## Domain Modes

The gateway classifies each route's `domain` into one of three modes:

| Mode | Example | DNS Resolution | Hosts File Needed? | LAN Accessible? |
| :--- | :--- | :--- | :--- | :--- |
| **`*.localhost`** (default) | `studio.webspresso.localhost` | Built-in OS/RFC 6761 loopback (`127.0.0.1` + `::1`) | No | No (machine-local only) |
| **Custom domain** | `otelia.test`, `api.myapp.localdev` | Managed OS hosts file block (`unitup gateway hosts`) | Yes (explicit CLI) | Only if `lan: true` |
| **`*.local` (mDNS)** | `studio.local` | Built-in mDNS responder (`224.0.0.251:5353`) on selected LAN interface | No | Yes, when `lan: true` |

### 1. `*.localhost` (Recommended Default)
- Works out of the box on modern browsers and OS resolvers with zero `/etc/hosts` edits and zero elevated privileges.
- Bound to both IPv4 (`127.0.0.1`) and IPv6 (`::1`).

### 2. Custom Domains (e.g. `otelia.test`)
- Managed explicitly through `unitup gateway hosts add|list|remove` (never silently modified by Vite).
- Unitup writes entries strictly inside a fenced block (`# >>> unitup gateway managed hosts ... >>>` / `# <<< unitup gateway managed hosts <<<`), preserving all unmanaged lines, comments, and original line endings (`\r\n` or `\n`).
- If a domain already exists outside Unitup's managed block, Unitup reports a conflict and refuses to overwrite your manual entry.
- Default OS hosts file paths:
  - Linux / macOS: `/etc/hosts`
  - Windows: `%SystemRoot%\System32\drivers\etc\hosts`

### 3. `*.local` LAN Sharing (mDNS)
- Opt-in per route via `lan: true` (or `lan: { enabled: true, interface: 'en0' }`).
- Announces `.local` hostnames via a built-in zero-dependency mDNS responder (`224.0.0.251:5353`) for the selected non-internal IPv4 LAN interface.
- Binds a separate **isolated LAN listener** that **only** matches routes with `scope: 'lan'`. Machine-private routes (`lan: false`, the default) cannot be reached through the LAN listener even with a forged `Host` header.

---

## Project Configuration (`unitup.config.*`)

`unitup` discovers project configs by walking upward from the current directory (monorepo-friendly) in the following priority order:

1. `unitup.config.ts`
2. `unitup.config.mts`
3. `unitup.config.js`
4. `unitup.config.mjs`
5. `unitup.config.cjs`
6. `unitup.config.json`
7. `.unitup.json`

TypeScript config files work across Node 20+ without external dependencies (using native TS import on Node 22.18+/23+, `module.stripTypeScriptTypes` on Node 22.6+, project-local `typescript` if installed, or a built-in zero-dependency stripper).

Use `defineConfig` from `unitup` (or `unitup/gateway`) for full TypeScript autocomplete:

```ts
import { defineConfig } from 'unitup';

export default defineConfig({
  routes: {
    // Dynamic route (no `target`): bound automatically by `unitup/vite`
    studio: {
      domain: 'studio.webspresso.localhost',
    },

    // Static route (fixed `target`): reconciled via `unitup gateway apply` or `unitup/vite`
    api: {
      domain: 'api.webspresso.localhost',
      target: 'http://127.0.0.1:3030',
    },

    // LAN-shared `.local` route (phone / tablet testing on same Wi-Fi)
    preview: {
      domain: 'preview.local',
      lan: true, // or { enabled: true, interface: 'en0' }
    },

    // Custom domain (requires one-time `unitup gateway hosts add otelia.test`)
    custom: {
      domain: 'otelia.test',
      target: 'http://127.0.0.1:4000',
      hosts: true,
    },
  },
});
```

> `routes` coexists cleanly with standard service configuration (`name`, `script`, `services`, `env`, `resources`, etc.) in the same `unitup.config.*` file.

### Route Schema (`GatewayRouteConfig`)

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `domain` | `string` | Yes | Bare hostname without scheme, port, or path (e.g. `studio.webspresso.localhost`). IP literals are rejected. Duplicate domains within a config are rejected. |
| `target` | `string` | No | Fixed upstream HTTP(S) origin URL (e.g. `http://127.0.0.1:3030`). Embedded credentials (`user:pass@`) are rejected. Omit `target` to define a **dynamic** route managed by a dev server such as `unitup/vite`. |
| `lan` | `boolean \| { enabled?: boolean; interface?: string }` | No | Default `false`. Set to `true` (or `{ enabled: true, interface: 'en0' }`) to expose this route on the isolated LAN listener and announce `.local` domains over mDNS. |
| `hosts` | `boolean` | No | Defaults to `true` for custom domains (non-`.localhost` / non-`.local`), `false` otherwise. Controls whether `unitup gateway setup` / `hosts add` includes this domain when reading from project config. |

---

## Gateway CLI Reference

All gateway commands live under `unitup gateway <subcommand>` and are lazy-loaded so regular `unitup` CLI commands never load gateway, mDNS, or Vite modules.

### Commands

| Command | Aliases | Description |
| :--- | :--- | :--- |
| `unitup gateway setup` | `init` | One-time machine setup. Probes port availability (default `80`, auto-falls back to `8080` if `80` is busy or privileged when `--port` is omitted), saves `~/.config/unitup/gateway/config.json`, optionally saves LAN interface defaults, and optionally syncs custom hosts. |
| `unitup gateway start` | — | Starts the local gateway daemon in the background (or foreground with `--foreground`). Idempotent if already running. |
| `unitup gateway stop` | — | Stops the gateway daemon cleanly. Never touches your app processes. |
| `unitup gateway restart` | — | Stops and restarts the gateway daemon (useful when switching ports or LAN flags). |
| `unitup gateway status` | — | Prints gateway status, PID, port, uptime, IPv4/IPv6/LAN listeners, mDNS status, route counts, and control IPC path. |
| `unitup gateway apply` | — | Reconciles static routes from the current project's `unitup.config.*` with the running gateway. Idempotent; prunes static routes removed from this project without affecting other projects. |
| `unitup gateway routes` | `ls`, `list` | Displays all active routes in a table (`URL`, `UPSTREAM`, `PROJECT`, `SCOPE`, `STATUS`). |
| `unitup gateway doctor` | — | Diagnoses gateway listener health, port bindability, DNS/hosts resolution, active route matches, and upstream TCP reachability. Exits with code `1` if unhealthy. |
| `unitup gateway hosts list` | `ls` | Lists all Unitup-managed entries in the system hosts file. |
| `unitup gateway hosts add [domains...]` | `sync` | Adds explicit domains (or custom domains from the current project config) into the Unitup-managed block of the OS hosts file. |
| `unitup gateway hosts remove [domains...]` | `rm`, `clean` | Removes specified domains (or all Unitup-managed domains with `--all`) from the OS hosts file without touching unmanaged entries. |

### Options & Flags

| Flag | Description |
| :--- | :--- |
| `--port <port>`, `-p <port>` | HTTP port for the gateway (default: configured port from `config.json`, or `80`). |
| `--lan` | Enable the isolated LAN listener for routes with `lan: true`. |
| `--lan-interface <name>`, `--interface <name>` | Select a specific IPv4 network interface (e.g. `en0`, `eth0`, `wlan0`) for the LAN listener and mDNS. Implies `--lan`. |
| `--lan-host <ip>` | Explicit IPv4 bind address for the LAN listener. Implies `--lan`. |
| `--no-mdns` | Disable built-in mDNS announcements for `.local` routes. |
| `--foreground` | Run the gateway in the foreground instead of detaching (handles `SIGINT`/`SIGTERM`). |
| `--config <path>` | Explicit path to `unitup.config.*` (or directory containing one). |
| `--cwd <dir>` | Working directory used for project config discovery. |
| `--gateway-dir <dir>` | Override the gateway runtime/state directory (defaults to `UNITUP_GATEWAY_DIR` or `~/.config/unitup/gateway`). |
| `--host <domain>` | Explicit domain for `setup` or `hosts add/remove` (repeatable). Useful with `sudo` to avoid executing JS/TS project configs as root. |
| `--hosts-file <path>` | Override the OS hosts file path (useful for inspection or testing). |
| `--all` | With `hosts remove`, removes all Unitup-managed host entries. |
| `--dry-run` | Preview `setup` or `hosts` changes without writing to disk. |
| `--json` | Emit structured JSON output for scripting and automation. |

---

## Vite Plugin (`unitup/vite`)

Import the plugin from `unitup/vite` (named export `unitup` or default export):

```ts
import { defineConfig } from 'vite';
import { unitup } from 'unitup/vite';

export default defineConfig({
  plugins: [unitup()],
});
```

### Plugin Options (`UnitupVitePluginOptions`)

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `route` | `string` | auto | Dynamic route key in `unitup.config.*`. Optional when there is exactly one dynamic route; required when multiple dynamic routes exist (e.g. monorepo). |
| `config` | `string` | auto | Explicit path to `unitup.config.*` (relative to Vite root or absolute). |
| `applyStatic` | `boolean` | `true` | Automatically reconciles static routes from the same `unitup.config.*` whenever the dev server connects to the gateway. |
| `gatewayDir` | `string` | default | Override the gateway runtime/state directory. |
| `heartbeatIntervalMs` | `number` | `5000` | Dynamic route lease heartbeat interval in milliseconds. |
| `backoffInitialMs` | `number` | `500` | Initial reconnect backoff delay (ms) if the gateway is offline or restarts. |
| `backoffMaxMs` | `number` | `10000` | Maximum reconnect backoff delay (ms). |
| `logger` | `{ info?, warn?, error? }` | Vite logger | Custom logger overriding Vite's server logger. |

### How `unitup/vite` Behaves

- **Serve-only (`apply: 'serve'`)**: Strictly a no-op during `vite build` and `vite preview`.
- **Automatic `server.allowedHosts` merging**: Merges the selected route's domain into Vite's `server.allowedHosts` while preserving any user-configured `allowedHosts` (`true` or string array) and leaving `server.hmr` completely untouched.
- **Port-shift resilient**: Registers the actual bound TCP address after Vite's HTTP server starts listening. If port `5173` is busy and Vite shifts to `5174`, the gateway URL stays unchanged and HMR continues working.
- **Self-healing connection**: If the gateway is not running yet when Vite starts, Vite continues running normally, prints a hint (`unitup gateway start`), and automatically registers with exponential backoff as soon as the gateway comes online.
- **Lease heartbeats & clean unregister**: Sends periodic heartbeats so crashed dev servers are automatically evicted, and unregisters cleanly when Vite closes.
- **Config watching**: Watches `unitup.config.*` and reconciles route changes automatically.
- **URL banner integration**: Appends `➜ Unitup: http://<domain> (<route>)` to Vite's startup URL banner once connected.

---

## End-to-End Examples

### Example 1: Single-Route Vite Project

```bash
# One-time machine setup
unitup gateway setup
unitup gateway start
```

`unitup.config.ts`:
```ts
import { defineConfig } from 'unitup';

export default defineConfig({
  routes: {
    studio: {
      domain: 'studio.webspresso.localhost',
    },
  },
});
```

`vite.config.ts`:
```ts
import { defineConfig } from 'vite';
import { unitup } from 'unitup/vite';

export default defineConfig({
  plugins: [unitup()],
});
```

```bash
npm run dev
# Open http://studio.webspresso.localhost (or :8080 if gateway runs on 8080)
```

---

### Example 2: Vite Frontend + Fixed API (Express / Hono / Docker)

`unitup.config.ts`:
```ts
import { defineConfig } from 'unitup';

export default defineConfig({
  routes: {
    studio: {
      domain: 'studio.webspresso.localhost',
    },
    api: {
      domain: 'api.webspresso.localhost',
      target: 'http://127.0.0.1:3030',
    },
  },
});
```

When you run `npm run dev`, `unitup/vite` automatically binds `studio` to Vite's live port **and** applies the static `api` route (`applyStatic: true`). For projects without Vite, run `unitup gateway apply` once after editing `unitup.config.*`.

---

### Example 3: Monorepo with Multiple Vite Dev Servers

When `unitup.config.ts` at the repository root defines more than one dynamic route, pass `{ route: '<name>' }` in each app's `vite.config.ts`:

Root `unitup.config.ts`:
```ts
import { defineConfig } from 'unitup';

export default defineConfig({
  routes: {
    web: { domain: 'web.myapp.localhost' },
    admin: { domain: 'admin.myapp.localhost' },
    api: { domain: 'api.myapp.localhost', target: 'http://127.0.0.1:4000' },
  },
});
```

`apps/web/vite.config.ts`:
```ts
import { defineConfig } from 'vite';
import { unitup } from 'unitup/vite';

export default defineConfig({
  plugins: [unitup({ route: 'web' })],
});
```

`apps/admin/vite.config.ts`:
```ts
import { defineConfig } from 'vite';
import { unitup } from 'unitup/vite';

export default defineConfig({
  plugins: [unitup({ route: 'admin' })],
});
```

Both Vite apps automatically walk upward to discover the root `unitup.config.ts`.

---

### Example 4: Custom Domain (`otelia.test`) via OS Hosts File

`unitup.config.ts`:
```ts
import { defineConfig } from 'unitup';

export default defineConfig({
  routes: {
    app: {
      domain: 'otelia.test',
      hosts: true,
    },
  },
});
```

Add the managed hosts entry explicitly (use `--host` when elevating with `sudo` so JS/TS config files are never executed as root):

```bash
# Preview hosts change without writing
unitup gateway hosts add --host otelia.test --dry-run

# Apply (Linux/macOS with sudo; Windows in an Administrator terminal)
sudo unitup gateway hosts add --host otelia.test

# Verify managed hosts
unitup gateway hosts list

# Clean up later
sudo unitup gateway hosts remove --host otelia.test
```

---

### Example 5: Phone / Tablet LAN Access via `.local` (mDNS)

```bash
# One-time setup selecting your Wi-Fi / LAN interface
unitup gateway setup --lan --lan-interface en0
unitup gateway start --lan --lan-interface en0
```

`unitup.config.ts`:
```ts
import { defineConfig } from 'unitup';

export default defineConfig({
  routes: {
    studio: {
      domain: 'studio.local',
      lan: true, // Announced via mDNS & served on the isolated LAN listener
    },
    admin: {
      // Remains machine-local only; unreachable from LAN clients
      domain: 'admin.webspresso.localhost',
      target: 'http://127.0.0.1:4000',
    },
  },
});
```

Start your dev server (`npm run dev`) and open `http://studio.local` (or `http://studio.local:8080`) on any device on the same Wi-Fi network. Vite remains safely bound to loopback while the gateway proxies LAN traffic exclusively for `lan: true` routes.

---

## Programmatic API (`unitup/gateway`)

All gateway primitives are exported from `unitup/gateway` with full TypeScript declarations in `gateway.d.ts`:

```ts
import {
  GatewayServer,
  startGatewayDaemon,
  stopGatewayDaemon,
  getGatewayStatus,
  applyProjectRoutes,
  runGatewayDoctor,
  addManagedHosts,
  removeManagedHosts,
  defineConfig,
} from 'unitup/gateway';

// Start the background gateway daemon (or embed GatewayServer in-process)
const status = await startGatewayDaemon({ port: 8080 });
console.log(`Gateway listening on port ${status.port} (PID ${status.pid})`);

// Reconcile static routes from the current project config
const applied = await applyProjectRoutes({ cwd: process.cwd() });
console.log(applied);

// Run full diagnostics
const report = await runGatewayDoctor({ cwd: process.cwd() });
console.log('Healthy:', report.healthy);

// Inspect live status or stop the daemon
const current = await getGatewayStatus();
console.log(`Active routes: ${current.routes.total}`);

await stopGatewayDaemon();
```

### In-Process Embedding (`GatewayServer`)

For tests or custom local dev tooling, you can embed `GatewayServer` directly without spawning a detached daemon:

```ts
import { GatewayServer } from 'unitup/gateway';

const server = new GatewayServer({
  port: 8080,
  gatewayDir: '/tmp/my-custom-gateway',
  lanEnabled: false,
});

const info = await server.start();
console.log('Listeners:', info.listeners);

// Register routes directly or via GatewayControlClient
server.registry.applyStatic({
  projectRoot: process.cwd(),
  routes: [
    {
      routeName: 'api',
      domain: 'api.demo.localhost',
      target: 'http://127.0.0.1:3030',
      scope: 'local',
    },
  ],
});

await server.close();
```

---

## Security & Ownership Model

- **User-scoped control IPC**: Control operations (`registerDynamic`, `unregisterDynamic`, `heartbeat`, `applyStatic`, `listRoutes`, `status`, `stop`) are strictly separated from browser HTTP traffic. They travel over a `0600` Unix socket (or Windows Named Pipe) authenticated with a per-instance 256-bit random token compared in constant time (`crypto.timingSafeEqual`).
- **Dynamic lease liveness**: Dynamic routes have a default TTL of `30s` (refreshed by `5s` heartbeats) and are swept every `5s` along with OS PID liveness checks (`process.kill(pid, 0)`). Crashed dev servers never leave permanently stuck domains.
- **Conflict preservation**: If two live projects claim the same domain, the gateway keeps the existing live owner intact and reports the exact conflict (`DOMAIN_CONFLICT` with owner project path, target, and PID) instead of silently hijacking the route.
- **No open-proxy abuse**: Incoming HTTP request URLs are normalized to origin-form paths before forwarding upstream.
- **Isolated LAN listener**: Local-only routes (`scope: 'local'`) are rejected on the LAN listener regardless of the incoming `Host` header.
- **Privilege boundary for JS/TS configs**: `loadProjectConfig()` refuses to execute arbitrary `.ts`/`.js` project config files when running as `root` (unless explicitly overridden). Pass `--host <domain>` when running `sudo unitup gateway hosts add/remove`.

---

## Diagnostics & Troubleshooting

### Run `unitup gateway doctor`

```bash
unitup gateway doctor
# Or machine-readable JSON:
unitup gateway doctor --json
```

`doctor` checks four independent layers:
1. **Gateway daemon & listener status** (running state, PID, port, IPv4/IPv6/LAN listeners, mDNS status)
2. **Project config discovery & validation** (`unitup.config.*` parsing and route normalization)
3. **Domain resolution** (`*.localhost` loopback, managed `/etc/hosts` entry for custom domains, mDNS/LAN readiness for `.local`)
4. **Route registration & upstream TCP reachability** (verifies the route is registered in the gateway and TCP-connects to the target host/port)

### Port 80 Requires Privileges or Is Busy

If port `80` returns `EACCES`/`EPERM` or `EADDRINUSE`:
- **Quickest option (all OSes)**: Use an unprivileged port such as `8080`:
  ```bash
  unitup gateway setup --port 8080
  unitup gateway start --port 8080
  ```
- **Linux (allow Node to bind port 80 without root)**:
  ```bash
  sudo setcap cap_net_bind_service=+ep "$(which node)"
  unitup gateway setup --port 80
  unitup gateway start
  ```
- **macOS**: Use an unprivileged port (`--port 8080`) or configure a local port 80 redirect (`pf`).
- **Windows**: Use `--port 8080`, or run with Administrator privileges if port 80 is free of conflicting HTTP.sys listeners.

### Custom Domain Shows Hosts Conflict

If `unitup gateway hosts add otelia.test` reports an unmanaged entry conflict, inspect your OS hosts file (`/etc/hosts` or `C:\Windows\System32\drivers\etc\hosts`) and remove or update the manual entry before re-running the command. Unitup never modifies lines outside its managed block.
