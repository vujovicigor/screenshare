const Ractive = require('ractive').default || require('ractive');
const Peer = require('simple-peer');
const QRCode = require('qrcode');
const { io } = require('socket.io-client');

Ractive.DEBUG = false;

const params = new URLSearchParams(location.search);
const watchId = params.get('id');
const canShare = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);

let iceServers = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const iceReady = fetch('/ice').then((r) => r.json()).then((d) => { if (d.iceServers) iceServers = d.iceServers; }).catch(() => {});

const socket = io();
const peers = {}; // remote socket id -> Peer

const App = Ractive.extend({
    template: require('./root.html'),
    start() { startSharing(); },
    stop() { stopSharing(); },
    copyLink() {
        navigator.clipboard.writeText(this.get('link')).then(() => this.flash('Link copied'), () => this.flash('Could not copy'));
    },
    fullscreen() {
        const el = document.querySelector('.stage');
        if (document.fullscreenElement) document.exitFullscreen();
        else if (el.requestFullscreen) el.requestFullscreen();
        else { const v = document.querySelector('video'); if (v && v.webkitEnterFullscreen) v.webkitEnterFullscreen(); }
    },
    report() {
        const reason = prompt('Report this screen share to the site operator?\n\nAdd a short note (optional), then OK:');
        if (reason === null) return; // cancelled
        socket.emit('report', reason, () => {});
        this.flash('Reported. Thank you.');
    },
    unmute() {
        const v = document.querySelector('video');
        v.muted = false;
        v.play().catch(() => {});
        this.set('muted', false);
    },
    flash(msg) {
        this.set('toast', msg);
        clearTimeout(this._t);
        this._t = setTimeout(() => this.set('toast', ''), 2200);
    },
});

const ui = new App({
    target: 'body',
    data: {
        mode: watchId ? 'viewer' : 'host',
        canShare,
        host: location.host,
        // host
        hostState: 'idle', // idle | starting | live
        audio: false,
        link: '',
        viewers: 0,
        // viewer
        viewState: 'connecting', // connecting | waiting | playing | ended | offline
        hasAudio: false,
        muted: true,
        toast: '',
    },
});

// ---------------------------------------------------------------- host
let stream = null;
let shareId = null;

function randomId() {
    const a = new Uint8Array(9);
    crypto.getRandomValues(a);
    return btoa(String.fromCharCode.apply(null, a)).replace(/\+/g, '-').replace(/\//g, '_');
}

async function startSharing() {
    if (ui.get('hostState') !== 'idle') return;
    ui.set('hostState', 'starting');
    try {
        stream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: { ideal: 30 } },
            audio: ui.get('audio'),
        });
    } catch (e) {
        ui.set('hostState', 'idle');
        if (e.name !== 'NotAllowedError') ui.flash('Could not capture the screen: ' + e.message);
        return;
    }
    await iceReady;
    // the browser's own "Stop sharing" button ends the video track
    const track = stream.getVideoTracks()[0];
    if ('contentHint' in track) track.contentHint = 'detail'; // keep text sharp rather than smooth motion
    track.addEventListener('ended', stopSharing);
    shareId = randomId();
    const link = location.origin + '/?id=' + shareId;
    ui.set({ hostState: 'live', link, viewers: 0 });
    const preview = document.querySelector('video.preview');
    preview.srcObject = stream;
    preview.play().catch(() => {});
    QRCode.toCanvas(document.querySelector('canvas.qr'), link, { width: 168, margin: 1 }).catch(() => {});
    registerHost();
}

function registerHost() {
    if (!shareId) return;
    socket.emit('host', shareId, (res) => {
        if (res.error === 'blocked') { stopSharing(); return ui.flash('This share has been stopped by the site operator.'); }
        if (res.error) return ui.flash('Share id clash, please restart sharing');
        res.viewers.forEach(connectViewer);
    });
}

function connectViewer(viewerId) {
    if (!stream || peers[viewerId]) return;
    const p = new Peer({ initiator: true, trickle: true, stream, config: { iceServers } });
    peers[viewerId] = p;
    p.on('signal', (data) => socket.emit('signal', { to: viewerId, data }));
    p.on('connect', () => { countViewers(); reportConnType(p, 'host'); });
    p.on('close', () => dropPeer(viewerId));
    p.on('error', (e) => { console.warn('peer', viewerId, e.code || e.message); dropPeer(viewerId); });
}

