"use strict";

// TizenTube Standalone service (hardened for Samsung S90F / Tizen 10)

const express = require('express');
const app = express();
const dns = require('dns');
const http = require('http');
const https = require('https');
const fetch = require('node-fetch');
const cobaltSetup = require('./utils/cobaltSetup.js');
const startMitmServer = require('./utils/cobaltProxyServer.js');
const URL = require('url');
const path = require('path');
const injector = require('./utils/injector.js');
const runtimeConfig = require('./utils/runtimeConfig.js');
const netAddr = require('./utils/networkAddress.js');
const bootPage = require('./utils/bootPage.js');
const reverseRewrites = require('./utils/reverseRewrites.js');

try {
    if (typeof dns.setDefaultResultOrder === 'function') {
        dns.setDefaultResultOrder('ipv4first');
    }
} catch (e) {
    // Ignore on older Node versions
}

// Keep-Alive agents without idle socket timeouts so paused SABR/media streams are never cut
const AGENT_OPTIONS = { keepAlive: true, keepAliveMsecs: 15000, maxSockets: 64 };
const httpsAgent = new https.Agent(AGENT_OPTIONS);
const httpAgent = new http.Agent(AGENT_OPTIONS);

function agentForUrl(targetUrl) {
    return String(targetUrl).indexOf('https:') === 0 ? httpsAgent : httpAgent;
}

function dropPooledSockets() {
    try { httpsAgent.destroy(); } catch (e) {}
    try { httpAgent.destroy(); } catch (e) {}
}

const PORT = runtimeConfig.reversePort;
const startedAt = Date.now();
const serviceStats = {
    bootPageWrites: 0,
    lastBootWrite: null,
    lastBootBytes: 0,
    lastKnownLanIps: [],
    prepareCount: 0,
    lastPrepareAt: null,
    addressChanges: 0,
    reverseRequests: 0,
    blockedClients: 0,
    blockedUpstreamHosts: 0,
    mediaRequests: 0,
    mediaProtection: [],
    pageLogs: [],
    recentRequests: []
};

function recordRevReq(method, reqPath, status, detail, rangeHdr, contentRangeHdr) {
    const entry = {
        ts: new Date().toISOString(),
        method: method,
        path: String(reqPath || '').split('?')[0].slice(0, 100),
        status: status,
        detail: detail || ''
    };
    if (rangeHdr) entry.range = String(rangeHdr).slice(0, 48);
    if (contentRangeHdr) entry.contentRange = String(contentRangeHdr).slice(0, 48);
    serviceStats.recentRequests.push(entry);
    if (serviceStats.recentRequests.length > 60) {
        serviceStats.recentRequests.shift();
    }
}

function recordPageLog(line) {
    serviceStats.pageLogs.push({
        ts: new Date().toISOString(),
        msg: String(line || '').slice(0, 300)
    });
    if (serviceStats.pageLogs.length > 40) {
        serviceStats.pageLogs.shift();
    }
}

// Observe googlevideo UMP STREAM_PROTECTION_STATUS (part 58, field 1 varint: 1=ok, 2=pending, 3=required)
const PROTECTION_LABELS = { 1: 'ok', 2: 'pending', 3: 'required (attestation refused)' };
function watchMediaProtection(targetUrl, bodyStream) {
    if (!bodyStream || String(targetUrl).indexOf('/videoplayback') === -1) return;
    bodyStream.once('data', function (chunk) {
        if (!chunk || chunk.length < 4) return;
        if (chunk[0] === 58 && chunk[1] < 128 && chunk[2] === 0x08) {
            const code = chunk[3];
            const itagMatch = /[?&]itag=(\d+)/.exec(targetUrl);
            const label = (itagMatch ? ('itag ' + itagMatch[1]) : 'SABR') + ': ' + (PROTECTION_LABELS[code] || ('code ' + code));
            serviceStats.mediaProtection.push({ ts: new Date().toISOString(), status: label });
            if (serviceStats.mediaProtection.length > 20) serviceStats.mediaProtection.shift();
        }
    });
}

