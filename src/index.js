import {
  DeploymentLock,
  DeploymentLockError,
  DrainManager,
  GenerationManager,
  IPCClient,
  IPCServer,
  PortMismatchError,
  ProcessManager,
  ProcessStartupError,
  ReadinessChecker,
  ReadinessTimeoutError,
  Router,
  Supervisor,
  findFreePort
} from './core/index.js';
import {
  DeploymentManager,
  DeploymentState,
  RollbackManager,
  defaultDeploymentManager,
  defaultRollbackManager
} from './deploy/index.js';
import { getDoctorInfo, runDoctor } from './doctor.js';
import {
  ExecutableNotFoundError,
  InvalidServiceConfigError,
  PermissionRequiredError,
  ServiceAlreadyExistsError,
  ServiceNotFoundError,
  ServiceStartError,
  ServiceStopError,
  UnitupError,
  UnsupportedPlatformError
} from './errors.js';
import { readServiceLogs, truncateServiceLogs } from './logs.js';
import {
  LinuxAdapter,
  MacOSAdapter,
  ServiceAdapter,
  WindowsAdapter,
  getAdapter,
  getPlatformCapabilities
} from './platform/index.js';
import { WindowsServiceHost } from './platform/windows-host.js';
import { detectRuntime, resolveRuntimeConfig } from './runtimes/index.js';
import {
  createSchedule,
  disableSchedule,
  enableSchedule,
  getScheduleStatus,
  listSchedules,
  removeSchedule,
  runSchedule,
  validateCalendar
} from './schedule.js';
import { ServiceManager, defaultManager } from './service/manager.js';
import { normalizeServiceConfig, resolveExecutable } from './service/normalize.js';
import {
  addService,
  checkNodeDiagnostics,
  checkUserLinger,
  executeJournalctlMaintenance,
  findNodeExecutable,
  getAllServicesMemoryUsage,
  getServiceFailures,
  getServiceMemoryUsage,
  getServiceStatus,
  getServiceStatusRaw,
  getServicesByGroup,
  inspectService,
  isLinux,
  isSystemctlAvailable,
  isSystemdPID1,
  isUserSystemdAvailable,
  listServices,
  removeService,
  resetCommandRunner,
  restartService,
  runCommand,
  runJournalctlLogs,
  setCommandRunner,
  setServiceLimits,
  startService,
  stopService
} from './systemd.js';
import {
  generateScheduleServiceContent,
  generateTimerContent,
  getTimerPath,
  getUnitDir,
  getUnitPath,
  getUserUnitDir,
  parseUnitContent,
  timerFileExists,
  unitFileExists
} from './unit.js';
import {
  findProjectConfig,
  formatDuration,
  formatMemoryBytes,
  getAppMetadataPath,
  getAppsDir,
  getConfigFilepath,
  getScheduleMetadataPath,
  getSchedulesDir,
  getServiceNameFromUnit,
  getTimerFilename,
  getUnitFilename,
  getUnitupDir,
  readAppMetadata,
  readGlobalConfig,
  readProjectConfig,
  readScheduleMetadata,
  resolveEffectiveMemoryLimits,
  sanitizeServiceName,
  saveGlobalConfig,
  saveProjectConfig,
  validateDuration,
  validateMemorySize
} from './utils.js';

// Aliases for unified cross-platform API
const install = (opts) => defaultManager.install(opts);
const uninstall = (name, opts) => defaultManager.uninstall(name, opts);
const start = (name, opts) => defaultManager.start(name, opts);
const stop = (name, opts) => defaultManager.stop(name, opts);
const restart = (name, opts) => defaultManager.restart(name, opts);
const deploy = (name, opts) => defaultDeploymentManager.deploy(name, {}, opts);
const promote = (name, opts) => defaultDeploymentManager.promote(name, {}, opts);
const rollback = (name, opts) => defaultRollbackManager.rollback(name, {}, opts);
const generations = (name, opts) => new GenerationManager(opts).listGenerations(name);
const status = (name, opts) => defaultManager.status(name, opts);
const list = (opts) => defaultManager.list(opts);
const inspect = (name, opts) => defaultManager.inspect(name, opts);
const logs = (name, opts) => defaultManager.logs(name, opts);
const enable = (name, opts) => defaultManager.enable(name, opts);
const disable = (name, opts) => defaultManager.disable(name, opts);
const platform = (targetPlatform) => getPlatformCapabilities(targetPlatform);

