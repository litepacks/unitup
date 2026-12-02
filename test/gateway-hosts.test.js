import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  HOSTS_BLOCK_END,
  HOSTS_BLOCK_START,
  addManagedHosts,
  getDefaultHostsPath,
  readHostsFile,
  removeManagedHosts
} from '../src/gateway/hosts.js';

describe('Gateway Hosts File Management (Fixture Tests)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitup-hosts-test-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('adds and removes managed entries while preserving existing content and LF line endings', () => {
    const hostsPath = path.join(tmpDir, 'hosts-lf');
    const original = [
      '# System hosts fixture',
      '127.0.0.1 localhost',
      '::1 localhost',
      '10.0.0.5 internal.corp # do not touch',
      ''
    ].join('\n');
    fs.writeFileSync(hostsPath, original, 'utf8');

    const added = addManagedHosts(['otelia.test', 'api.otelia.test'], { hostsPath });
    assert.deepEqual(added.added, ['otelia.test', 'api.otelia.test']);
    assert.deepEqual(added.conflicts, []);
    assert.equal(added.changed, true);

    const afterAdd = fs.readFileSync(hostsPath, 'utf8');
    assert.ok(!afterAdd.includes('\r\n'), 'LF line endings must be preserved');
    assert.ok(afterAdd.includes('10.0.0.5 internal.corp # do not touch'));
    assert.ok(afterAdd.includes(HOSTS_BLOCK_START));
    assert.ok(afterAdd.includes('127.0.0.1 otelia.test # unitup-gateway'));
    assert.ok(afterAdd.includes('::1 otelia.test # unitup-gateway'));
    assert.ok(afterAdd.includes('127.0.0.1 api.otelia.test # unitup-gateway'));
    assert.ok(afterAdd.includes(HOSTS_BLOCK_END));

    // Re-adding same domains (including case duplicates) is idempotent
    const second = addManagedHosts(['otelia.test', 'OTELIA.TEST'], { hostsPath });
    assert.equal(second.changed, false);
    assert.deepEqual(second.added, []);
    assert.deepEqual(second.alreadyManaged, ['otelia.test']);

    // Remove only one domain
    const partialRemove = removeManagedHosts({ domains: ['api.otelia.test'], hostsPath });
    assert.deepEqual(partialRemove.removed, ['api.otelia.test']);
    assert.deepEqual(partialRemove.remainingManaged, ['otelia.test']);

    // Remove remaining managed domain -> restores exact original content
    const fullRemove = removeManagedHosts({ domains: ['otelia.test'], hostsPath });
    assert.deepEqual(fullRemove.removed, ['otelia.test']);
    assert.deepEqual(fullRemove.remainingManaged, []);

    const afterRemove = fs.readFileSync(hostsPath, 'utf8');
    assert.equal(afterRemove, original);
  });

  test('preserves Windows CRLF line endings verbatim', () => {
    const hostsPath = path.join(tmpDir, 'hosts-crlf');
    const original = '# Windows fixture\r\n127.0.0.1 localhost\r\n';
    fs.writeFileSync(hostsPath, original, 'utf8');

    addManagedHosts(['otelia.test'], { hostsPath });
    const withEntry = fs.readFileSync(hostsPath, 'utf8');
    assert.ok(withEntry.includes('\r\n'));
    assert.ok(!withEntry.replace(/\r\n/g, '').includes('\n'), 'Every newline must remain CRLF');

    removeManagedHosts({ all: true, hostsPath });
    assert.equal(fs.readFileSync(hostsPath, 'utf8'), original);
  });

  test('reports conflicting unmanaged hosts entries without overwriting or duplicating them', () => {
    const hostsPath = path.join(tmpDir, 'hosts-conflict');
    const original = ['127.0.0.1 localhost', '192.168.50.10 otelia.test', ''].join('\n');
    fs.writeFileSync(hostsPath, original, 'utf8');

    const res = addManagedHosts(['otelia.test', 'clean.test'], { hostsPath });
    assert.deepEqual(res.added, ['clean.test']);
    assert.equal(res.conflicts.length, 1);
    assert.equal(res.conflicts[0].domain, 'otelia.test');
    assert.equal(res.conflicts[0].entries[0].ip, '192.168.50.10');
    assert.equal(res.conflicts[0].entries[0].lineNumber, 2);

    const content = fs.readFileSync(hostsPath, 'utf8');
    assert.ok(content.includes('192.168.50.10 otelia.test'));
    assert.ok(!content.includes('127.0.0.1 otelia.test'));
    assert.ok(content.includes('127.0.0.1 clean.test # unitup-gateway'));

    // Removing all managed entries never removes the user's conflicting line
    removeManagedHosts({ all: true, hostsPath });
    const cleaned = readHostsFile(hostsPath);
    assert.equal(cleaned.content, original);
  });

  test('resolves platform-specific default hosts file paths', () => {
    assert.equal(getDefaultHostsPath('darwin'), '/etc/hosts');
    assert.equal(getDefaultHostsPath('linux'), '/etc/hosts');
    assert.match(getDefaultHostsPath('win32'), /\\System32\\drivers\\etc\\hosts$/);
  });
});
