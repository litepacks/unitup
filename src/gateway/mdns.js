import dgram from 'node:dgram';
import os from 'node:os';
import { UnitupError } from '../errors.js';
import { normalizeHostname } from './constants.js';

export const MDNS_MULTICAST_ADDR = '224.0.0.251';
export const MDNS_PORT = 5353;
export const DNS_TYPE_A = 1;
export const DNS_TYPE_ANY = 255;
export const DNS_CLASS_IN = 1;
export const DNS_CLASS_ANY = 255;
const DNS_CACHE_FLUSH_BIT = 0x8000;

/**
 * Lists non-internal IPv4 network interfaces suitable for LAN exposure and mDNS.
 *
 * @param {object} [rawInterfaces] - Optional override of os.networkInterfaces() for testing
 * @returns {Array<{ name: string, address: string, netmask: string, mac: string }>}
 */
export function listLanInterfaces(rawInterfaces = os.networkInterfaces()) {
  const results = [];
  if (!rawInterfaces || typeof rawInterfaces !== 'object') return results;

  for (const [name, addrs] of Object.entries(rawInterfaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const info of addrs) {
      const isIPv4 = info.family === 'IPv4' || info.family === 4;
      if (!isIPv4 || info.internal) continue;
      results.push({
        name,
        address: info.address,
        netmask: info.netmask || '',
        mac: info.mac || ''
      });
    }
  }

  const scoreInterface = (iface) => {
    const lower = iface.name.toLowerCase();
    // Prefer common primary physical interfaces (Wi-Fi / Ethernet)
    if (/^(en0|eth0|wlan0|wlp|eno|wi-fi|ethernet)/.test(lower)) return 0;
    if (/^(en\d|eth\d|wlan\d)/.test(lower)) return 1;
    // Deprioritize virtual/tunnel/container bridges
    if (/^(docker|br-|veth|utun|tun|tap|virbr|vmnet|awdl|llw|tailscale|wg)/.test(lower)) return 3;
    return 2;
  };

  return results.sort((a, b) => scoreInterface(a) - scoreInterface(b) || a.name.localeCompare(b.name));
}

/**
 * Selects a LAN IPv4 network interface by explicit name or automatically picks the best active one.
 *
 * @param {string|null} [preferredName]
 * @param {object} [rawInterfaces]
 * @returns {{ name: string, address: string, netmask: string, mac: string } | null}
 */
export function selectLanInterface(preferredName = null, rawInterfaces = os.networkInterfaces()) {
  const candidates = listLanInterfaces(rawInterfaces);
  if (preferredName) {
    const match = candidates.find((c) => c.name === preferredName);
    if (!match) {
      const available = candidates.map((c) => `${c.name} (${c.address})`).join(', ') || 'none';
      throw new UnitupError(
        `Network interface "${preferredName}" was not found or has no active IPv4 address. Available interfaces: ${available}.`,
        'ERR_LAN_INTERFACE_NOT_FOUND'
      );
    }
    return match;
  }
  return candidates[0] || null;
}

/**
 * Encodes a domain name into RFC 1035 wire label format.
 *
 * @param {string} domain
 * @returns {Buffer}
 */
export function encodeDomainName(domain) {
  const clean = normalizeHostname(domain);
  const labels = clean.split('.').filter(Boolean);
  const parts = [];
  for (const label of labels) {
    const buf = Buffer.from(label, 'ascii');
    if (buf.length === 0 || buf.length > 63) {
      throw new Error(`Invalid DNS label length for "${label}".`);
    }
    parts.push(Buffer.from([buf.length]), buf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/**
 * Decodes an RFC 1035 domain name (including compression pointers) from a DNS buffer.
 *
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {{ name: string, nextOffset: number } | null}
 */
export function decodeDomainName(buf, offset) {
  const labels = [];
  let pos = offset;
  let jumped = false;
  let nextOffset = offset;
  let jumps = 0;

  while (pos < buf.length) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) nextOffset = pos + 1;
      return { name: labels.join('.').toLowerCase(), nextOffset };
    }

    // Compression pointer (top 2 bits set: 0xC0)
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) {
        nextOffset = pos + 2;
        jumped = true;
      }
      pos = ptr;
      jumps += 1;
      if (jumps > 32) return null; // loop protection
      continue;
    }

    if ((len & 0xc0) !== 0) return null; // reserved
    pos += 1;
    if (pos + len > buf.length) return null;
    labels.push(buf.subarray(pos, pos + len).toString('ascii'));
    pos += len;
  }

  return null;
}

/**
 * Decodes an incoming DNS query packet (returns null for responses or malformed packets).
 *
 * @param {Buffer} buf
 * @returns {{ id: number, questions: Array<{ name: string, qtype: number, qclass: number, unicastResponse: boolean }> } | null}
 */
