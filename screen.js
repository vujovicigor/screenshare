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

const PORT = parseInt(process.env.PORT || '3300', 10);
const HOST = process.env.HOST || '127.0.0.1';
const turn = require('./turn');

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
const shares = new Map(); // shareId -> { start, viewers: Set, peak, reconnects, timer }
const secs = (ms) => Math.round(ms / 1000);
const viewerCount = (id) => (io.sockets.adapter.rooms.get(viewerRoom(id)) || new Set()).size;

function shareStarted(id) {
    const s = shares.get(id);
    if (s) {
        clearTimeout(s.timer);
        s.timer = null;
        s.reconnects++;
        return;
    }
    shares.set(id, { start: Date.now(), viewers: new Set(), peak: 0, reconnects: 0, timer: null });
}

function shareEnded(id, reason) {
    const s = shares.get(id);
    if (!s) return;
    clearTimeout(s.timer);
    shares.delete(id);
    // the grace period is not part of the share
    const end = reason === 'host-gone' ? Date.now() - RECONNECT_GRACE_MS : Date.now();
    console.log(`share-end ${id} dur=${secs(end - s.start)}s reason=${reason} viewers=${s.viewers.size} peak=${s.peak} reconnects=${s.reconnects}`);
}

function viewerJoined(id, viewerId) {
    const s = shares.get(id);
    if (!s) return;
    s.viewers.add(viewerId);
    s.peak = Math.max(s.peak, viewerCount(id));
}

io.on('connection', (socket) => {
    let role = null;
    let shareId = null;

    // host starts (or resumes after a reconnect) a share
    socket.on('host', (id, cb) => {
        if (!validId(id) || typeof cb !== 'function') return;
        const current = hosts.get(id);
        if (current && current !== socket.id && io.sockets.sockets.has(current)) return cb({ error: 'taken' });
        role = 'host';
        shareId = id;
        hosts.set(id, socket.id);
        shareStarted(id);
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
        const host = hosts.get(id);
        if (host) {
            io.to(host).emit('viewer', socket.id);
            viewerJoined(id, socket.id);
        }
        cb({ live: !!host });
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
            console.log(`viewer-left ${shareId} stayed=${secs(Date.now() - socket.data.watchStart)}s live-at-join=${socket.data.wasLive ? 'yes' : 'no'} live-now=${host ? 'yes' : 'no'}`);
        }
    });
});

// log the shares that are still running when the service stops (deploys, reboots)
function shutdown() {
    for (const id of Array.from(shares.keys())) shareEnded(id, 'server-stop');
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

turn.start();
server.listen(PORT, HOST, () => console.log(`screenshare listening on ${HOST}:${PORT}`));
