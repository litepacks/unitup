import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PermissionRequiredError } from '../errors.js';
import { normalizeHostname } from './constants.js';

export const HOSTS_BLOCK_START = '# >>> unitup gateway managed hosts (do not edit manually) >>>';
export const HOSTS_BLOCK_END = '# <<< unitup gateway managed hosts <<<';
const MANAGED_TAG = '# unitup-gateway';

/**
 * Returns the OS default system hosts file path.
 * @param {string} [platform=process.platform]
 * @returns {string}
 */
export function getDefaultHostsPath(platform = process.platform) {
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    return path.win32.join(systemRoot, 'System32', 'drivers', 'etc', 'hosts');
  }
  return '/etc/hosts';
}

/**
 * Detects the prevailing line ending (\r\n or \n) and trailing newline presence.
 * @param {string} content
 * @returns {{ eol: string, hasTrailingNewline: boolean }}
 */
export function detectLineEnding(content) {
  const hasCrlf = content.includes('\r\n');
  const hasLf = content.includes('\n');
  const eol = hasCrlf ? '\r\n' : hasLf ? '\n' : os.EOL;
  const hasTrailingNewline = content.length === 0 ? true : content.endsWith('\n');
  return { eol, hasTrailingNewline };
}

/**
 * Parses a hosts file into unmanaged lines, existing managed domains, and external host mappings.
 *
 * @param {string} content
 * @returns {{
 *   eol: string,
 *   hasTrailingNewline: boolean,
 *   unmanagedLines: string[],
 *   managedDomains: string[],
 *   externalEntries: Map<string, Array<{ ip: string, lineNumber: number, rawLine: string }>>,
 *   hasManagedBlock: boolean
 * }}
 */