export function decodeDnsQuery(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;

  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const isResponse = (flags & 0x8000) !== 0;
  if (isResponse) return null;

  const qdCount = buf.readUInt16BE(4);
  if (qdCount === 0 || qdCount > 64) return null;

  const questions = [];
  let offset = 12;

  for (let i = 0; i < qdCount; i++) {
    const decoded = decodeDomainName(buf, offset);
    if (!decoded) return null;
    offset = decoded.nextOffset;
    if (offset + 4 > buf.length) return null;

    const qtype = buf.readUInt16BE(offset);
    const rawClass = buf.readUInt16BE(offset + 2);
    offset += 4;

    questions.push({
      name: normalizeHostname(decoded.name),
      qtype,
      qclass: rawClass & 0x7fff,
      unicastResponse: (rawClass & 0x8000) !== 0
    });
  }

  return { id, questions };
}

/**
 * Encodes a minimal DNS query packet (useful for testing and diagnostics).
 *
 * @param {string} domain
 * @param {{ qtype?: number, unicastResponse?: boolean, id?: number }} [options]
 * @returns {Buffer}
 */
export function encodeDnsQuery(domain, options = {}) {
  const id = options.id ?? 0;
  const qtype = options.qtype ?? DNS_TYPE_A;
  const qclass = DNS_CLASS_IN | (options.unicastResponse ? 0x8000 : 0);

  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0000, 2); // standard query
  header.writeUInt16BE(1, 4); // QDCOUNT = 1

  const nameBuf = encodeDomainName(domain);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(qclass, 2);

  return Buffer.concat([header, nameBuf, tail]);
}

/**
 * Encodes an RFC 6762 mDNS A-record answer packet for one domain -> IPv4 address.
 * Use ttl = 0 to construct a goodbye packet.
 *
 * @param {string} domain
 * @param {string} ipv4
 * @param {{ ttl?: number, cacheFlush?: boolean, id?: number }} [options]
 * @returns {Buffer}
 */
