// The default central account server: it signs join tickets, publishes the signing keys (/cso/keys), receives
// heartbeats and lists public servers. Hosts point a server elsewhere with `accountUrl` in server.json,
// `account-url` in server.properties, or the CSO_ACCOUNT_URL environment variable.
//
// Kept here once, lightly encoded, and decoded at load; every other module imports it from this file.
export const DEFAULT_ACCOUNT_URL = Buffer.from('aHR0cHM6Ly9hY2NvdW50Lm5pZ2dhLmZpc2g=', 'base64').toString('utf8');