/**
 * Type-safe identity helper for unitup.config.ts / unitup.config.js files.
 * Kept self-contained here so importing `unitup` never loads gateway, Vite, or mDNS modules.
 *
 * @template T
 * @param {T} config
 * @returns {T}
 */
function defineConfig(config) {
  return config;
}

export {
  defineConfig,
  // Unified cross-platform API
  install,
  uninstall,
  start,
  stop,
  restart,
  deploy,
  promote,
  rollback,
  generations,
  status,
  list,
  inspect,
  logs,
  enable,
  disable,
  platform,
  ServiceManager,
  defaultManager,
  // Zero-Downtime Deployment & Orchestration
  DeploymentManager,
  DeploymentState,
  defaultDeploymentManager,
  RollbackManager,
  defaultRollbackManager,
  // Core Runtime Primitives
  ProcessManager,
  GenerationManager,
  Router,
  ReadinessChecker,
  ReadinessTimeoutError,
  ProcessStartupError,
  PortMismatchError,
  DrainManager,
  DeploymentLock,
  DeploymentLockError,
  Supervisor,
  IPCServer,
  IPCClient,
  findFreePort,
  // Platform Adapters & Factory
  ServiceAdapter,
  LinuxAdapter,
  MacOSAdapter,
  WindowsAdapter,
  WindowsServiceHost,
  getAdapter,
  getPlatformCapabilities,
  // Normalization & Resolution
  normalizeServiceConfig,
  resolveExecutable,
  readServiceLogs,
  truncateServiceLogs,
  // Error hierarchy
  UnitupError,
  UnsupportedPlatformError,
  ServiceNotFoundError,
  ServiceAlreadyExistsError,
  PermissionRequiredError,
  ServiceStartError,
  ServiceStopError,
  InvalidServiceConfigError,
  ExecutableNotFoundError,
  // Main programmatic service management API (backward compatible)
  addService as createService,
  addService,
  startService,
  stopService,
  restartService,
  removeService,
  getServiceStatus,
  getServiceStatusRaw,
  listServices,
  inspectService,
  getServiceFailures,
  getServicesByGroup,
  setServiceLimits,
  getServiceMemoryUsage,
  getAllServicesMemoryUsage,
  executeJournalctlMaintenance,
  runJournalctlLogs as getServiceLogs,
  runJournalctlLogs,
  // Programmatic schedule management API
  createSchedule,
  listSchedules,
  getScheduleStatus,
  runSchedule,
  enableSchedule,
  disableSchedule,
  removeSchedule,
  validateCalendar,
  // Duration & Validation helpers
  validateMemorySize,
  validateDuration,
  formatMemoryBytes,
  formatDuration,
  // Runtime detection & resolution
  detectRuntime,
  resolveRuntimeConfig,
  // Metadata & Config helpers
  readAppMetadata,
  getAppMetadataPath,
  readScheduleMetadata,
  getScheduleMetadataPath,
  readGlobalConfig,
  saveGlobalConfig,
  getConfigFilepath,
  findProjectConfig,
  readProjectConfig,
  saveProjectConfig,
  resolveEffectiveMemoryLimits,
  getSchedulesDir,
  getAppsDir,
  getUnitupDir,
  // System & Doctor checks
  isSystemctlAvailable as isSystemdAvailable,
  isSystemctlAvailable,
  isLinux,
  isSystemdPID1,
  isUserSystemdAvailable,
  checkUserLinger,
  checkNodeDiagnostics,
  findNodeExecutable,
  getDoctorInfo,
  runDoctor,
  // Unit file & path helpers
  getUserUnitDir,
  getUnitDir,
  getUnitPath,
  getTimerPath,
  unitFileExists,
  timerFileExists,
  parseUnitContent,
  generateTimerContent,
  generateScheduleServiceContent,
  sanitizeServiceName,
  getUnitFilename,
  getTimerFilename,
  getServiceNameFromUnit,
  // Runner override for testing
  setCommandRunner,
  resetCommandRunner,
  runCommand
};

export default defaultManager;