export function parseHostsContent(content = '') {
  const { eol, hasTrailingNewline } = detectLineEnding(content);
  const rawLines = content.length === 0 ? [] : content.split(/\r?\n/);
  // Remove trailing empty string caused by trailing newline so we can reconstruct exact newline behavior
  if (hasTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const unmanagedLines = [];
  const managedSet = new Set();
  const externalEntries = new Map();
  let inBlock = false;
  let hasManagedBlock = false;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx];
    const trimmed = line.trim();

    if (trimmed === HOSTS_BLOCK_START) {
      inBlock = true;
      hasManagedBlock = true;
      continue;
    }
    if (trimmed === HOSTS_BLOCK_END) {
      inBlock = false;
      continue;
    }

    if (inBlock) {
      const noComment = trimmed.replace(/#.*$/, '').trim();
      if (!noComment) continue;
      const parts = noComment.split(/\s+/);
      if (parts.length >= 2) {
        for (const host of parts.slice(1)) {
          const norm = normalizeHostname(host);
          if (norm) managedSet.add(norm);
        }
      }
      continue;
    }

    unmanagedLines.push(line);

    const noComment = trimmed.replace(/#.*$/, '').trim();
    if (!noComment) continue;
    const parts = noComment.split(/\s+/);
    if (parts.length >= 2) {
      const ip = parts[0];
      for (const host of parts.slice(1)) {
        const norm = normalizeHostname(host);
        if (!norm) continue;
        if (!externalEntries.has(norm)) {
          externalEntries.set(norm, []);
        }
        externalEntries.get(norm).push({
          ip,
          lineNumber: idx + 1,
          rawLine: line
        });
      }
    }
  }

  return {
    eol,
    hasTrailingNewline,
    unmanagedLines,
    managedDomains: Array.from(managedSet).sort(),
    externalEntries,
    hasManagedBlock
  };
}

/**
 * Renders updated hosts content preserving all unmanaged lines and original line endings.
 *
 * @param {object} parsed
 * @param {string[]} nextManagedDomains
 * @returns {string}
 */
export function renderHostsContent(parsed, nextManagedDomains) {
  const { eol, hasTrailingNewline, unmanagedLines } = parsed;
  const cleanLines = [...unmanagedLines];
  const uniqueDomains = Array.from(new Set(nextManagedDomains.map(normalizeHostname).filter(Boolean))).sort();

  // Remove a single trailing separator blank line if block is being removed completely
  if (uniqueDomains.length === 0) {
    if (parsed.hasManagedBlock && cleanLines.length > 0 && cleanLines[cleanLines.length - 1] === '') {
      cleanLines.pop();
    }
    if (cleanLines.length === 0) return '';
    return cleanLines.join(eol) + (hasTrailingNewline ? eol : '');
  }

  const blockLines = [HOSTS_BLOCK_START];
  for (const domain of uniqueDomains) {
    blockLines.push(`127.0.0.1 ${domain} ${MANAGED_TAG}`);
    blockLines.push(`::1 ${domain} ${MANAGED_TAG}`);
  }
  blockLines.push(HOSTS_BLOCK_END);

  if (cleanLines.length > 0 && cleanLines[cleanLines.length - 1] !== '') {
    cleanLines.push('');
  }
  const outputLines = [...cleanLines, ...blockLines];
  return outputLines.join(eol) + (hasTrailingNewline ? eol : '');
}

/**
 * Computes a plan to add hostnames to a hosts file without touching conflicting unmanaged entries.
 *
 * @param {string} content
 * @param {string[]} domains
 * @returns {{
 *   added: string[],
 *   alreadyManaged: string[],
 *   conflicts: Array<{ domain: string, entries: Array<{ ip: string, lineNumber: number, rawLine: string }> }>,
 *   nextManagedDomains: string[],
 *   nextContent: string,
 *   changed: boolean
 * }}
 */
export function planAddHosts(content, domains) {
  const parsed = parseHostsContent(content);
  const managedSet = new Set(parsed.managedDomains);
  const added = [];
  const alreadyManaged = [];
  const conflicts = [];

  const uniqueInputs = Array.from(new Set((domains || []).map(normalizeHostname).filter(Boolean)));

  for (const domain of uniqueInputs) {
    if (parsed.externalEntries.has(domain)) {
      conflicts.push({
        domain,
        entries: parsed.externalEntries.get(domain)
      });
      continue;
    }

    if (managedSet.has(domain)) {
      alreadyManaged.push(domain);
    } else {
      managedSet.add(domain);
      added.push(domain);
    }
  }

  const nextManagedDomains = Array.from(managedSet).sort();
  const nextContent = renderHostsContent(parsed, nextManagedDomains);
  return {
    added,
    alreadyManaged,
    conflicts,
    nextManagedDomains,
    nextContent,
    changed: nextContent !== content
  };
}

/**
 * Computes a plan to remove specific Unitup-managed hostnames (or all managed hostnames when `all: true`).
 * Never removes or edits unmanaged entries.
 *
 * @param {string} content
 * @param {{ domains?: string[], all?: boolean }} [options]
 * @returns {{
 *   removed: string[],
 *   notManaged: string[],
 *   remainingManaged: string[],
 *   nextContent: string,
 *   changed: boolean
 * }}
 */
export function planRemoveHosts(content, options = {}) {
  const parsed = parseHostsContent(content);
  const managedSet = new Set(parsed.managedDomains);
  const removed = [];
  const notManaged = [];

  if (options.all) {
    for (const d of parsed.managedDomains) {
      removed.push(d);
    }
    managedSet.clear();
  } else {
    const uniqueInputs = Array.from(new Set((options.domains || []).map(normalizeHostname).filter(Boolean)));
    for (const domain of uniqueInputs) {
      if (managedSet.has(domain)) {
        managedSet.delete(domain);
        removed.push(domain);
      } else {
        notManaged.push(domain);
      }
    }
  }

  const remainingManaged = Array.from(managedSet).sort();
  const nextContent = renderHostsContent(parsed, remainingManaged);
  return {
    removed,
    notManaged,
    remainingManaged,
    nextContent,
    changed: nextContent !== content
  };
}

/**
 * Safely writes hosts file content, translating EACCES/EPERM into PermissionRequiredError
 * with a minimal privilege-scoped CLI command suggestion.
 *
 * @param {string} hostsPath
 * @param {string} content
 * @param {string} [suggestedCommand]
 */
function writeHostsFileSafe(hostsPath, content, suggestedCommand) {
  try {
    fs.writeFileSync(hostsPath, content, 'utf8');
  } catch (err) {
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
      const hint = suggestedCommand
        ? `\nRun with elevated privileges (only modifies hosts file, never executes project config):\n  ${suggestedCommand}`
        : '';
      throw new PermissionRequiredError(`Permission denied writing hosts file "${hostsPath}".${hint}`, 'hosts');
    }
    throw err;
  }
}