export function encodeDnsAResponse(domain, ipv4, options = {}) {
  const octets = String(ipv4)
    .split('.')
    .map((n) => Number.parseInt(n, 10));
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address for mDNS A record: "${ipv4}"`);
  }

  const ttl = options.ttl ?? 120;
  const cacheFlush = options.cacheFlush !== false;
  const id = options.id ?? 0;

  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  header.writeUInt16BE(0, 4); // QDCOUNT=0
  header.writeUInt16BE(1, 6); // ANCOUNT=1
  header.writeUInt16BE(0, 8); // NSCOUNT=0
  header.writeUInt16BE(0, 10); // ARCOUNT=0

  const nameBuf = encodeDomainName(domain);
  const recordMeta = Buffer.alloc(10);
  recordMeta.writeUInt16BE(DNS_TYPE_A, 0);
  recordMeta.writeUInt16BE(cacheFlush ? DNS_CLASS_IN | DNS_CACHE_FLUSH_BIT : DNS_CLASS_IN, 2);
  recordMeta.writeUInt32BE(ttl, 4);
  recordMeta.writeUInt16BE(4, 8); // RDLENGTH = 4 bytes

  const rdata = Buffer.from(octets);
  return Buffer.concat([header, nameBuf, recordMeta, rdata]);
}

/**
 * Zero-dependency RFC 6762 mDNS responder for `.local` gateway domains on a selected LAN interface.
 */
export class MdnsResponder {
  /**
   * @param {object} options
   * @param {string} options.address - IPv4 address of the chosen LAN interface
   * @param {string} [options.interfaceName]
   * @param {number} [options.ttl=120]
   * @param {number} [options.port=5353]
   * @param {function(): any} [options.socketFactory]
   */
  constructor(options) {
    this.address = options.address;
    this.interfaceName = options.interfaceName || null;
    this.ttl = options.ttl ?? 120;
    this.port = options.port ?? MDNS_PORT;
    this.socketFactory = options.socketFactory || (() => dgram.createSocket({ type: 'udp4', reuseAddr: true }));
    this.socket = null;
    this.domains = new Set();
    this.running = false;
    this.lastError = null;
    this._timers = new Set();
  }

  /**
   * Starts listening for mDNS multicast queries on the selected interface.
   */
  async start() {
    if (this.running) return { running: true, address: this.address, interfaceName: this.interfaceName };

    const socket = this.socketFactory();
    this.socket = socket;

    socket.on('message', (msg, rinfo) => {
      this.handlePacket(msg, rinfo);
    });

    socket.on('error', (err) => {
      this.lastError = err.message;
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        socket.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        socket.removeListener('error', onError);
        try {
          if (typeof socket.addMembership === 'function') {
            socket.addMembership(MDNS_MULTICAST_ADDR, this.address);
          }
          if (typeof socket.setMulticastInterface === 'function') {
            socket.setMulticastInterface(this.address);
          }
          if (typeof socket.setMulticastTTL === 'function') {
            socket.setMulticastTTL(255);
          }
          if (typeof socket.setMulticastLoopback === 'function') {
            socket.setMulticastLoopback(true);
          }
        } catch (err) {
          this.lastError = err.message;
        }
        resolve();
      };

      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(this.port);
    });

    this.running = true;
    this.lastError = null;

    for (const domain of this.domains) {
      this.announce(domain);
    }

    return { running: true, address: this.address, interfaceName: this.interfaceName };
  }

  /**
   * Handles a raw incoming DNS packet and sends an A-record response if a registered `.local` domain matches.
   *
   * @param {Buffer} msg
   * @param {{ address: string, port: number }} rinfo
   * @returns {Array<{ domain: string, targetAddr: string, targetPort: number, packet: Buffer }>}
   */
  handlePacket(msg, rinfo) {
    const query = decodeDnsQuery(msg);
    if (!query) return [];

    const sent = [];
    for (const q of query.questions) {
      if (!this.domains.has(q.name)) continue;
      if (q.qtype !== DNS_TYPE_A && q.qtype !== DNS_TYPE_ANY) continue;
      if (q.qclass !== DNS_CLASS_IN && q.qclass !== DNS_CLASS_ANY) continue;

      const packet = encodeDnsAResponse(q.name, this.address, {
        ttl: this.ttl,
        cacheFlush: true,
        id: q.unicastResponse ? query.id : 0
      });

      const targetAddr = q.unicastResponse && rinfo?.address ? rinfo.address : MDNS_MULTICAST_ADDR;
      const targetPort = q.unicastResponse && rinfo?.port ? rinfo.port : this.port;

      this._sendRaw(packet, targetPort, targetAddr);
      sent.push({ domain: q.name, targetAddr, targetPort, packet });
    }
    return sent;
  }

  /**
   * Sends an unsolicited mDNS announcement for a `.local` domain.
   * @param {string} domain
   */
  announce(domain) {
    const norm = normalizeHostname(domain);
    if (!norm.endsWith('.local')) return;
    const packet = encodeDnsAResponse(norm, this.address, { ttl: this.ttl, cacheFlush: true });
    this._sendRaw(packet, this.port, MDNS_MULTICAST_ADDR);

    // RFC 6762 §8.3: repeat announcement once after 1 second
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      if (this.running && this.domains.has(norm)) {
        this._sendRaw(packet, this.port, MDNS_MULTICAST_ADDR);
      }
    }, 1000);
    if (typeof timer.unref === 'function') timer.unref();
    this._timers.add(timer);
  }

  /**
   * Sends an mDNS goodbye packet (TTL = 0) when a `.local` domain is unregistered.
   * @param {string} domain
   */
  goodbye(domain) {
    const norm = normalizeHostname(domain);
    if (!norm.endsWith('.local')) return;
    const packet = encodeDnsAResponse(norm, this.address, { ttl: 0, cacheFlush: false });
    this._sendRaw(packet, this.port, MDNS_MULTICAST_ADDR);
  }

  /**
   * Synchronizes the set of announced `.local` domains, emitting announcements and goodbyes as needed.
   *
   * @param {string[]} nextDomains
   */
  syncDomains(nextDomains) {
    const nextSet = new Set((nextDomains || []).map(normalizeHostname).filter((d) => d && d.endsWith('.local')));

    for (const existing of Array.from(this.domains)) {
      if (!nextSet.has(existing)) {
        this.domains.delete(existing);
        if (this.running) {
          this.goodbye(existing);
        }
      }
    }

    for (const domain of nextSet) {
      if (!this.domains.has(domain)) {
        this.domains.add(domain);
        if (this.running) {
          this.announce(domain);
        }
      }
    }
  }

  /**
   * @param {Buffer} packet
   * @param {number} port
   * @param {string} addr
   */
  _sendRaw(packet, port, addr) {
    if (!this.socket) return;
    try {
      this.socket.send(packet, port, addr, () => {
        // ignore transient send errors
      });
    } catch {
      // ignore closed socket races
    }
  }

  /**
   * Stops the mDNS responder, broadcasting goodbye packets for all announced domains.
   */
  async stop() {
    for (const timer of this._timers) {
      clearTimeout(timer);
    }
    this._timers.clear();

    if (this.running) {
      for (const domain of this.domains) {
        this.goodbye(domain);
      }
    }

    this.running = false;
    const sock = this.socket;
    this.socket = null;

    if (sock) {
      await new Promise((resolve) => {
        try {
          sock.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  }
}
