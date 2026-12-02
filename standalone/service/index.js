"use strict";

// TizenTube Standalone service (hardened for Samsung S90F / Tizen 10)

const express = require('express');
const app = express();
const dns = require('dns');
const fetch = require('node-fetch');
const cobaltSetup = require('./utils/cobaltSetup.js');
const startMitmServer = require('./utils/cobaltProxyServer.js');
const URL = require('url');
const path = require('path');
const injector = require('./utils/injector.js');
const runtimeConfig = require('./utils/runtimeConfig.js');
const netAddr = require('./utils/networkAddress.js');
const bootPage = require('./utils/bootPage.js');

try {
    if (typeof dns.setDefaultResultOrder === 'function') {
        dns.setDefaultResultOrder('ipv4first');
    }
} catch (e) {
    // Ignore on older Node versions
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
    recentRequests: []
};

function recordRevReq(method, reqPath, status, detail) {
    serviceStats.recentRequests.push({
        ts: new Date().toISOString(),
        method: method,
        path: String(reqPath || '').split('?')[0].slice(0, 80),
        status: status,
        detail: detail || ''
    });
    if (serviceStats.recentRequests.length > 30) {
        serviceStats.recentRequests.shift();
    }
}

const COBALT_REVERSE_CSP = [
    "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'",
    "script-src * https://cdn.jsdelivr.net https://sponsor.ajay.app data: blob: 'unsafe-inline' 'unsafe-eval'",
    "style-src * data: blob: 'unsafe-inline'",
    "img-src * https://dearrow-thumb.ajay.app data: blob:",
    "media-src * data: blob:",
    "connect-src * https://cdn.jsdelivr.net https://sponsor.ajay.app https://dearrow-thumb.ajay.app ws: wss:",
    "font-src * data:",
    "h5vcc-location-src *"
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
    'dearrow-thumb.ajay.app',
    'sponsor.ajay.app'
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

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, PATCH, DELETE');
    res.setHeader('Access-Control-Allow-Headers', '*');
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }
    next();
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
        reverseRequests: serviceStats.reverseRequests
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

    let targetUrl;
    if (isCorsBypass) {
        const rawTarget = req.url.substring('/cors-bypass/'.length);
        targetUrl = rawTarget.indexOf('http') === 0 ? rawTarget : `https://${rawTarget}`;
        try {
            const parsedBypass = URL.parse(targetUrl);
            if (!isAllowedBypassHost(parsedBypass.hostname)) {
                serviceStats.blockedUpstreamHosts += 1;
                return res.status(403).send('Upstream host not permitted');
            }
        } catch (e) {
            return res.status(400).send('Invalid bypass URL');
        }
    } else {
        targetUrl = `https://www.youtube.com${req.url}`;
    }

    const headers = {};
    for (const key in req.headers) {
        if (Object.prototype.hasOwnProperty.call(req.headers, key)) {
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

    const hasBody = ['POST', 'PUT', 'PATCH'].indexOf(req.method) !== -1;
    const fetchOptions = {
        method: req.method,
        headers: headers,
        body: hasBody ? req : undefined,
        redirect: 'manual'
    };

    fetch(targetUrl, fetchOptions)
        .then((response) => {
            if (req.method === 'OPTIONS') {
                res.status(200);
            } else {
                res.status(response.status);
            }

            const headerKeys = response.headers.raw();
            for (const key in headerKeys) {
                if (Object.prototype.hasOwnProperty.call(headerKeys, key)) {
                    const lowerKey = key.toLowerCase();
                    const skipHeaders = ['content-encoding', 'content-length', 'transfer-encoding', 'content-security-policy', 'content-security-policy-report-only', 'alt-svc'];
                    if (isCorsBypass) skipHeaders.push('access-control-allow-origin');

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

                    if (lowerKey === 'location' && value && isCorsBypass && /^https?:\/\//i.test(value)) {
                        res.setHeader('Location', `${activeOrigin}/cors-bypass/${value}`);
                        continue;
                    }

                    res.setHeader(key, value);
                }
            }

            res.setHeader('Access-Control-Allow-Origin', '*');
            // Cobalt strictly requires a Content-Security-Policy header on HTTP documents
            res.setHeader('Content-Security-Policy', COBALT_REVERSE_CSP);

            const contentType = response.headers.get('content-type') || '';
            recordRevReq(req.method, req.url, response.status, contentType.split(';')[0]);

            if (contentType.indexOf('text/html') !== -1 ||
                contentType.indexOf('application/json') !== -1 ||
                contentType.indexOf('javascript') !== -1 ||
                contentType.indexOf('text/css') !== -1) {

                return response.text().then((text) => {
                    if (req.url.indexOf('/tv') === 0 && req.url.indexOf('/tv_config') === -1) {
                        text = text.replace(
                            /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy(?:-Report-Only)?["'][^>]*>/gi,
                            ''
                        );
                        const injectTag = `<script src="https://cdn.jsdelivr.net/npm/@foxreis/tizentube/dist/userScript.js?ver=${Date.now()}"></script>`;
                        // Cobalt drops scripts appended past </html>; always inject inside <body>
                        text = text.indexOf('</body>') !== -1
                            ? text.replace('</body>', injectTag + '</body>')
                            : (text + injectTag);
                    }

                    const proxyPrefix = `${activeOrigin}/cors-bypass/`;
                    const escapedPrefix = proxyPrefix.replace(/\//g, '\\/');

                    // SABR streaming URL rewrite for Cobalt 25 playback
                    text = text.replace(
                        /"serverAbrStreamingUrl":"(https:\\?\/\\?\/[^"]+)"/g,
                        (m, rawUrl) => {
                            const isEsc = rawUrl.indexOf('\\/') !== -1;
                            return `"serverAbrStreamingUrl":"${isEsc ? escapedPrefix : proxyPrefix}${rawUrl}"`;
                        }
                    );

                    text = text.replace(/https:\/\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g, `${proxyPrefix}https://$1.googlevideo.com`);
                    text = text.replace(/https:\\\/\\\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g, `${escapedPrefix}https:\\/\\/$1.googlevideo.com`);
                    text = text.replace(/"\/\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g, `"${proxyPrefix}https://$1.googlevideo.com`);

                    text = text.replace(/https:\/\/(www|fonts)\.gstatic\.com/g, `${proxyPrefix}https://$1.gstatic.com`);
                    text = text.replace(/http:\/\/(www|fonts)\.gstatic\.com/g, `${proxyPrefix}https://$1.gstatic.com`);
                    text = text.replace(/"\/\/(www|fonts)\.gstatic\.com/g, `"${proxyPrefix}https://$1.gstatic.com`);
                    text = text.replace(/\(\/\/(www|fonts)\.gstatic\.com/g, `(${proxyPrefix}https://$1.gstatic.com`);

                    text = text.replace(/https:\/\/yt3\.ggpht\.com/g, `${proxyPrefix}https://yt3.ggpht.com`);

                    text = text.replace(/https:\/\/clients1\.google\.com/g, `${proxyPrefix}https://clients1.google.com`);
                    text = text.replace(/http:\/\/clients1\.google\.com/g, `${proxyPrefix}https://clients1.google.com`);
                    text = text.replace(/"\/\/clients1\.google\.com/g, `"${proxyPrefix}https://clients1.google.com`);

                    text = text.replace(
                        'Set(["www.youtube.com","accounts.google.com"]);',
                        `Set(["www.youtube.com", "accounts.google.com", "localhost", "${activeHostOnly}"]);`
                    );
                    text = text.replace(
                        /:document\.location\.toString\(\)/g,
                        `:document.location.toString().replace("${activeOrigin}", "https://www.youtube.com")`
                    );
                    text = text.replace(
                        /euri:[^,]+,/g,
                        `euri:document.location.toString().replace("${activeOrigin}", "https://www.youtube.com"),`
                    );
                    text = text.replace(/https:\/\/s\.youtube\.com/g, `${proxyPrefix}https://s.youtube.com`);
                    text = text.replace(/redirector\.googlevideo\.com/g, `${proxyPrefix}https://redirector.googlevideo.com`);
                    text = text.replace(/this\.scheme="https"/, 'this.scheme="http"');
                    text = text.replace(/https:\/\/jnn-pa\.googleapis\.com/g, `${proxyPrefix}https://jnn-pa.googleapis.com`);
                    text = text.replace(/https:\\\/\\\/jnn-pa\.googleapis\.com/g, `${escapedPrefix}https:\\/\\/jnn-pa.googleapis.com`);
                    text = text.replace(/https:\/\/yt3\.googleusercontent\.com/g, `${proxyPrefix}https://yt3.googleusercontent.com`);
                    text = text.replace(/"\/\/yt3\.googleusercontent\.com/g, `"${proxyPrefix}https://yt3.googleusercontent.com`);

                    text = text.replace(
                        /=window\.location\.href;/,
                        `=window.location.href.replace("${activeOrigin}", "https://www.youtube.com");`
                    );
                    text = text.replace(
                        /=document\.location\.href/,
                        `=document.location.href.replace("${activeOrigin}", "https://www.youtube.com")`
                    );

                    res.send(text);
                });
            } else {
                if (response.body) {
                    response.body.pipe(res);
                } else {
                    res.end();
                }
            }
        })
        .catch((error) => {
            recordRevReq(req.method, req.url, 500, error && error.message ? error.message.slice(0, 80) : 'error');
            console.error(`Proxy Error for [${targetUrl}]: ${error}`);
            if (!res.headersSent) {
                res.status(500).send('Proxy Connection Broken');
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
