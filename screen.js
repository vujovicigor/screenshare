'use strict';
// Screenshare signalling server.
// A host shares a screen under a random share id; viewers open /?id=<shareId>.
// The video goes peer-to-peer (WebRTC); this server only relays signalling messages
// and hands out ICE servers (Cloudflare TURN credentials, see turn.js for the usage guard).
// TLS is terminated by a reverse proxy (Caddy).

const fs = require('fs');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');

const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3300', 10);
const HOST = process.env.HOST || '127.0.0.1';
const turn = require('./turn');

// Moderation. A viewer can flag a share (id + time + short reason only — never any video,
// in line with the site's promise that nothing is recorded). The operator reviews reports and,
// with the admin token set, can kill an active share and block its id from being re-hosted.
const ADMIN_TOKEN = process.env.SCREENSHARE_ADMIN_TOKEN || '';
const ADMIN_PASSWORD = process.env.SCREENSHARE_ADMIN_PASSWORD || ''; // enables the browser panel at /admin
const SESSION_MS = 8 * 60 * 60 * 1000;
const sessions = new Map();           // session id -> expiry (ms)
let loginFails = 0, loginWindow = 0;  // crude global brute-force throttle
const blocked = new Set();            // share ids that may no longer be hosted
const reports = [];                   // recent reports, newest last (in memory + journal)
const MAX_REPORTS = 300;

function addReport(id, reason, site) {
    const r = { at: new Date().toISOString(), id, reason: String(reason || '').slice(0, 300), site };
    reports.push(r);
    if (reports.length > MAX_REPORTS) reports.shift();
    const live = hosts.has(id);
    console.log(`REPORT ${id} live=${live ? 'yes' : 'no'} site=${site} reason=${JSON.stringify(r.reason)}`);
}

function killShare(id, block) {
    if (block) blocked.add(id);
    const hostSockId = hosts.get(id);
    hosts.delete(id);
    io.to(viewerRoom(id)).emit('ended');
    shareEnded(id, 'killed');
    if (hostSockId) {
        const hs = io.sockets.sockets.get(hostSockId);
        if (hs) hs.disconnect(true);
    }
    console.log(`KILL ${id} block=${block ? 'yes' : 'no'} host-was-online=${hostSockId ? 'yes' : 'no'}`);
    return { ok: true, id, blocked: !!block, hostWasOnline: !!hostSockId };
}

function safeEq(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function parseCookies(req) {
    const out = {};
    (req.headers.cookie || '').split(';').forEach((p) => {
        const i = p.indexOf('=');
        if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
    });
    return out;
}

function newSession() {
    const sid = crypto.randomBytes(18).toString('hex');
    sessions.set(sid, Date.now() + SESSION_MS);
    return sid;
}

function sessionValid(sid) {
    const exp = sessions.get(sid);
    if (!exp) return false;
    if (Date.now() > exp) { sessions.delete(sid); return false; }
    return true;
}

function loginThrottled() {
    const now = Date.now();
    if (now > loginWindow) { loginWindow = now + 5 * 60 * 1000; loginFails = 0; }
    return loginFails >= 10;
}

// authorized by either the bearer token (curl/ssh) or a valid panel session cookie
function adminOk(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (m && ADMIN_TOKEN && safeEq(m[1], ADMIN_TOKEN)) return true;
    const sid = parseCookies(req).sid;
    return !!sid && sessionValid(sid);
}

function readJson(req, cb) {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => { try { cb(JSON.parse(body || '{}')); } catch (e) { cb(null); } });
    req.on('error', () => cb(null));
}

function activeShares() {
    return Array.from(shares.entries()).map(([id, s]) => ({
        id, site: s.site, viewers: s.viewers.size, peak: s.peak,
        liveSecs: secs(Date.now() - s.start), hostOnline: hosts.has(id), reconnects: s.reconnects,
    }));
}

const STATIC_DIR = path.join(__dirname, 'static');
const files = {
    '/': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
    '/index.html': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
    '/js/bundle.js': ['js/bundle.js', 'application/javascript; charset=utf-8', 'no-cache'],
    '/favicon.ico': ['favicon.ico', 'image/x-icon', 'public, max-age=86400'],
    '/favicon-16x16.png': ['favicon-16x16.png', 'image/png', 'public, max-age=86400'],
    '/favicon-32x32.png': ['favicon-32x32.png', 'image/png', 'public, max-age=86400'],
    '/googlede2e04e48fb7a779.html': ['googlede2e04e48fb7a779.html', 'text/html; charset=utf-8', 'no-cache'],
};

