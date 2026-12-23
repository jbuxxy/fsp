// Thin wrappers around plex.tv (accounts, PINs, resources) and the local Plex Media Server.
const net = require('net');
const store = require('./store');

const PRODUCT = 'Front Seat Plex'; // what plex.tv and Plex/Tautulli show (FSP)
const VERSION = require('../package.json').version;
const PLEX_URL = (process.env.PLEX_URL || 'http://127.0.0.1:32400').replace(/\/+$/, '');
const TIMEOUT_MS = 15000;

// Each viewer's browser is its own player in Plex and Tautulli ("FSP · Tesla",
// "FSP · iPhone", ...): device = { id, name } from the browser, checked here. Without
// one, FSP itself (sign-in, library reads).
const DEVICES = { Tesla: 'Tesla', iPhone: 'iOS', iPad: 'iOS', Android: 'Android', Mac: 'macOS', Windows: 'Windows', Linux: 'Linux', Browser: 'Web' };
// ip: the viewer's own address (req.ip), so Plex and Tautulli show it for this player
// rather than FSP's 127.0.0.1. Plex takes it from X-Forwarded-For on a loopback request.
function cleanDevice(d, ip = null) {
  if (!d || !/^[a-z0-9]{8,32}$/.test(String(d.id || '')) || !DEVICES[d.name]) return null;
  return { id: String(d.id), name: d.name, ip: viewerIp(ip) };
}

// A real address to forward, or null (none, or loopback: nothing to tell Plex).
function viewerIp(ip) {
  const a = String(ip || '').replace(/^::ffff:/i, '');
  return net.isIP(a) && !/^127\./.test(a) && a !== '::1' ? a : null;
}

function headers(token, device) {
  const h = {
    Accept: 'application/json',
    'X-Plex-Product': PRODUCT,
    'X-Plex-Version': VERSION,
    'X-Plex-Client-Identifier': device ? `fsp-${device.id}` : store.state.clientId,
    'X-Plex-Platform': device ? DEVICES[device.name] : 'Web',
    'X-Plex-Device': device ? device.name : 'Server',
    'X-Plex-Device-Name': device ? `FSP · ${device.name}` : 'FSP',
  };
  if (device && device.ip) h['X-Forwarded-For'] = device.ip;
  if (token) h['X-Plex-Token'] = token;
  return h;
}

class PlexError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(url, { method = 'GET', token, json = true, device = null } = {}) {
  const res = await fetch(url, {
    method,
    headers: headers(token, device),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new PlexError(res.status, `${method} ${url.replace(/X-Plex-Token=[^&]+/, 'X-Plex-Token=…')} → ${res.status}`);
  if (!json) return res;
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

// ---------- plex.tv ----------

const PLEX_TV = (process.env.PLEX_TV_URL || 'https://plex.tv').replace(/\/+$/, ''); // another address only for tests
const tv = (path, opts) => request(PLEX_TV + path, opts);

// strong=true → long code for the app.plex.tv redirect flow; false → 4-char code for plex.tv/link
const createPin = (strong) => tv(`/api/v2/pins?strong=${strong ? 'true' : 'false'}`, { method: 'POST' });
const checkPin = (id) => tv(`/api/v2/pins/${encodeURIComponent(id)}`);
const getUser = (token) => tv('/api/v2/user', { token });
const getResources = (token) => tv('/api/v2/resources?includeHttps=1&includeRelay=0&includeIPv6=0', { token });
// Plex Home: the profiles on this account's home, and switching to one (a PIN when it has
// one), which gives that profile's own token.
const homeUsers = (token) => tv('/api/v2/home/users', { token });
const switchHomeUser = (token, uuid, pin) =>
  tv(`/api/v2/home/users/${encodeURIComponent(uuid)}/switch?${new URLSearchParams(pin ? { pin } : {})}`, { method: 'POST', token });

function authUrl(code, forwardUrl) {
  const qs = new URLSearchParams({
    clientID: store.state.clientId,
    code,
    'context[device][product]': PRODUCT,
  });
  if (forwardUrl) qs.set('forwardUrl', forwardUrl); // none for a phone that scanned the QR code
  return 'https://app.plex.tv/auth#?' + qs.toString();
}

// ---------- local Plex Media Server ----------

const pms = (path, token, opts = {}) => request(PLEX_URL + path, { ...opts, token });

let machineId = null;
async function serverIdentity() {
  if (!machineId) {
    const r = await pms('/identity');
    machineId = r.MediaContainer && r.MediaContainer.machineIdentifier;
    if (!machineId) throw new Error('Plex /identity returned no machineIdentifier');
  }
  return machineId;
}

module.exports = {
  PLEX_URL, PRODUCT, PlexError, headers, cleanDevice,
  createPin, checkPin, getUser, getResources, homeUsers, switchHomeUser, authUrl,
  pms, serverIdentity,
};
