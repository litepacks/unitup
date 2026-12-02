export { applyProjectRoutes } from './apply.js';
export {
  defineConfig,
  findGatewayProjectConfig,
  getConfiguredGatewayPort,
  loadProjectConfig,
  normalizeRoutes,
  readGatewayConfig,
  saveGatewayConfig,
  selectDynamicRoute,
  validateDomain,
  validateTargetUrl
} from './config.js';
export {
  CONFIG_FILENAMES,
  DEFAULT_GATEWAY_PORT,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_SWEEP_INTERVAL_MS,
  FALLBACK_GATEWAY_PORT,
  GATEWAY_PROTOCOL_VERSION,
  addressToLocalTargetUrl,
  classifyDomain,
  formatGatewayUrl,
  getGatewayConfigPath,
  getGatewayControlPath,
  getGatewayDir,
  getGatewayLogPath,
  getGatewayStatePath,
  isCustomDomain,
  isLocalhostDomain,
  isMdnsLocalDomain,
  normalizeHostname
} from './constants.js';
export { GatewayControlClient, GatewayControlServer, readGatewayState } from './control.js';
export {
  formatGatewayDoctorReport,
  probePortBindable,
  probeUpstreamTarget,
  runGatewayDoctor
} from './doctor.js';
export {
  HOSTS_BLOCK_END,
  HOSTS_BLOCK_START,
  addManagedHosts,
  getDefaultHostsPath,
  inspectHostEntry,
  parseHostsContent,
  planAddHosts,
  planRemoveHosts,
  readHostsFile,
  removeManagedHosts,
  renderHostsContent
} from './hosts.js';
export { RouteRegistry, defaultIsProcessAlive } from './registry.js';
export {
  GatewayServer,
  formatGatewayPortError,
  getGatewayStatus,
  startGatewayDaemon,
  stopGatewayDaemon
} from './server.js';
