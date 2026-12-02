import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';
import {
  DNS_TYPE_A,
  MDNS_MULTICAST_ADDR,
  MDNS_PORT,
  MdnsResponder,
  decodeDnsQuery,
  decodeDomainName,
  encodeDnsAResponse,
  encodeDnsQuery,
  listLanInterfaces,
  selectLanInterface
} from '../src/gateway/mdns.js';

class MockUdpSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.memberships = [];
    this.boundPort = null;
    this.closed = false;
  }

  bind(port) {
    this.boundPort = port;
    queueMicrotask(() => this.emit('listening'));
  }

  addMembership(group, iface) {
    this.memberships.push({ group, iface });
  }

  setMulticastInterface(iface) {
    this.multicastIface = iface;
  }

  setMulticastTTL(ttl) {
    this.multicastTtl = ttl;
  }

  setMulticastLoopback(flag) {
    this.multicastLoopback = flag;
  }

  send(packet, port, address, cb) {
    this.sent.push({ packet: Buffer.from(packet), port, address });
    if (cb) cb(null);
  }

  close(cb) {
    this.closed = true;
    if (cb) cb();
  }
}

describe('Gateway mDNS Responder & Interface Selection', () => {
  test('encodes and decodes DNS query and mDNS A-record response packets', () => {
    const queryBuf = encodeDnsQuery('studio.local', { qtype: DNS_TYPE_A, unicastResponse: true, id: 42 });
    const decoded = decodeDnsQuery(queryBuf);
    assert.ok(decoded);
    assert.equal(decoded.id, 42);
    assert.equal(decoded.questions.length, 1);
    assert.equal(decoded.questions[0].name, 'studio.local');
    assert.equal(decoded.questions[0].qtype, DNS_TYPE_A);
    assert.equal(decoded.questions[0].unicastResponse, true);

    const resp = encodeDnsAResponse('studio.local', '192.168.1.42', { ttl: 120 });
    assert.equal(resp.readUInt16BE(2), 0x8400); // QR=1, AA=1
    assert.equal(resp.readUInt16BE(6), 1); // ANCOUNT=1
    const decodedName = decodeDomainName(resp, 12);
    assert.equal(decodedName.name, 'studio.local');
    const offset = decodedName.nextOffset;
    assert.equal(resp.readUInt16BE(offset), DNS_TYPE_A);
    assert.equal(resp.readUInt32BE(offset + 4), 120);
    assert.deepEqual(Array.from(resp.subarray(offset + 10, offset + 14)), [192, 168, 1, 42]);

    // Response packets are ignored by decodeDnsQuery
    assert.equal(decodeDnsQuery(resp), null);
  });

  test('listLanInterfaces prioritizes physical interfaces and selectLanInterface validates explicit names', () => {
    const mockIfaces = {
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
      en0: [{ address: '192.168.1.42', family: 'IPv4', internal: false }]
    };

    const list = listLanInterfaces(mockIfaces);
    assert.equal(list.length, 2);
    assert.equal(list[0].name, 'en0');
    assert.equal(selectLanInterface(null, mockIfaces).name, 'en0');
    assert.equal(selectLanInterface('docker0', mockIfaces).address, '172.17.0.1');
    assert.throws(() => selectLanInterface('nonexistent0', mockIfaces), /Available interfaces/);
  });

  test('MdnsResponder answers matching .local queries, ignores private hosts, and sends TTL=0 goodbyes', async () => {
    const mockSocket = new MockUdpSocket();
    const responder = new MdnsResponder({
      address: '192.168.1.42',
      interfaceName: 'en0',
      ttl: 120,
      socketFactory: () => mockSocket
    });

    await responder.start();
    assert.equal(mockSocket.boundPort, MDNS_PORT);
    assert.equal(mockSocket.memberships[0].group, MDNS_MULTICAST_ADDR);
    assert.equal(mockSocket.memberships[0].iface, '192.168.1.42');

    // Sync a .local domain -> emits announcement
    responder.syncDomains(['studio.local']);
    assert.equal(mockSocket.sent.length, 1);
    assert.equal(mockSocket.sent[0].address, MDNS_MULTICAST_ADDR);

    mockSocket.sent.length = 0;

    // Incoming multicast query for studio.local
    const q1 = encodeDnsQuery('studio.local', { unicastResponse: false });
    mockSocket.emit('message', q1, { address: '192.168.1.99', port: 5353 });
    assert.equal(mockSocket.sent.length, 1);
    assert.equal(mockSocket.sent[0].address, MDNS_MULTICAST_ADDR);

    // Incoming unicast (QU) query for studio.local
    const q2 = encodeDnsQuery('studio.local', { unicastResponse: true, id: 7 });
    mockSocket.emit('message', q2, { address: '192.168.1.99', port: 54321 });
    assert.equal(mockSocket.sent.length, 2);
    assert.equal(mockSocket.sent[1].address, '192.168.1.99');
    assert.equal(mockSocket.sent[1].port, 54321);

    // Query for unregistered or private host -> ignored
    const q3 = encodeDnsQuery('private.localhost');
    mockSocket.emit('message', q3, { address: '192.168.1.99', port: 5353 });
    assert.equal(mockSocket.sent.length, 2);

    // Removing domain sends goodbye packet with TTL = 0
    mockSocket.sent.length = 0;
    responder.syncDomains([]);
    assert.equal(mockSocket.sent.length, 1);
    const goodbyeBuf = mockSocket.sent[0].packet;
    const nameInfo = decodeDomainName(goodbyeBuf, 12);
    assert.equal(nameInfo.name, 'studio.local');
    assert.equal(goodbyeBuf.readUInt32BE(nameInfo.nextOffset + 4), 0, 'Goodbye packet must have TTL=0');

    await responder.stop();
    assert.equal(mockSocket.closed, true);
  });
});
