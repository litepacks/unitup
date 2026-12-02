import type { AddressInfo } from 'node:net';
import type { GatewayRouteConfig, UnitupProjectConfig } from './index.d.ts';

export interface NormalizedGatewayRoute {
  name: string;
  domain: string;
  target: string | null;
  type: 'static' | 'dynamic';
  lan: boolean;
  lanInterface: string | null;
  scope: 'local' | 'lan';
  domainKind: 'localhost' | 'local' | 'custom';
  hosts: boolean;
  projectRoot: string;
  configPath: string | null;
}

export interface RegisteredGatewayRoute {
  domain: string;
  routeName: string;
  target: string;
  type: 'static' | 'dynamic';
  scope: 'local' | 'lan';
  lanInterface: string | null;
  projectRoot: string;
  configPath: string | null;
  pid: number | null;
  instanceId: string | null;
  registeredAt: string;
  lastSeenAt: number;
  status: string;
  url?: string;
}

export interface GatewayStatus {
  running: boolean;
  pid: number | null;
  port: number;
  startedAt: string | null;
  uptimeMs: number;
  controlPath: string;
  listeners: {
    ipv4: string | null;
    ipv6: string | null;
    lan: string | null;
  };
  lan: {
    enabled: boolean;
    host: string | null;
    port: number | null;
    interface: string | null;
    error: string | null;
    mdnsActive: boolean;
    mdnsDomains: string[];
    mdnsError: string | null;
  };
  routes: {
    total: number;
    static: number;
    dynamic: number;
    lan: number;
  };
  protocolVersion: number;
}

export interface GatewayServerOptions {
  gatewayDir?: string;
  port?: number;
  enableIpv6?: boolean;
  lanEnabled?: boolean;
  lanHost?: string | null;
  lanInterface?: string | null;
  lanAutoStart?: boolean;
  enableMdns?: boolean;
  leaseTtlMs?: number;
  sweepIntervalMs?: number;
  isProcessAlive?: (pid: number) => boolean;
  now?: () => number;
  mdnsFactory?: (opts: { address: string; interfaceName: string | null }) => unknown;
  controlPath?: string;
  token?: string;
  onStopRequested?: () => void;
}

export interface GatewayDoctorReport {
  healthy: boolean;
  gateway: {
    running: boolean;
    pid: number | null;
    port: number;
    listeners: GatewayStatus['listeners'];
    lan: GatewayStatus['lan'];
    portCheck: { available: boolean; bound?: boolean; code?: string; error?: string };
  };
  project: {
    found: boolean;
    configPath: string | null;
    projectRoot: string | null;
    error: string | null;
    configuredRoutes: number;
  };
  routes: Array<{
    domain: string;
    routeName: string;
    url: string;
    scope: 'local' | 'lan';
    type: string;
    projectRoot: string | null;
    resolution: { ok: boolean; kind: string; addresses: string[]; detail: string; suggestion?: string };
    routeMatch: { ok: boolean; status: string; detail: string; suggestion?: string };
    upstream: {
      ok: boolean | null;
      status: string;
      target: string | null;
      host?: string;
      port?: number;
      code?: string;
      detail: string;
      suggestion?: string;
    };
  }>;
}

export const CONFIG_FILENAMES: string[];
export const DEFAULT_GATEWAY_PORT: number;
export const FALLBACK_GATEWAY_PORT: number;
export const HOSTS_BLOCK_START: string;
export const HOSTS_BLOCK_END: string;

export function defineConfig<T extends UnitupProjectConfig>(config: T): T;
export function findGatewayProjectConfig(startDir?: string): string | null;
export function loadProjectConfig(options?: {
  cwd?: string;
  configPath?: string;
  allowRootCodeConfig?: boolean;
}): Promise<{ configPath: string; projectRoot: string; config: UnitupProjectConfig } | null>;
export function normalizeRoutes(
  config: UnitupProjectConfig | { routes?: Record<string, GatewayRouteConfig> },
  meta?: { projectRoot?: string; configPath?: string | null }
): NormalizedGatewayRoute[];
export function selectDynamicRoute(routes: NormalizedGatewayRoute[], requestedRoute?: string): NormalizedGatewayRoute;
export function validateDomain(rawDomain: string, routeName?: string): string;
export function validateTargetUrl(rawTarget: string, routeName?: string): string;
export function readGatewayConfig(gatewayDir?: string): {
  port?: number;
  lanInterface?: string;
  lanHost?: string;
  lanEnabled?: boolean;
};
export function saveGatewayConfig(
  partial: { port?: number; lanInterface?: string; lanHost?: string; lanEnabled?: boolean },
  gatewayDir?: string
): Record<string, unknown>;
export function getConfiguredGatewayPort(gatewayDir?: string): number;