// Cobalt-proven wide CSP applied to EVERY response (including 302 redirects)
const COBALT_REVERSE_CSP = [
    "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'",
    "img-src * data: blob:",
    "media-src * data: blob:",
    "script-src * data: blob: 'unsafe-inline' 'unsafe-eval'",
    "style-src * data: blob: 'unsafe-inline'",
    "connect-src *",
    "font-src * data:"
].join('; ');

const ALLOWED_BYPASS_SUFFIXES = [
    '.youtube.com',
    '.googlevideo.com',
    '.gstatic.com',
    '.ggpht.com',
    '.googleusercontent.com',
    '.googleapis.com',
    '.google.com'
];
const ALLOWED_BYPASS_EXACT = new Set([
    'youtube.com',
    'youtu.be',
    'cdn.jsdelivr.net',
    'sponsor.ajay.app',
    'dearrow-thumb.ajay.app'
]);

function isAllowedBypassHost(hostname) {
    if (!hostname) return false;
    const h = String(hostname).toLowerCase();
    if (ALLOWED_BYPASS_EXACT.has(h)) return true;
    for (let i = 0; i < ALLOWED_BYPASS_SUFFIXES.length; i++) {
        if (h.endsWith(ALLOWED_BYPASS_SUFFIXES[i])) return true;
    }
    return false;
}

function resolveRequestHost(req) {
    const rawHost = (req.headers && req.headers.host) ? String(req.headers.host).trim() : '';
    const hostname = rawHost.replace(/:\d+$/, '');
    let lanIps = netAddr.getLanIpv4Addresses(false);
    if (hostname && hostname !== 'localhost' && !netAddr.isLoopbackIp(hostname) && lanIps.indexOf(hostname) === -1) {
        // Re-read interfaces once in case DHCP just changed the TV address
        lanIps = netAddr.getLanIpv4Addresses(true);
    }
    if (hostname && (hostname === 'localhost' || netAddr.isLoopbackIp(hostname) || lanIps.indexOf(hostname) !== -1)) {
        return {
            host: hostname,
            hostPort: rawHost.indexOf(':') !== -1 ? rawHost : (hostname + ':' + PORT)
        };
    }
    const primary = netAddr.getPrimaryServiceAddress(true);
    return {
        host: primary,
        hostPort: primary + ':' + PORT
    };
}

// Credentialed requests (cookies / auth headers) are REJECTED by Cobalt when ACAO is '*'.
// Echo the exact Origin header and set Access-Control-Allow-Credentials: true whenever Origin is sent.
function applyCorsHeaders(req, res) {
    const asked = req.headers && req.headers.origin;
    res.setHeader('Access-Control-Allow-Origin', asked || '*');
    if (asked) {
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
    }
}

function refreshBootPage(forceFresh) {
    if (forceFresh) {
        netAddr.invalidateCache();
    }
    const freshLanIps = netAddr.getLanIpv4Addresses(true);
    const prevKey = serviceStats.lastKnownLanIps.join(',');
    const newKey = freshLanIps.join(',');
    let ipChanged = false;
    if (prevKey && newKey && prevKey !== newKey) {
        serviceStats.addressChanges += 1;
        ipChanged = true;
        dropPooledSockets();
    }
    serviceStats.lastKnownLanIps = freshLanIps.slice();
    const res = bootPage.writeBootPage({ lanIps: freshLanIps, port: PORT });
    if (res.ok) {
        serviceStats.bootPageWrites += 1;
        serviceStats.lastBootWrite = res.writtenAt || new Date().toISOString();
        serviceStats.lastBootBytes = res.bytes || 0;
    }
    return {
        ok: res.ok,
        error: res.error || null,
        ipChanged: ipChanged,
        lanIps: freshLanIps,
        primaryAddress: freshLanIps.length > 0 ? freshLanIps[0] : '127.0.0.1',
        bootPagePath: res.path || bootPage.getBootFilePath(),
        bootPageWrittenAt: serviceStats.lastBootWrite,
        bootPageBytes: serviceStats.lastBootBytes
    };
}

