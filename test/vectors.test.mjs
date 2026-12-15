// Every vector in spec/PROTOCOL.md's vectors.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { encodeStatusRequest, decodeStatusRequest, encodeStatusResponse, decodeStatusResponse, barsForPing, PACKET_BYTES, flagsOf, flavorCode } from '../src/core/status.mjs';
import { parseMotd, stripMotd, validateMotd } from '../src/core/motd.mjs';
import { DOMAINS } from '../src/core/ticket.mjs';
import { ALLOWED_EXT, FORBIDDEN_EXT } from '../src/content/manifest.mjs';
import { GROUP, LAN_PORT, PREFIX, PROBE, TTL_MS, INTERVAL_MS, encodeBeacon, decodeBeacon } from '../src/lan/beacon.mjs';
import { SERVICE } from '../src/lan/mdns.mjs';

const V = JSON.parse(fs.readFileSync(new URL('../spec/vectors.json', import.meta.url), 'utf8'));

test('vectors: UDP status request is the exact 64-byte sample', () => {
  const u = V.udpStatusPing;
  const req = encodeStatusRequest(Buffer.from(u.sampleNonceHex, 'hex'));
  assert.equal(req.length, u.packetBytes);
  assert.equal(PACKET_BYTES, u.packetBytes);
  assert.equal(req.toString('hex'), u.sampleRequestHex);
  assert.equal(req.subarray(0, 4).toString('hex'), u.requestMagicHex);
  assert.deepEqual(decodeStatusRequest(req), { version: 1, nonce: Buffer.from(u.sampleNonceHex, 'hex') });
  assert.equal(decodeStatusRequest(req.subarray(0, 63)), null, 'a short packet is not a request');
  assert.equal(decodeStatusRequest(Buffer.concat([req, Buffer.alloc(1)])), null, 'nor a long one');
});

test('vectors: UDP status response is 64 bytes (no amplification) and round-trips', () => {
  const nonce = Buffer.from(V.udpStatusPing.sampleNonceHex, 'hex');
  const res = encodeStatusResponse({ nonce, players: 12, maxPlayers: 64, flags: flagsOf({ password: true, hasMods: true }), flavor: 'cso+cfx-api', time: 1796959605, name: 'Bay City Legends — a long name that is cut at forty bytes' });
  assert.equal(res.length, 64);
  assert.equal(res.subarray(0, 4).toString('hex'), V.udpStatusPing.responseMagicHex);
  const d = decodeStatusResponse(res);
  assert.deepEqual(d.nonce, nonce);
  assert.equal(d.proto, 2);
  assert.equal(d.players, 12); assert.equal(d.maxPlayers, 64);
  assert.equal(d.flags, 0b101); assert.equal(d.password, true); assert.equal(d.whitelist, false); assert.equal(d.hasMods, true); assert.equal(d.lan, false);
  assert.equal(d.flavorCode, 1); assert.equal(d.flavor, 'cso+cfx-api');
  assert.equal(d.serverTime, 1796959605);
  assert.ok(Buffer.byteLength(d.name) <= 40);
  assert.ok('Bay City Legends — a long name that is cut at forty bytes'.startsWith(d.name), 'cut on a character boundary');
  assert.equal(flavorCode('cso'), 0); assert.equal(flavorCode('cso+mp-api'), 2);
  assert.equal(flagsOf({ whitelist: true, lan: true }), 0b1010);
});

test('vectors: signal bars', () => {
  for (const { pingMs, bars } of V.signalBars) assert.equal(barsForPing(pingMs), bars, `ping ${pingMs}`);
  assert.equal(barsForPing(undefined), 0);
  assert.equal(barsForPing(NaN), 0);
});

test('vectors: MOTD parsing and stripping', () => {
  for (const c of V.motdCases) {
    assert.deepEqual(parseMotd(c.input), c.segments, c.input);
    assert.equal(stripMotd(c.input), c.plain);
  }
  // FiveM codes, the reset and uppercase codes; unknown sequences stay literal; nothing is HTML.
  assert.deepEqual(parseMotd('^2Green^*plain &Zx <b>'), [
    { text: 'Green', color: '#15803d', bold: false, italic: false, underline: false, strike: false },
    { text: 'plain &Zx <b>', color: null, bold: false, italic: false, underline: false, strike: false },
  ]);
  assert.deepEqual(parseMotd('&LBold&NUnder'), [
    { text: 'Bold', color: null, bold: true, italic: false, underline: false, strike: false },
    { text: 'Under', color: null, bold: true, italic: false, underline: true, strike: false },
  ]);
  assert.equal(stripMotd('&aA§lB^9C^*D&qE'), 'ABCD&qE');
  assert.deepEqual(validateMotd('&aHi\n&bthere'), { ok: true, plain: 'Hi\nthere' });
  assert.equal(validateMotd('a\nb\nc').ok, false);
  assert.equal(validateMotd('x'.repeat(301)).ok, false);
  assert.equal(validateMotd('bell\u0007').ok, false);
  assert.equal(validateMotd(5).ok, false);
});

test('vectors: ticket domains, mod extensions, LAN discovery constants', () => {
  assert.deepEqual({ publicJoin: DOMAINS.join, lanJoin: DOMAINS.lan, offlineIdentityCert: DOMAINS.id, lanCertProof: DOMAINS.proof }, V.ticketDomains);
  assert.deepEqual([...ALLOWED_EXT], V.allowedModExtensions);
  assert.deepEqual([...FORBIDDEN_EXT], V.forbiddenModExtensions);
  const l = V.lanDiscovery;
  assert.equal(GROUP, l.multicastGroup); assert.equal(LAN_PORT, l.udpPort); assert.equal(PREFIX, l.beaconPrefix); assert.equal(PROBE, l.probePayload);
  assert.equal(TTL_MS, l.ttlSeconds * 1000); assert.equal(INTERVAL_MS, l.intervalMs); assert.equal(SERVICE, `${l.dnssdServiceType}.local`);
  const b = encodeBeacon(l.sampleBeacon);
  assert.ok(b.toString().startsWith(l.beaconPrefix));
  assert.deepEqual(JSON.parse(b.toString().slice(l.beaconPrefix.length)), l.sampleBeacon, 'the sample beacon encodes exactly');
  assert.deepEqual(decodeBeacon(b), l.sampleBeacon);
});
