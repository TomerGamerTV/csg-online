// The four token domains and the password proof (spec/PROTOCOL.md §1.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyJoinTicket, verifyLanTicket, verifyIdentityCert, verifyPasswordProof, passwordProof, lanProofBytes, publicKeyOf, kidOf } from '../src/core/ticket.mjs';
import * as legacy from '../src/ticket.mjs';
import { account, RAW, KID, SERVER, nowS, signToken } from './helpers.mjs';

const key = publicKeyOf(RAW);
const LAN = 'lan:a1b2c3d4e5f60708';
const base = (o) => ({ v: 1, kid: KID, iss: 'cso', sub: 42, name: 'Alice', iat: nowS(), exp: nowS() + 60, staff: null, muted: false, ...o });

test('join tickets: audience, nonce, expiry, addr binding; LAN tickets never pass as join tickets and back', () => {
  const t = signToken('cso-join:v1.', base({ aud: SERVER, nonce: 'n1', addr: 'play.example.com:7777' }));
  assert.equal(kidOf(t), KID);
  assert.equal(verifyJoinTicket(t, { key, serverId: SERVER, nonce: 'n1' }).ok, true, 'no addr list: not checked');
  assert.equal(verifyJoinTicket(t, { key, serverId: SERVER, nonce: 'n1', allowedAddrs: ['PLAY.example.com:7777'] }).ok, true);
  assert.equal(verifyJoinTicket(t, { key, serverId: SERVER, nonce: 'n1', allowedAddrs: ['1.2.3.4:7777'] }).error, 'addr-mismatch');
  assert.equal(verifyJoinTicket(t, { key, serverId: SERVER, nonce: 'n1', allowedAddrs: (a) => a.endsWith(':7777') }).ok, true);
  assert.equal(verifyJoinTicket(t, { key, serverId: 'sffffffffffffffff', nonce: 'n1' }).error, 'audience');
  assert.equal(verifyJoinTicket(t, { key, serverId: SERVER, nonce: 'n2' }).error, 'nonce');
  assert.equal(verifyJoinTicket(t, { key, serverId: SERVER, nonce: 'n1', at: nowS() + 61 }).error, 'expired');
  assert.equal(verifyJoinTicket(t, { key: null, serverId: SERVER, nonce: 'n1' }).error, 'signature');
  assert.equal(verifyJoinTicket('a.b.c', { key, serverId: SERVER, nonce: 'n1' }).error, 'malformed');
  assert.equal(verifyLanTicket(t, { key, serverId: SERVER, nonce: 'n1' }).error, 'signature', 'a join ticket is not a LAN ticket');
  const lan = signToken('cso-lan:v1.', base({ aud: LAN, nonce: 'n1' }));
  assert.equal(verifyLanTicket(lan, { key, serverId: LAN, nonce: 'n1' }).ok, true);
  assert.equal(verifyJoinTicket(lan, { key, serverId: LAN, nonce: 'n1' }).error, 'signature', 'a LAN ticket is never a public join ticket');
  // The v1 module still exports the v1 names.
  assert.equal(legacy.verifyTicket(signToken('cso-join:v1.', base({ aud: SERVER, nonce: 'x' })), { key, serverId: SERVER, nonce: 'x' }).ok, true);
  assert.equal(typeof legacy.kidOf, 'function'); assert.equal(typeof legacy.publicKeyOf, 'function');
});

test('identity certs: 14-day cert plus a device proof for this server and nonce', () => {
  const device = crypto.generateKeyPairSync('ed25519');
  const devicePub = device.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const cert = signToken('cso-id:v1.', base({ devicePub, exp: nowS() + 14 * 86400 }));
  const proof = (sid, n, k = device.privateKey) => crypto.sign(null, lanProofBytes(sid, n), k).toString('base64url');
  const ok = verifyIdentityCert(cert, proof(LAN, 'nn'), { key, serverId: LAN, nonce: 'nn' });
  assert.equal(ok.ok, true);
  assert.equal(ok.claims.sub, 42);
  assert.equal(verifyIdentityCert(cert, proof(LAN, 'other'), { key, serverId: LAN, nonce: 'nn' }).error, 'signature', 'proof for another nonce');
  assert.equal(verifyIdentityCert(cert, proof('lan:0000000000000000', 'nn'), { key, serverId: LAN, nonce: 'nn' }).error, 'signature', 'proof for another server');
  assert.equal(verifyIdentityCert(cert, proof(LAN, 'nn', crypto.generateKeyPairSync('ed25519').privateKey), { key, serverId: LAN, nonce: 'nn' }).error, 'signature', 'someone else\'s device');
  assert.equal(verifyIdentityCert(cert, proof(LAN, 'nn'), { key, serverId: LAN, nonce: 'nn', at: nowS() + 15 * 86400 }).error, 'expired');
  const long = signToken('cso-id:v1.', base({ devicePub, exp: nowS() + 60 * 86400 }));
  assert.equal(verifyIdentityCert(long, proof(LAN, 'nn'), { key, serverId: LAN, nonce: 'nn' }).error, 'expired', 'a cert longer than 14 days is refused');
  const asJoin = signToken('cso-join:v1.', base({ devicePub }));
  assert.equal(verifyIdentityCert(asJoin, proof(LAN, 'nn'), { key, serverId: LAN, nonce: 'nn' }).error, 'signature', 'domain separated');
  assert.equal(verifyIdentityCert(signToken('cso-id:v1.', base({ devicePub: 'short' })), proof(LAN, 'nn'), { key, serverId: LAN, nonce: 'nn' }).error, 'malformed');
});

test('password proof: PBKDF2 + HMAC, bound to server and nonce', () => {
  const pw = passwordProof('hunter2', LAN, 'nonce-1');
  // Independent derivation per the spec formula.
  const k = crypto.pbkdf2Sync('hunter2', LAN, 100000, 32, 'sha256');
  assert.equal(pw, crypto.createHmac('sha256', k).update('nonce-1').digest('base64url'));
  assert.equal(verifyPasswordProof('hunter2', LAN, 'nonce-1', pw), true);
  assert.equal(verifyPasswordProof('hunter3', LAN, 'nonce-1', pw), false);
  assert.equal(verifyPasswordProof('hunter2', LAN, 'nonce-2', pw), false, 'replayed on another connection');
  assert.equal(verifyPasswordProof('hunter2', 'lan:0000000000000000', 'nonce-1', pw), false);
  assert.equal(verifyPasswordProof('hunter2', LAN, 'nonce-1', pw.slice(1)), false);
  assert.equal(verifyPasswordProof('hunter2', LAN, 'nonce-1', undefined), false);
  void account;
});