// Set Cobalt CSP and credential-safe CORS headers on EVERY response (including 302 redirects & preflights)
app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', COBALT_REVERSE_CSP);
    applyCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
        res.setHeader('Vary', 'Origin, Access-Control-Request-Headers');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, PATCH, DELETE');
        res.setHeader('Access-Control-Allow-Headers', (req.headers && req.headers['access-control-request-headers']) || '*');
        res.setHeader('Access-Control-Max-Age', '86400');
        return res.status(200).end();
    }
    next();
});

const USERSCRIPT_UPSTREAM_URL = 'https://cdn.jsdelivr.net/npm/@foxreis/tizentube/dist/userScript.js';
const USERSCRIPT_CACHE_TTL_MS = 10 * 60 * 1000;
const userScriptCache = { code: null, fetchedAt: 0 };

app.get('/__tizentube/userScript.js', (req, res) => {
    const remoteAddr = req.socket && req.socket.remoteAddress;
    if (runtimeConfig.strictClientLockdown && !netAddr.isLocalClient(remoteAddr)) {
        serviceStats.blockedClients += 1;
        return res.status(403).send('Forbidden');
    }
    const now = Date.now();
    if (userScriptCache.code && (now - userScriptCache.fetchedAt) < USERSCRIPT_CACHE_TTL_MS) {
        recordRevReq('GET', '/__tizentube/userScript.js', 200, 'application/javascript (cached)');
        res.setHeader('Cache-Control', 'no-store');
        return res.type('application/javascript').send(userScriptCache.code);
    }
    fetch(USERSCRIPT_UPSTREAM_URL + '?ver=' + now, { agent: httpsAgent })
        .then((upstreamRes) => {
            if (!upstreamRes.ok) throw new Error('HTTP ' + upstreamRes.status);
            return upstreamRes.text();
        })
        .then((code) => {
            userScriptCache.code = code;
            userScriptCache.fetchedAt = Date.now();
            recordRevReq('GET', '/__tizentube/userScript.js', 200, 'application/javascript (' + code.length + 'b)');
            res.setHeader('Cache-Control', 'no-store');
            res.type('application/javascript').send(code);
        })
        .catch((err) => {
            if (userScriptCache.code) {
                recordRevReq('GET', '/__tizentube/userScript.js', 200, 'application/javascript (stale-cache)');
                return res.type('application/javascript').send(userScriptCache.code);
            }
            const msg = err && err.message ? err.message : String(err);
            recordRevReq('GET', '/__tizentube/userScript.js', 502, msg.slice(0, 80));
            res.status(502).type('application/javascript').send('console.error("TizenTube userScript fetch failed: ' + msg.replace(/"/g, '\\"') + '");');
        });
});

app.post('/__tizentube/page-log', (req, res) => {
    const remoteAddr = req.socket && req.socket.remoteAddress;
    if (runtimeConfig.strictClientLockdown && !netAddr.isLocalClient(remoteAddr)) {
        serviceStats.blockedClients += 1;
        return res.status(403).end();
    }
    let body = '';
    req.on('data', (chunk) => {
        if (body.length < 512) body += chunk.toString('utf8');
    });
    req.on('end', () => {
        if (body) recordPageLog(body);
        res.status(204).end();
    });
});

app.get('/__tizentube/ping', (req, res) => {
    const remoteAddr = req.socket && req.socket.remoteAddress;
    const allowedRead = netAddr.isLocalClient(remoteAddr) ||
        (runtimeConfig.allowLanHealthRead && netAddr.isSameLanSubnet(remoteAddr));
    if (!allowedRead) {
        return res.status(403).send('Forbidden');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
        ok: true,
        service: 'tizentube-reverse-proxy',
        profile: runtimeConfig.profile,
        releaseTag: runtimeConfig.releaseTag || '2.1.1',
        pid: process.pid,
        node: process.version,
        reversePort: PORT,
        mitmPort: runtimeConfig.mitmPort,
        lanIps: netAddr.getLanIpv4Addresses(true),
        primaryAddress: netAddr.getPrimaryServiceAddress(false),
        clientIp: netAddr.normalizeIp(remoteAddr),
        clientIsLocalTv: netAddr.isLocalClient(remoteAddr),
        uptimeMs: Date.now() - startedAt,
        bootPageWrites: serviceStats.bootPageWrites,
        lastBootWrite: serviceStats.lastBootWrite,
        prepareCount: serviceStats.prepareCount,
        addressChanges: serviceStats.addressChanges,
        reverseRequests: serviceStats.reverseRequests,
        mediaRequests: serviceStats.mediaRequests
    });
});

// Called by Starter on EVERY launch (even when proxy is already running) to guarantee:
// 1) fresh os.networkInterfaces() read (zero stale cache),
// 2) unconditional atomic rewrite of boot.html with current live TV LAN IP,
// 3) strict TV-only client lockdown (external LAN clients receive 403).
function handlePrepare(req, res) {
    const remoteAddr = req.socket && req.socket.remoteAddress;
    if (runtimeConfig.strictClientLockdown && !netAddr.isLocalClient(remoteAddr)) {
        serviceStats.blockedClients += 1;
        return res.status(403).json({ ok: false, error: 'Prepare restricted to local TV only' });
    }
    const result = refreshBootPage(true);
    serviceStats.prepareCount += 1;
    serviceStats.lastPrepareAt = new Date().toISOString();
    res.setHeader('Cache-Control', 'no-store');
    if (!result.ok) {
        return res.status(500).json({
            ok: false,
            error: result.error || 'Failed to update boot.html',
            lanIps: result.lanIps,
            primaryAddress: result.primaryAddress
        });
    }
    return res.json({
        ok: true,
        ready: true,
        releaseTag: runtimeConfig.releaseTag || '2.1.1',
        pid: process.pid,
        reversePort: PORT,
        mitmPort: runtimeConfig.mitmPort,
        lanIps: result.lanIps,
        primaryAddress: result.primaryAddress,
        ipChanged: result.ipChanged,
        bootPagePath: result.bootPagePath,
        bootPageWrittenAt: result.bootPageWrittenAt,
        bootPageBytes: result.bootPageBytes,
        prepareCount: serviceStats.prepareCount,
        bootPageWrites: serviceStats.bootPageWrites,
        addressChanges: serviceStats.addressChanges
    });
}
app.get('/__tizentube/prepare', handlePrepare);
app.post('/__tizentube/prepare', handlePrepare);

app.get('/__tizentube/diag', (req, res) => {
    const remoteAddr = req.socket && req.socket.remoteAddress;
    const allowedRead = netAddr.isLocalClient(remoteAddr) ||
        (runtimeConfig.allowLanHealthRead && netAddr.isSameLanSubnet(remoteAddr));
    if (!allowedRead) {
        return res.status(403).send('Forbidden');
    }
    const snap = netAddr.getSnapshot(true);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
        ok: true,
        service: 'tizentube-reverse-proxy',
        profile: runtimeConfig.profile,
        pid: process.pid,
        node: process.version,
        reversePort: PORT,
        mitmPort: runtimeConfig.mitmPort,
        interfaces: snap.details,
        bootPagePath: bootPage.getBootFilePath(),
        stats: serviceStats
    });
});

