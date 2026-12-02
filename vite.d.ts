export interface UnitupViteLogger {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface UnitupVitePluginOptions {
  /**
   * Explicit dynamic route key from unitup.config.* when multiple dynamic routes exist.
   */
  route?: string;

  /**
   * Explicit path to unitup.config.ts / .js / .json (relative to Vite root or absolute).
   */
  config?: string;

  /**
   * Optional override for the gateway runtime/state directory.
   */
  gatewayDir?: string;

  /**
   * Also reconcile static routes from the same project config when connected.
   * @default true
   */
  applyStatic?: boolean;

  /**
   * Optional custom logger.
   */
  logger?: UnitupViteLogger;

  /**
   * Override dynamic route lease heartbeat interval in milliseconds.
   */
  heartbeatIntervalMs?: number;

  /**
   * Override initial reconnect backoff delay in milliseconds.
   */
  backoffInitialMs?: number;

  /**
   * Override maximum reconnect backoff delay in milliseconds.
   */
  backoffMaxMs?: number;
}

export interface UnitupVitePlugin {
  name: string;
  apply: 'serve';
  config(
    userConfig: { root?: string; server?: { allowedHosts?: true | string[]; hmr?: unknown; [key: string]: unknown } },
    env: { command: string; mode?: string }
  ): Promise<{ server: { allowedHosts: true | string[] } } | undefined>;
  configResolved(resolvedConfig: { command?: string; root?: string; [key: string]: unknown }): void;
  configureServer(server: {
    httpServer?: {
      listening?: boolean;
      address?: () => { address: string; family: string; port: number } | string | null;
      once: (event: string, listener: (...args: unknown[]) => void) => void;
    } | null;
    config?: {
      root?: string;
      server?: { https?: unknown; [key: string]: unknown };
      logger?: UnitupViteLogger;
    };
    printUrls?: () => void;
    close?: () => Promise<void>;
    restart?: (forceOptimize?: boolean) => Promise<void>;
    watcher?: {
      add: (paths: string | string[]) => void;
      on: (event: string, listener: (...args: unknown[]) => void) => void;
      off?: (event: string, listener: (...args: unknown[]) => void) => void;
    };
  }): void;
}

export function mergeAllowedHosts(existingAllowedHosts: true | string[] | undefined, domain: string): true | string[];
export function unitup(options?: UnitupVitePluginOptions): UnitupVitePlugin;
export default unitup;