export function getGatewayDir(overrideDir?: string): string;
export function getGatewayConfigPath(overrideDir?: string): string;
export function getGatewayStatePath(overrideDir?: string): string;
export function getGatewayLogPath(overrideDir?: string): string;
export function getGatewayControlPath(overrideDir?: string): string;
export function normalizeHostname(raw: string): string;
export function formatGatewayUrl(domain: string, port?: number, protocol?: string): string;
export function isLocalhostDomain(domain: string): boolean;
export function isMdnsLocalDomain(domain: string): boolean;
export function isCustomDomain(domain: string): boolean;
export function classifyDomain(domain: string): 'localhost' | 'local' | 'custom';
export function addressToLocalTargetUrl(address: AddressInfo | string | null, protocol?: string): string;

export function getDefaultHostsPath(platform?: string): string;
export function parseHostsContent(content?: string): Record<string, unknown>;
export function renderHostsContent(parsed: Record<string, unknown>, nextManagedDomains: string[]): string;
export function planAddHosts(content: string, domains: string[]): Record<string, unknown>;
export function planRemoveHosts(
  content: string,
  options?: { domains?: string[]; all?: boolean }
): Record<string, unknown>;
export function readHostsFile(hostsPath?: string): {
  hostsPath: string;
  content: string;
  parsed: Record<string, unknown>;
};
export function addManagedHosts(
  domains: string[],
  options?: { hostsPath?: string; dryRun?: boolean }
): Record<string, unknown>;
export function removeManagedHosts(options?: {
  domains?: string[];
  all?: boolean;
  hostsPath?: string;
  dryRun?: boolean;
}): Record<string, unknown>;

export function readGatewayState(gatewayDir?: string): Record<string, unknown> | null;
export function defaultIsProcessAlive(pid: number): boolean;

export class RouteRegistry {
  constructor(options?: {
    leaseTtlMs?: number;
    isProcessAlive?: (pid: number) => boolean;
    now?: () => number;
  });
  registerDynamic(entry: Record<string, unknown>): Record<string, unknown>;
  unregisterDynamic(params: { domain: string; instanceId: string }): Record<string, unknown>;
  heartbeat(params: { instanceId: string; domains?: string[] }): {
    ok: boolean;
    refreshed: string[];
    missing: string[];
  };
  applyStatic(payload: {
    projectRoot: string;
    configPath?: string | null;
    routes: Array<Record<string, unknown>>;
  }): Record<string, unknown>;
  matchHost(hostHeader: string, opts?: { listenerScope?: 'local' | 'lan' }): RegisteredGatewayRoute | null;
  listRoutes(): RegisteredGatewayRoute[];
  pruneStaleLeases(): RegisteredGatewayRoute[];
  getMdnsDomains(): string[];
}

export class GatewayControlServer {
  constructor(options: {
    gatewayDir?: string;
    controlPath?: string;
    token?: string;
    handler: (msg: Record<string, unknown>) => Promise<unknown> | unknown;
  });
  start(): Promise<{ controlPath: string; token: string }>;
  close(): Promise<void>;
}

export class GatewayControlClient {
  constructor(options?: { gatewayDir?: string; controlPath?: string; token?: string });
  request(action: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  ping(timeoutMs?: number): Promise<GatewayStatus | null>;
}

export class GatewayServer {
  readonly port: number | null;
  readonly running: boolean;
  readonly registry: RouteRegistry;
  constructor(options?: GatewayServerOptions);
  start(): Promise<GatewayStatus>;
  getStatus(): GatewayStatus;
  close(): Promise<void>;
}

export function formatGatewayPortError(err: NodeJS.ErrnoException, port: number): Error;
export function getGatewayStatus(options?: { gatewayDir?: string; timeoutMs?: number }): Promise<GatewayStatus>;
export function startGatewayDaemon(options?: {
  gatewayDir?: string;
  port?: number;
  lan?: boolean;
  lanInterface?: string;
  lanHost?: string;
  enableMdns?: boolean;
  startupTimeoutMs?: number;
}): Promise<GatewayStatus & { alreadyRunning: boolean }>;
export function stopGatewayDaemon(options?: {
  gatewayDir?: string;
  timeoutMs?: number;
}): Promise<{ stopped: boolean; alreadyStopped?: boolean; pid?: number | null }>;

export function applyProjectRoutes(options?: {
  cwd?: string;
  configPath?: string;
  gatewayDir?: string;
  client?: GatewayControlClient;
  loaded?: { configPath: string; projectRoot: string; config: UnitupProjectConfig };
}): Promise<Record<string, unknown>>;

export function probeUpstreamTarget(
  targetUrl: string,
  timeoutMs?: number
): Promise<{ reachable: boolean; host: string; port: number; code?: string; error?: string }>;
export function probePortBindable(port: number): Promise<{ available: boolean; code?: string; error?: string }>;
export function runGatewayDoctor(options?: {
  cwd?: string;
  configPath?: string;
  gatewayDir?: string;
  hostsPath?: string;
}): Promise<GatewayDoctorReport>;
export function formatGatewayDoctorReport(report: GatewayDoctorReport): string;
