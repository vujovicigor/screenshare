'use strict';
// Cloudflare Realtime TURN credentials with a monthly usage guard.
//
// Cloudflare gives 1,000 GB of TURN/SFU egress per month for free (shared by every TURN key and
// the SFU on the account), then charges per GB. This module hands out TURN credentials only while
// this month's egress (read from Cloudflare's GraphQL analytics) is below TURN_MONTHLY_LIMIT_GB.
// Over the limit, or when usage can't be verified, browsers get STUN only and the credential
// already handed out is revoked, so running sessions stop relaying too.
//
// Env:
//   CF_TURN_KEY_ID, CF_TURN_API_TOKEN   TURN key (dashboard: Realtime -> TURN Server)
//   CF_ACCOUNT_ID                       account id (dashboard URL / account home)
//   CF_ANALYTICS_TOKEN                  API token with Account > Account Analytics > Read
//   TURN_MONTHLY_LIMIT_GB               cut-off, default 900 (leaves a margin under the free 1,000 GB)

const KEY_ID = process.env.CF_TURN_KEY_ID || '';
const KEY_TOKEN = process.env.CF_TURN_API_TOKEN || '';
const ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '';
const ANALYTICS_TOKEN = process.env.CF_ANALYTICS_TOKEN || '';
const LIMIT_GB = parseFloat(process.env.TURN_MONTHLY_LIMIT_GB || '900');

const GB = 1e9; // Cloudflare bills decimal GB
const TTL = 6 * 3600; // credential lifetime (seconds)
const CHECK_EVERY = 10 * 60e3; // usage poll interval
const STALE_AFTER = 60 * 60e3; // no successful usage check for this long -> TURN off

const STUN_ONLY = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

const state = {
    configured: !!(KEY_ID && KEY_TOKEN),
    guarded: !!(ACCOUNT_ID && ANALYTICS_TOKEN),
    usedBytes: null,
    checkedAt: 0,
    lastError: null,
    blockedReason: null,
};
let cred = null; // newest credential: { servers, username, expires }
let issued = []; // every credential that may still be valid (all get revoked when TURN is switched off)
let credInflight = null;

function log(...a) { console.log('[turn]', ...a); }

function monthRange() {
    const now = new Date();
    const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const d = (x) => x.toISOString().slice(0, 10);
    return { from: d(first), to: d(now) };
}

async function checkUsage() {
    if (!state.configured || !state.guarded) return;
    const { from, to } = monthRange();
    // values are generated here (dates) or validated (account id), so they're inlined safely
    if (!/^[0-9a-f]{32}$/i.test(ACCOUNT_ID)) { state.lastError = 'CF_ACCOUNT_ID looks wrong'; return evaluate(); }
    const query = `{ viewer { accounts(filter: { accountTag: "${ACCOUNT_ID}" }) {
        callsTurnUsageAdaptiveGroups(limit: 10000, filter: { date_geq: "${from}", date_leq: "${to}" }) { sum { egressBytes } }
    } } }`;
    try {
        const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query }),
            signal: AbortSignal.timeout(15000),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || (body.errors && body.errors.length)) {
            throw new Error('HTTP ' + res.status + ' ' + JSON.stringify(body.errors || body).slice(0, 300));
        }
        const accounts = (body.data && body.data.viewer && body.data.viewer.accounts) || [];
        if (!accounts.length) throw new Error('account not found or token lacks Account Analytics permission');
        const groups = accounts[0].callsTurnUsageAdaptiveGroups || [];
        state.usedBytes = groups.reduce((s, g) => s + ((g.sum && g.sum.egressBytes) || 0), 0);
        state.checkedAt = Date.now();
        state.lastError = null;
    } catch (e) {
        state.lastError = e.message;
        log('usage check failed:', e.message);
    }
    evaluate();
}

// decide whether TURN may be used; revoke the live credential when it may not
function evaluate() {
    let reason = null;
    if (!state.configured) reason = 'TURN key not configured';
    else if (!state.guarded) reason = 'usage guard not configured (CF_ACCOUNT_ID / CF_ANALYTICS_TOKEN)';
    else if (!state.checkedAt || Date.now() - state.checkedAt > STALE_AFTER) reason = 'usage unknown: ' + (state.lastError || 'not checked yet');
    else if (state.usedBytes >= LIMIT_GB * GB) reason = `monthly limit reached (${(state.usedBytes / GB).toFixed(1)} of ${LIMIT_GB} GB)`;

    if (reason !== state.blockedReason) log(reason ? 'TURN OFF: ' + reason : `TURN ON (${(state.usedBytes / GB).toFixed(2)} of ${LIMIT_GB} GB used this month)`);
    state.blockedReason = reason;
    if (reason && issued.length) {
        const all = issued;
        issued = [];
        cred = null;
        all.forEach(revoke);
    }
}

async function revoke(c) {
    if (!c.username) return;
    try {
        const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(KEY_ID)}/credentials/${encodeURIComponent(c.username)}/revoke`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${KEY_TOKEN}` },
            signal: AbortSignal.timeout(10000),
        });
        log('revoked credential', c.username.slice(0, 8) + '…', 'HTTP', res.status);
    } catch (e) {
        log('revoke failed:', e.message);
    }
}

async function newCredential() {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(KEY_ID)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${KEY_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: TTL }),
        signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error('generate credentials HTTP ' + res.status);
    const body = await res.json();
    let servers = Array.isArray(body.iceServers) ? body.iceServers : [body.iceServers];
    // browsers block port 53
    servers = servers.map((s) => Object.assign({}, s, { urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }))
        .filter((s) => s.urls.length);
    const withUser = servers.find((s) => s.username);
    return { servers, username: withUser && withUser.username, expires: Date.now() + TTL * 1000 };
}

// ICE servers for a browser that is about to connect
async function getIceServers() {
    if (state.blockedReason) return STUN_ONLY;
    // reuse one credential for everyone until an hour before it expires
    if (cred && Date.now() < cred.expires - 3600e3) return cred.servers;
    if (!credInflight) {
        credInflight = newCredential()
            .then((c) => {
                issued = issued.filter((x) => x.expires > Date.now()).concat(c);
                cred = c;
            })
            .catch((e) => log('credentials failed:', e.message))
            .finally(() => { credInflight = null; });
    }
    await credInflight;
    if (state.blockedReason || !cred) return STUN_ONLY;
    return cred.servers;
}

function status() {
    return {
        turn: !state.blockedReason,
        reason: state.blockedReason,
        usedGB: state.usedBytes == null ? null : +(state.usedBytes / GB).toFixed(3),
        limitGB: LIMIT_GB,
        checkedAt: state.checkedAt ? new Date(state.checkedAt).toISOString() : null,
    };
}

function start() {
    evaluate();
    checkUsage();
    setInterval(checkUsage, CHECK_EVERY).unref();
    setInterval(evaluate, 60e3).unref(); // catches stale usage data between checks
}

module.exports = { start, getIceServers, status, STUN_ONLY };