function handler(req, res) {
    const url = req.url.split('?')[0];
    if (url === '/ice' && req.method === 'GET') {
        return turn.getIceServers().then((iceServers) => {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ iceServers }));
        });
    }
    if (url === '/turn-status' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(turn.status()));
    }
    // moderation panel + API
    if (url === '/admin' || url.startsWith('/admin/')) {
        const sendJson = (code, obj, headers) => {
            res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, headers || {}));
            res.end(JSON.stringify(obj));
        };
        // the panel page itself is served to everyone (it shows a login form); it is unlinked and noindex
        if ((url === '/admin' || url === '/admin/') && (req.method === 'GET' || req.method === 'HEAD')) {
            return fs.readFile(path.join(STATIC_DIR, 'admin.html'), (err, data) => {
                if (err) { res.writeHead(500); return res.end('Error'); }
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
                res.end(req.method === 'HEAD' ? undefined : data);
            });
        }
        if (url === '/admin/login' && req.method === 'POST') {
            if (loginThrottled()) return sendJson(429, { error: 'Too many attempts, wait a few minutes' });
            return readJson(req, (b) => {
                if (!ADMIN_PASSWORD) return sendJson(503, { error: 'Panel not configured (set SCREENSHARE_ADMIN_PASSWORD)' });
                if (!b || !safeEq(b.password || '', ADMIN_PASSWORD)) { loginFails++; return sendJson(401, { error: 'Wrong password' }); }
                const sid = newSession();
                sendJson(200, { ok: true }, { 'Set-Cookie': `sid=${sid}; HttpOnly; Secure; SameSite=Strict; Path=/admin; Max-Age=${SESSION_MS / 1000}` });
            });
        }
        if (url === '/admin/logout' && req.method === 'POST') {
            const sid = parseCookies(req).sid;
            if (sid) sessions.delete(sid);
            return sendJson(200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; Secure; SameSite=Strict; Path=/admin; Max-Age=0' });
        }
        // everything below changes or reveals state and needs auth
        if (!adminOk(req)) return sendJson(401, { error: 'unauthorized' });
        if (url === '/admin/shares' && req.method === 'GET') return sendJson(200, { shares: activeShares(), blocked: Array.from(blocked) });
        if (url === '/admin/reports' && req.method === 'GET') return sendJson(200, { reports });
        if (url === '/admin/kill' && req.method === 'POST') {
            return readJson(req, (b) => {
                if (!b || !validId(b.id)) return sendJson(400, { error: 'bad id' });
                sendJson(200, killShare(b.id, b.block !== false));
            });
        }
        if (url === '/admin/unblock' && req.method === 'POST') {
            return readJson(req, (b) => {
                if (!b || !validId(b.id)) return sendJson(400, { error: 'bad id' });
                sendJson(200, { ok: true, id: b.id, removed: blocked.delete(b.id) });
            });
        }
        return sendJson(404, { error: 'not found' });
    }
    const entry = files[url];
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
        res.writeHead(404);
        return res.end();
    }
    fs.readFile(path.join(STATIC_DIR, entry[0]), (err, data) => {
        if (err) {
            res.writeHead(500);
            return res.end('Error loading ' + entry[0]);
        }
        res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': entry[2] });
        res.end(req.method === 'HEAD' ? undefined : data);
    });
}

const server = http.createServer(handler);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

const hosts = new Map(); // shareId -> host socket id
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(id);
const viewerRoom = (id) => 'v:' + id;

// Session stats, logged to the journal (no IPs): one `share-end` line per share and one `viewer-left`
// line per viewer. A host that drops its connection gets RECONNECT_GRACE_MS to come back
// with the same share id before the share counts as ended.
const RECONNECT_GRACE_MS = 2 * 60 * 1000;
const STATS_EVERY_MS = 60 * 60 * 1000; // hourly rollup of what's active + totals
const shares = new Map(); // shareId -> { start, viewers: Set, peak, reconnects, timer, site }
const secs = (ms) => Math.round(ms / 1000);
const viewerCount = (id) => (io.sockets.adapter.rooms.get(viewerRoom(id)) || new Set()).size;

// the site a socket connected from: the host of its Origin (or Referer) header, nothing else.
// No IP, no path, no query. '-' when the browser sent neither.
function siteOf(socket) {
    const h = socket.handshake.headers || {};
    const raw = h.origin || h.referer || '';
    try { return new URL(raw).host || '-'; } catch (e) { return '-'; }
}

// totals since the process started, for the hourly summary
const totals = { shares: 0, viewers: 0, shareSecs: 0, viewerSecs: 0 };

function shareStarted(id, site) {
    const s = shares.get(id);
    if (s) {
        clearTimeout(s.timer);
        s.timer = null;
        s.reconnects++;
        return;
    }
    shares.set(id, { start: Date.now(), viewers: new Set(), peak: 0, reconnects: 0, timer: null, site });
    totals.shares++;
}

function shareEnded(id, reason) {
    const s = shares.get(id);
    if (!s) return;
    clearTimeout(s.timer);
    shares.delete(id);
    // the grace period is not part of the share
    const end = reason === 'host-gone' ? Date.now() - RECONNECT_GRACE_MS : Date.now();
    const dur = secs(end - s.start);
    totals.shareSecs += dur;
    console.log(`share-end ${id} dur=${dur}s reason=${reason} viewers=${s.viewers.size} peak=${s.peak} reconnects=${s.reconnects} site=${s.site}`);
}