/**
 * Reads a hosts file and returns parsed managed & external entries.
 *
 * @param {string} [hostsPath]
 */
export function readHostsFile(hostsPath = getDefaultHostsPath()) {
  const content = fs.existsSync(hostsPath) ? fs.readFileSync(hostsPath, 'utf8') : '';
  return {
    hostsPath,
    content,
    parsed: parseHostsContent(content)
  };
}

/**
 * Adds hostnames into Unitup's managed hosts block.
 *
 * @param {string[]} domains
 * @param {{ hostsPath?: string, dryRun?: boolean }} [options]
 */
export function addManagedHosts(domains, options = {}) {
  const hostsPath = options.hostsPath || getDefaultHostsPath();
  const content = fs.existsSync(hostsPath) ? fs.readFileSync(hostsPath, 'utf8') : '';
  const plan = planAddHosts(content, domains);

  if (!options.dryRun && plan.changed) {
    const domainFlags = plan.added.map((d) => `--host ${d}`).join(' ');
    const cmdPrefix = process.platform === 'win32' ? '(Run as Administrator) ' : 'sudo ';
    const suggested = `${cmdPrefix}unitup gateway hosts add ${domainFlags || domains.join(' ')}`.trim();
    writeHostsFileSafe(hostsPath, plan.nextContent, suggested);
  }

  return {
    hostsPath,
    dryRun: Boolean(options.dryRun),
    ...plan
  };
}

/**
 * Removes Unitup-managed hostnames from the hosts file without touching other lines.
 *
 * @param {{ domains?: string[], all?: boolean, hostsPath?: string, dryRun?: boolean }} [options]
 */
export function removeManagedHosts(options = {}) {
  const hostsPath = options.hostsPath || getDefaultHostsPath();
  const content = fs.existsSync(hostsPath) ? fs.readFileSync(hostsPath, 'utf8') : '';
  const plan = planRemoveHosts(content, { domains: options.domains, all: options.all });

  if (!options.dryRun && plan.changed) {
    const args = options.all ? '--all' : (options.domains || []).join(' ');
    const cmdPrefix = process.platform === 'win32' ? '(Run as Administrator) ' : 'sudo ';
    const suggested = `${cmdPrefix}unitup gateway hosts remove ${args}`.trim();
    writeHostsFileSafe(hostsPath, plan.nextContent, suggested);
  }

  return {
    hostsPath,
    dryRun: Boolean(options.dryRun),
    ...plan
  };
}

/**
 * Checks whether a hostname resolves via the hosts file (either Unitup-managed or external).
 *
 * @param {string} domain
 * @param {string} [hostsPath]
 * @returns {{ present: boolean, managed: boolean, externalEntries: Array<object> }}
 */
export function inspectHostEntry(domain, hostsPath = getDefaultHostsPath()) {
  const norm = normalizeHostname(domain);
  try {
    const { parsed } = readHostsFile(hostsPath);
    const managed = parsed.managedDomains.includes(norm);
    const externalEntries = parsed.externalEntries.get(norm) || [];
    return {
      present: managed || externalEntries.length > 0,
      managed,
      externalEntries
    };
  } catch {
    return { present: false, managed: false, externalEntries: [] };
  }
}
