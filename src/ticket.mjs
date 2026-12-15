// The v1 import path. The verifiers live in core/ticket.mjs (join, LAN, identity cert, password proof).
export { verifyTicket, kidOf, publicKeyOf, verifyJoinTicket, verifyLanTicket, verifyIdentityCert, verifyPasswordProof, passwordProof, lanProofBytes, DOMAINS } from './core/ticket.mjs';
