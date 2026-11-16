// Archive · lib/auth.js · added in M1
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COOKIE = 'archive_sid';
const MAX_SESSIONS = 20;

let launchKey = '';
let keyFile = '';
const sessions = new Set();

// Rotates the launch key and writes data/launch.key (the launcher reads it).
function init(dataDir) {
  launchKey = crypto.randomBytes(24).toString('hex');
  keyFile = path.join(dataDir, 'launch.key');
  const tmp = keyFile + '.tmp';
  fs.writeFileSync(tmp, launchKey, 'utf8');
  fs.renameSync(tmp, keyFile);
  sessions.clear();
}

function removeKeyFile() {
  try {
    if (keyFile && fs.readFileSync(keyFile, 'utf8') === launchKey) fs.unlinkSync(keyFile);
  } catch (_) { /* ignore */ }
}

function safeEqual(a, b) {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// DNS-rebinding defence: only our own origin names are accepted.
function hostOk(req, port) {
  const h = String(req.headers.host || '').toLowerCase();
  return h === '127.0.0.1:' + port || h === 'localhost:' + port;
}

function originOk(req, port) {
  const o = req.headers.origin;
  if (!o) return true;
  const s = String(o).toLowerCase();
  return s === 'http://127.0.0.1:' + port || s === 'http://localhost:' + port;
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

function isAuthed(req) {
  const sid = parseCookies(req.headers.cookie)[COOKIE];
  return !!sid && sessions.has(sid);
}

function checkLaunchKey(k) {
  return !!launchKey && !!k && safeEqual(String(k), launchKey);
}

function createSession() {
  const sid = crypto.randomBytes(24).toString('hex');
  sessions.add(sid);
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.values().next().value);
  return sid;
}

function cookieHeader(sid) {
  return COOKIE + '=' + sid + '; HttpOnly; SameSite=Strict; Path=/';
}

module.exports = { init, removeKeyFile, hostOk, originOk, isAuthed, checkLaunchKey, createSession, cookieHeader };