function dropPeer(id) {
    const p = peers[id];
    if (!p) return;
    delete peers[id];
    p.destroy();
    countViewers();
}

function countViewers() {
    ui.set('viewers', Object.values(peers).filter((p) => p.connected).length);
}

function stopSharing() {
    if (!stream) return;
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
    shareId = null;
    socket.emit('unhost');
    Object.keys(peers).forEach(dropPeer);
    ui.set({ hostState: 'idle', link: '', viewers: 0 });
}

socket.on('viewer', connectViewer);
socket.on('viewer-left', dropPeer);

// After a peer connects, read which ICE candidate pair actually carried the media and tell the
// server whether it went direct or through the TURN relay. No addresses are sent, only the type.
async function reportConnType(peer, role) {
    try {
        const pc = peer && peer._pc;
        if (!pc || !pc.getStats) return;
        const stats = await pc.getStats();
        let pair = null;
        stats.forEach((r) => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r; });
        if (!pair) {
            let sel = null;
            stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) sel = r.selectedCandidatePairId; });
            if (sel) pair = stats.get(sel);
        }
        if (!pair) return;
        const lc = stats.get(pair.localCandidateId);
        const rc = stats.get(pair.remoteCandidateId);
        const lt = lc && lc.candidateType, rt = rc && rc.candidateType;
        const relay = lt === 'relay' || rt === 'relay';
        socket.emit('conntype', { role, path: relay ? 'relay' : 'direct', detail: (lt || '?') + '/' + (rt || '?') });
    } catch (e) { /* stats unsupported — skip */ }
}

// ---------------------------------------------------------------- viewer
let hostPeer = null;
let hostPeerFrom = null;

function watch() {
    if (hostPeer && hostPeer.connected) return; // still streaming p2p, signalling blip only
    socket.emit('watch', watchId, (res) => {
        if (!res.live && ui.get('viewState') !== 'playing') ui.set('viewState', 'waiting');
    });
}

function onViewerSignal(msg) {
    // a (re)connecting host always starts a new peer from a new socket id
    if (!hostPeer || hostPeerFrom !== msg.from) {
        if (hostPeer) hostPeer.destroy();
        hostPeerFrom = msg.from;
        const p = new Peer({ initiator: false, trickle: true, config: { iceServers } });
        hostPeer = p;
        ui.set('viewState', 'connecting');
        p.on('signal', (data) => socket.emit('signal', { to: msg.from, data }));
        p.on('connect', () => reportConnType(p, 'viewer'));
        p.on('stream', (remote) => {
            const v = document.querySelector('video.remote');
            v.srcObject = remote;
            v.muted = true; // autoplay with sound is blocked; offer an unmute button
            v.play().catch(() => {});
            ui.set({ viewState: 'playing', hasAudio: remote.getAudioTracks().length > 0, muted: true });
        });
        p.on('close', () => { if (hostPeer === p) { hostPeer = null; ui.set('viewState', 'ended'); } });
        p.on('error', (e) => console.warn('peer', e.code || e.message));
    }
    hostPeer.signal(msg.data);
}

socket.on('ended', () => {
    if (hostPeer) { hostPeer.destroy(); hostPeer = null; }
    ui.set('viewState', 'ended');
});
socket.on('host-offline', () => {
    if (!hostPeer || !hostPeer.connected) ui.set('viewState', 'waiting');
});

// ---------------------------------------------------------------- shared
socket.on('signal', (msg) => {
    if (watchId) onViewerSignal(msg);
    else if (peers[msg.from]) peers[msg.from].signal(msg.data);
});

socket.on('connect', () => {
    if (watchId) iceReady.then(watch);
    else registerHost();
});
socket.on('disconnect', () => {
    if (watchId && (!hostPeer || !hostPeer.connected)) ui.set('viewState', 'offline');
});

// animated TV-noise while waiting
(function noise() {
    let raf = null;
    function frame() {
        const c = document.querySelector('canvas.noise');
        if (c) {
            const ctx = c.getContext('2d');
            const img = ctx.createImageData(c.width, c.height);
            const buf = new Uint32Array(img.data.buffer);
            for (let i = 0; i < buf.length; i++) buf[i] = ((255 * Math.random()) | 0) << 24;
            ctx.putImageData(img, 0, 0);
        }
        raf = setTimeout(() => requestAnimationFrame(frame), 50);
    }
    if (watchId) frame();
})();