app.get('/tizentube/getState', (req, res) => {
    const remoteAddr = req.socket && req.socket.remoteAddress;
    if (runtimeConfig.strictClientLockdown && !netAddr.isLocalClient(remoteAddr)) {
        serviceStats.blockedClients += 1;
        return res.status(403).send('Forbidden');
    }
    injector.canConnectToDaemon().then(r => {
        res.json(r);
    });
});

app.get('/tizentube/debugger', (req, res) => {
    const remoteAddr = req.socket && req.socket.remoteAddress;
    if (runtimeConfig.strictClientLockdown && !netAddr.isLocalClient(remoteAddr)) {
        serviceStats.blockedClients += 1;
        return res.status(403).send('Forbidden');
    }
    const args = req.originalUrl.split('?')[1] || '';
    const interval = setInterval(() => {
        tizen.application.getAppsContext((appsContext) => {
            const packageId = tizen.application.getAppInfo().packageId;
            const runningApp = appsContext.find(a => a.appId === `${packageId}.TizenTubeStandalone`);
            if (!runningApp) {
                injector.startDebugger(args);
                clearInterval(interval);
            }
        });
    }, 50);
    res.status(204).end();
});

app.all('*', (req, res) => {
    const remoteAddr = req.socket && req.socket.remoteAddress;
    if (runtimeConfig.strictClientLockdown && !netAddr.isLocalClient(remoteAddr)) {
        serviceStats.blockedClients += 1;
        return res.status(403).send('Proxy restricted to local TV only');
    }

    serviceStats.reverseRequests += 1;
    const isCorsBypass = req.path.indexOf('/cors-bypass/') === 0;
    const active = resolveRequestHost(req);
    const activeOrigin = `http://${active.hostPort}`;
    const activeHostOnly = active.host;

    // Suppress YouTube non-official-origin watermark on /tv (CSP header is already set by middleware)
    if (!isCorsBypass && req.path === '/tv' && req.url.indexOf('env_hideWatermark=') === -1) {
        const sep = req.url.indexOf('?') === -1 ? '?' : '&';
        return res.redirect(302, req.url + sep + 'env_hideWatermark=true');
    }

    let targetUrl;
    let targetHostname = 'www.youtube.com';
    if (isCorsBypass) {
        const rawTarget = req.url.substring('/cors-bypass/'.length);
        targetUrl = reverseRewrites.upgradeGoogleScheme(
            rawTarget.indexOf('http') === 0 ? rawTarget : `https://${rawTarget}`
        );
        try {
            const parsedBypass = URL.parse(targetUrl);
            targetHostname = (parsedBypass.hostname || '').toLowerCase();
            if (!isAllowedBypassHost(targetHostname)) {
                serviceStats.blockedUpstreamHosts += 1;
                return res.status(403).send('Upstream host not permitted');
            }
        } catch (e) {
            return res.status(400).send('Invalid bypass URL');
        }
    } else {
        targetUrl = `https://www.youtube.com${req.url}`;
    }

    if (targetHostname.indexOf('googlevideo.com') !== -1) {
        serviceStats.mediaRequests += 1;
    }

    const headers = {};
    for (const key in req.headers) {
        if (Object.prototype.hasOwnProperty.call(req.headers, key)) {
            if (key === 'proxy-connection') continue;
            if (key === 'cookie') {
                headers[key] = req.headers[key]
                    .replace(/__LocalSecure-/g, '__Secure-')
                    .replace(/__LocalHost-/g, '__Host-');
                continue;
            }
            headers[key] = req.headers[key];
        }
    }

    try {
        const parsedUrl = URL.parse(targetUrl);
        headers['host'] = parsedUrl.host;
    } catch (e) {
        headers['host'] = 'www.youtube.com';
    }

    headers['origin'] = 'https://www.youtube.com';
    if (headers['referer']) {
        headers['referer'] = 'https://www.youtube.com/tv';
    }
    headers['accept-encoding'] = 'gzip, deflate';

    res.on('error', () => {
        try { res.destroy(); } catch (e) {}
    });

    const hasBody = ['POST', 'PUT', 'PATCH'].indexOf(req.method) !== -1;
    const fetchOptions = {
        method: req.method,
        headers: headers,
        body: hasBody ? req : undefined,
        redirect: 'manual',
        agent: agentForUrl(targetUrl)
    };

    const reqRange = req.headers && req.headers.range;

    fetch(targetUrl, fetchOptions)
        .then((response) => {
            res.status(response.status);

            const skipHeaders = [
                'content-encoding',
                'content-length',
                'transfer-encoding',
                'content-security-policy',
                'content-security-policy-report-only',
                'alt-svc',
                'access-control-allow-origin',
                'access-control-allow-credentials'
            ];

            const headerKeys = response.headers.raw();
            for (const key in headerKeys) {
                if (!Object.prototype.hasOwnProperty.call(headerKeys, key)) continue;
                const lowerKey = key.toLowerCase();
                if (skipHeaders.indexOf(lowerKey) !== -1) continue;

                const value = response.headers.get(key);
                if (lowerKey === 'set-cookie') {
                    const rawCookies = headerKeys[key];
                    if (Array.isArray(rawCookies)) {
                        const modifiedCookies = rawCookies.map(cookieStr => {
                            return cookieStr
                                .replace(/^__Secure-/i, '__LocalSecure-')
                                .replace(/^__Host-/i, '__LocalHost-')
                                .replace(/Domain=[^;]+/i, `Domain=${activeHostOnly}`)
                                .replace(/;\s*Secure/i, '')
                                .replace(/;\s*SameSite=None/i, '')
                                .replace(/;\s*;/g, ';')
                                .replace(/;\s*$/, '');
                        });
                        res.setHeader('Set-Cookie', modifiedCookies);
                        continue;
                    }
                }

                // Keep SABR / googlevideo 3xx redirects inside /cors-bypass/
                if (lowerKey === 'location' && value && isCorsBypass && /^https?:\/\//i.test(value)) {
                    res.setHeader('Location', `${activeOrigin}/cors-bypass/${value}`);
                    continue;
                }

                res.setHeader(key, value);
            }

            applyCorsHeaders(req, res);
            res.setHeader('Content-Security-Policy', COBALT_REVERSE_CSP);

            const contentType = response.headers.get('content-type') || '';
            const contentRange = response.headers.get('content-range') || '';
            recordRevReq(req.method, req.url, response.status, contentType.split(';')[0], reqRange, contentRange);

            const isTextual = contentType.indexOf('text/html') !== -1 ||
                contentType.indexOf('application/json') !== -1 ||
                contentType.indexOf('javascript') !== -1 ||
                contentType.indexOf('text/css') !== -1;

            if (isTextual) {
                return response.text().then((text) => {
                    const rewritten = reverseRewrites.rewriteReverseProxyText(
                        text,
                        req.url,
                        activeOrigin
                    );
                    res.send(rewritten);
                });
            }

            if (!response.body) {
                return res.end();
            }

            const dropped = { yes: false };
            res.on('close', () => {
                dropped.yes = true;
                if (typeof response.body.destroy === 'function') {
                    response.body.destroy();
                } else if (typeof response.body.unpipe === 'function') {
                    response.body.unpipe();
                    response.body.resume();
                }
            });
            response.body.on('error', () => {
                if (!dropped.yes && !res.writableEnded) {
                    try { res.destroy(); } catch (e) {}
                }
            });
            watchMediaProtection(targetUrl, response.body);
            return response.body.pipe(res);
        })
        .catch((error) => {
            recordRevReq(req.method, req.url, 500, error && error.message ? error.message.slice(0, 80) : 'error', reqRange, '');
            console.error(`Proxy Error for [${targetUrl}]: ${error}`);
            if (!res.headersSent) {
                res.status(500).send('Proxy Connection Broken');
            } else {
                try { res.destroy(); } catch (e) {}
            }
        });
});

// Listen on 0.0.0.0 so Cobalt can reach the reverse proxy over the TV's live LAN IP;
// strictClientLockdown ensures non-TV devices cannot proxy traffic through it.
const reverseServer = app.listen(PORT, '0.0.0.0');
reverseServer.on('error', (err) => {
    console.error('Reverse proxy server error:', err && err.code ? err.code : err);
});

if (cobaltSetup()) {
    // Initial boot.html write on service startup; subsequent refreshes happen on every app launch via /__tizentube/prepare
    // (no permanent background polling during playback required).
    refreshBootPage(true);
    startMitmServer();
} else if (process.env.TT_FORCE_MITM_TEST === '1') {
    refreshBootPage(true);
    startMitmServer();
} else {
    // Start the DIAL server for non-Cobalt Tizen builds
    global.isTizenTube = true;
    require(path.join(__dirname, '../../../dist/service.js'));
}

// To avoid issues on newer versions of Tizen.
module.exports = {
    onStart: () => {
        refreshBootPage(true);
    },
    onRequest: () => {
        refreshBootPage(true);
    },
    onStop: () => {}
};