function viewerJoined(id, viewerId) {
    const s = shares.get(id);
    if (!s) return;
    s.viewers.add(viewerId);
    s.peak = Math.max(s.peak, viewerCount(id));
}

function logStats() {
    let activeViewers = 0;
    for (const s of shares.values()) activeViewers += s.viewers.size;
    console.log(`stats active-shares=${shares.size} active-viewers=${activeViewers} total-shares=${totals.shares} total-viewers=${totals.viewers} share-min=${Math.round(totals.shareSecs / 60)} view-min=${Math.round(totals.viewerSecs / 60)}`);
}

io.on('connection', (socket) => {
    let role = null;
    let shareId = null;

    // host starts (or resumes after a reconnect) a share
    socket.on('host', (id, cb) => {
        if (!validId(id) || typeof cb !== 'function') return;
        if (blocked.has(id)) return cb({ error: 'blocked' });
        const current = hosts.get(id);
        if (current && current !== socket.id && io.sockets.sockets.has(current)) return cb({ error: 'taken' });
        role = 'host';
        shareId = id;
        hosts.set(id, socket.id);
        shareStarted(id, siteOf(socket));
        for (const v of io.sockets.adapter.rooms.get(viewerRoom(id)) || []) viewerJoined(id, v);
        const viewers = Array.from(io.sockets.adapter.rooms.get(viewerRoom(id)) || []);
        console.log('host', id, socket.id, 'viewers waiting:', viewers.length);
        cb({ ok: true, viewers });
    });

    socket.on('unhost', () => {
        if (role !== 'host' || hosts.get(shareId) !== socket.id) return;
        hosts.delete(shareId);
        io.to(viewerRoom(shareId)).emit('ended');
        shareEnded(shareId, 'stopped');
        role = shareId = null;
    });

    socket.on('watch', (id, cb) => {
        if (!validId(id) || typeof cb !== 'function') return;
        role = 'viewer';
        shareId = id;
        socket.join(viewerRoom(id));
        socket.data.watchStart = Date.now();
        socket.data.wasLive = hosts.has(id);
        socket.data.site = siteOf(socket);
        totals.viewers++;
        const host = hosts.get(id);
        if (host) {
            io.to(host).emit('viewer', socket.id);
            viewerJoined(id, socket.id);
        }
        cb({ live: !!host });
    });

    // a viewer flags the current share (id + optional reason only, no video)
    socket.on('report', (reason, cb) => {
        if (!shareId) return;
        const now = Date.now();
        if (now - (socket.data.lastReport || 0) < 30000) { if (typeof cb === 'function') cb({ ok: true }); return; }
        socket.data.lastReport = now;
        addReport(shareId, reason, siteOf(socket));
        if (typeof cb === 'function') cb({ ok: true });
    });

    // a connected peer reports whether its media path is direct or via the TURN relay (no addresses)
    socket.on('conntype', (m) => {
        if (!m || !shareId) return;
        const path = m.path === 'relay' ? 'relay' : 'direct';
        const roleTag = m.role === 'host' ? 'host' : 'viewer';
        const detail = typeof m.detail === 'string' ? m.detail.slice(0, 24) : '';
        console.log(`conntype ${shareId} path=${path} role=${roleTag} pair=${detail}`);
    });

    // relay WebRTC signalling only between a share's host and its viewers
    socket.on('signal', (msg) => {
        if (!msg || typeof msg.to !== 'string' || !shareId) return;
        let allowed = false;
        if (role === 'host') {
            const target = io.sockets.sockets.get(msg.to);
            allowed = !!target && target.rooms.has(viewerRoom(shareId));
        } else if (role === 'viewer') {
            allowed = hosts.get(shareId) === msg.to;
        }
        if (allowed) io.to(msg.to).emit('signal', { from: socket.id, data: msg.data });
    });

    socket.on('disconnect', () => {
        if (role === 'host' && hosts.get(shareId) === socket.id) {
            hosts.delete(shareId);
            io.to(viewerRoom(shareId)).emit('host-offline');
            const s = shares.get(shareId);
            if (s) {
                const id = shareId;
                s.timer = setTimeout(() => shareEnded(id, 'host-gone'), RECONNECT_GRACE_MS);
            }
        } else if (role === 'viewer') {
            const host = hosts.get(shareId);
            if (host) io.to(host).emit('viewer-left', socket.id);
            const stayed = secs(Date.now() - socket.data.watchStart);
            totals.viewerSecs += stayed;
            console.log(`viewer-left ${shareId} stayed=${stayed}s live-at-join=${socket.data.wasLive ? 'yes' : 'no'} live-now=${host ? 'yes' : 'no'} site=${socket.data.site}`);
        }
    });
});

const statsTimer = setInterval(logStats, STATS_EVERY_MS);
statsTimer.unref();

// log the shares that are still running when the service stops (deploys, reboots)
function shutdown() {
    clearInterval(statsTimer);
    for (const id of Array.from(shares.keys())) shareEnded(id, 'server-stop');
    logStats();
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

turn.start();
server.listen(PORT, HOST, () => console.log(`screenshare listening on ${HOST}:${PORT}`));
