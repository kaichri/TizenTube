"use strict";

const fs = require('fs');
const http = require('http');
const ogHttps = require('https');
const https = require('./https.js');
const net = require('net');
const tls = require('tls');
const dns = require('dns');
const forge = require('node-forge');
const url = require('url');
const runtimeConfig = require('./runtimeConfig.js');
const netAddr = require('./networkAddress.js');

const MIN_VALID_YEAR = 2024;
const LEAF_MAX_AGE_MS = 300 * 24 * 60 * 60 * 1000;
const LEAF_VALIDITY_MS = 397 * 24 * 60 * 60 * 1000;

function configureIpv4FirstDns() {
    try {
        if (typeof dns.setDefaultResultOrder === 'function') {
            dns.setDefaultResultOrder('ipv4first');
        }
    } catch (e) {
        // Ignore on older Node versions
    }
}

function startServer(options) {
    configureIpv4FirstDns();

    const opts = options || {};
    const proxyPort = opts.port || runtimeConfig.mitmPort;
    const enableIpv6 = opts.enableIpv6 !== undefined ? opts.enableIpv6 : runtimeConfig.enableIpv6;
    const startedAt = Date.now();
    const state = {
        listening: false,
        boundAddress: null,
        certReady: false,
        certError: null,
        connectCount: 0,
        mitmCount: 0,
        tunnelCount: 0,
        blockedClientCount: 0,
        recentEvents: []
    };

    function recordEvent(kind, remoteAddr, targetHost, detail) {
        const entry = {
            ts: new Date().toISOString(),
            kind: kind,
            src: netAddr.normalizeIp(remoteAddr),
            host: targetHost || '',
            detail: detail || ''
        };
        state.recentEvents.push(entry);
        if (state.recentEvents.length > 40) {
            state.recentEvents.shift();
        }
    }

    let caCertificate = null;
    let caPrivateKey = null;
    let caMtimeMs = 0;

    function loadCa() {
        const certPath = runtimeConfig.caCertPath;
        const keyPath = runtimeConfig.caKeyPath;
        const stat = fs.statSync(certPath);
        if (caCertificate && caPrivateKey && stat.mtimeMs === caMtimeMs) {
            return true;
        }
        caCertificate = forge.pki.certificateFromPem(fs.readFileSync(certPath, 'utf8'));
        caPrivateKey = forge.pki.privateKeyFromPem(fs.readFileSync(keyPath, 'utf8'));
        caMtimeMs = stat.mtimeMs;
        return true;
    }

    function createHostCertificate(hostname) {
        loadCa();
        const keys = forge.pki.rsa.generateKeyPair(2048);
        const certificate = forge.pki.createCertificate();

        const now = new Date();
        // Backdate slightly by 5 minutes for minor clock skew; avoid 1970-dated certs if clock not synced
        const effectiveNow = now.getUTCFullYear() < MIN_VALID_YEAR
            ? new Date('2025-01-01T00:00:00Z')
            : now;
        const notBefore = new Date(effectiveNow.getTime() - 5 * 60 * 1000);
        const notAfter = new Date(effectiveNow.getTime() + LEAF_VALIDITY_MS);

        certificate.publicKey = keys.publicKey;
        certificate.serialNumber = Date.now().toString(16);
        certificate.validity.notBefore = notBefore;
        certificate.validity.notAfter = notAfter;

        certificate.setSubject([{ name: 'commonName', value: hostname }]);
        certificate.setIssuer(caCertificate.subject.attributes);
        certificate.setExtensions([
            { name: 'basicConstraints', cA: false, critical: true },
            {
                name: 'keyUsage',
                digitalSignature: true,
                keyEncipherment: true,
                critical: true
            },
            { name: 'extKeyUsage', serverAuth: true },
            {
                name: 'subjectAltName',
                altNames: [{ type: 2, value: hostname }]
            },
            { name: 'subjectKeyIdentifier' },
            {
                name: 'authorityKeyIdentifier',
                keyIdentifier: caCertificate.generateSubjectKeyIdentifier().getBytes()
            }
        ]);

        certificate.sign(caPrivateKey, forge.md.sha256.create());

        return {
            key: forge.pki.privateKeyToPem(keys.privateKey),
            cert: forge.pki.certificateToPem(certificate) + forge.pki.certificateToPem(caCertificate),
            notBeforeMs: notBefore.getTime(),
            notAfterMs: notAfter.getTime(),
            issuedYear: now.getUTCFullYear(),
            caMtimeMs: caMtimeMs
        };
    }

    const certCache = {};

    function isCertValidNow(entry) {
        if (!entry || !entry.key || !entry.cert) return false;
        const now = Date.now();
        const currentYear = new Date(now).getUTCFullYear();
        // If cert was issued before NTP sync (1970) and clock is now synced, regenerate immediately (Issue #771)
        if (currentYear >= MIN_VALID_YEAR && entry.issuedYear && entry.issuedYear < MIN_VALID_YEAR) {
            return false;
        }
        if (entry.notBeforeMs && now < entry.notBeforeMs) return false;
        if (entry.notAfterMs && now > (entry.notAfterMs - 24 * 60 * 60 * 1000)) return false;
        try {
            const currentCaMtime = fs.statSync(runtimeConfig.caCertPath).mtimeMs;
            if (entry.caMtimeMs && entry.caMtimeMs !== currentCaMtime) return false;
        } catch (e) {
            // Keep memory entry if stat fails transiently
        }
        return true;
    }

    function getHostCertificate(hostname) {
        const canonical = hostname === 'www.youtube.com' ? 'www.youtube.com' : 'youtube.com';
        if (isCertValidNow(certCache[canonical])) {
            return certCache[canonical];
        }

        const cacheFile = runtimeConfig.certCacheFile(canonical);
        try {
            const st = fs.statSync(cacheFile);
            const caStat = fs.statSync(runtimeConfig.caCertPath);
            if ((Date.now() - st.mtimeMs) < LEAF_MAX_AGE_MS && st.mtimeMs >= caStat.mtimeMs) {
                const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                if (isCertValidNow(saved)) {
                    certCache[canonical] = saved;
                    return saved;
                }
            }
        } catch (e) {
            // Cache miss or unreadable; generate fresh certificate
        }

        const created = createHostCertificate(canonical);
        certCache[canonical] = created;
        try {
            fs.writeFileSync(cacheFile, JSON.stringify(created));
        } catch (e) {
            // Non-fatal if disk cache write fails
        }
        return created;
    }

    function tunnel(hostname, port, clientSocket, initialData) {
        state.tunnelCount += 1;
        const targetSocket = net.connect(port, hostname, () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (initialData && initialData.length) {
                targetSocket.write(initialData);
            }
            clientSocket.pipe(targetSocket);
            targetSocket.pipe(clientSocket);
        });

        targetSocket.setTimeout(15000, () => targetSocket.destroy());
        targetSocket.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => targetSocket.destroy());
    }

    function mitm(hostname, port, clientSocket, initialData) {
        state.mitmCount += 1;
        let hostCert;
        try {
            hostCert = getHostCertificate(hostname);
            state.certReady = true;
            state.certError = null;
        } catch (err) {
            state.certError = err && err.message ? err.message : String(err);
            recordEvent('cert_error', clientSocket.remoteAddress, hostname, state.certError);
            clientSocket.destroy();
            return;
        }

        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');

        const tlsServer = new tls.Server({
            key: hostCert.key,
            cert: hostCert.cert
        });

        tlsServer.on('secureConnection', clientTlsSocket => {
            const httpServer = http.createServer((request, response) => {
                const isTvPath = request.url === '/tv' || request.url.startsWith('/tv?');
                const reqHeaders = Object.assign({}, request.headers);

                if (isTvPath) reqHeaders['accept-encoding'] = 'identity';

                const httpsModule = parseInt(process.version.split('.')[0].replace('v', ''), 10) >= 13 ? ogHttps : https;

                const targetRequest = httpsModule.request({
                    hostname: hostname,
                    port: port,
                    method: request.method,
                    path: request.url,
                    headers: reqHeaders,
                    servername: hostname,
                    rejectUnauthorized: true,
                    maxHeaderSize: 1024 * 1024
                }, targetResponse => {
                    const headers = Object.assign({}, targetResponse.headers);

                    if (!isTvPath) {
                        response.writeHead(targetResponse.statusCode, headers);
                        return targetResponse.pipe(response);
                    }

                    delete headers['content-security-policy'];
                    delete headers['content-security-policy-report-only'];
                    headers['content-security-policy'] = [
                        "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'",
                        'img-src * https://dearrow-thumb.ajay.app data: blob:',
                        'media-src * data: blob:',
                        "script-src * https://cdn.jsdelivr.net https://sponsor.ajay.app data: blob: 'unsafe-inline' 'unsafe-eval'",
                        "style-src * data: blob: 'unsafe-inline'",
                        'connect-src * https://cdn.jsdelivr.net https://sponsor.ajay.app https://dearrow-thumb.ajay.app',
                        'font-src * data:'
                    ].join('; ');

                    const chunks = [];
                    targetResponse.on('data', chunk => chunks.push(chunk));
                    targetResponse.on('end', () => {
                        let body = Buffer.concat(chunks).toString('utf8');

                        delete headers['content-length'];
                        delete headers['transfer-encoding'];
                        delete headers['content-encoding'];
                        delete headers['connection'];

                        body = body.replace(
                            /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy(?:-Report-Only)?["'][^>]*>/gi,
                            ''
                        );

                        body = body.replace(
                            '</body>',
                            `<script src="https://cdn.jsdelivr.net/npm/@foxreis/tizentube/dist/userScript.js?ver=${Date.now()}"></script></body>`
                        );

                        headers['content-length'] = Buffer.byteLength(body, 'utf8');
                        headers['connection'] = 'close';
                        headers['content-encoding'] = 'identity';

                        response.writeHead(targetResponse.statusCode, headers);
                        response.end(body);
                    });
                });

                targetRequest.setTimeout(15000, () => targetRequest.destroy());
                targetRequest.on('error', () => response.destroy());
                request.pipe(targetRequest);
            });

            httpServer.emit('connection', clientTlsSocket);
        });

        tlsServer.on('tlsClientError', err => {
            recordEvent('tls_error', clientSocket.remoteAddress, hostname, err && err.message ? err.message : 'tlsClientError');
            clientSocket.destroy();
        });

        if (initialData && initialData.length) {
            clientSocket.unshift(initialData);
        }

        tlsServer.emit('connection', clientSocket);
    }

    function sendJson(response, statusCode, payload) {
        const body = JSON.stringify(payload);
        response.writeHead(statusCode, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
        });
        response.end(body);
    }

    const proxyServer = http.createServer((request, response) => {
        const reqPath = (request.url || '').split('?')[0];
        const remoteAddr = request.socket && request.socket.remoteAddress;

        // Health-check endpoint (Phase 4 / PR #767): accessible from TV and same-LAN read-only diagnostics
        if (reqPath === '/__tizentube/ping') {
            const allowedRead = netAddr.isLocalClient(remoteAddr) ||
                (runtimeConfig.allowLanHealthRead && netAddr.isSameLanSubnet(remoteAddr));
            if (!allowedRead) {
                response.writeHead(403, { 'Content-Type': 'text/plain' });
                return response.end('Forbidden');
            }
            return sendJson(response, 200, {
                ok: true,
                service: 'tizentube-mitm-proxy',
                profile: runtimeConfig.profile,
                pid: process.pid,
                node: process.version,
                mitmPort: proxyPort,
                reversePort: runtimeConfig.reversePort,
                boundAddress: state.boundAddress,
                lanIps: netAddr.getLanIpv4Addresses(false),
                clientIp: netAddr.normalizeIp(remoteAddr),
                clientIsLocalTv: netAddr.isLocalClient(remoteAddr),
                uptimeMs: Date.now() - startedAt,
                clockValid: new Date().getUTCFullYear() >= MIN_VALID_YEAR,
                certReady: state.certReady,
                certError: state.certError,
                connectCount: state.connectCount,
                mitmCount: state.mitmCount,
                tunnelCount: state.tunnelCount,
                blockedClientCount: state.blockedClientCount
            });
        }

        // Redacted diagnostic endpoint (no query strings, cookies, tokens, or device IDs)
        if (reqPath === '/__tizentube/diag') {
            const allowedRead = netAddr.isLocalClient(remoteAddr) ||
                (runtimeConfig.allowLanHealthRead && netAddr.isSameLanSubnet(remoteAddr));
            if (!allowedRead) {
                response.writeHead(403, { 'Content-Type': 'text/plain' });
                return response.end('Forbidden');
            }
            const snap = netAddr.getSnapshot(true);
            return sendJson(response, 200, {
                ok: true,
                profile: runtimeConfig.profile,
                pid: process.pid,
                node: process.version,
                uptimeMs: Date.now() - startedAt,
                boundAddress: state.boundAddress,
                interfaces: snap.details,
                certReady: state.certReady,
                certError: state.certError,
                counts: {
                    connect: state.connectCount,
                    mitm: state.mitmCount,
                    tunnel: state.tunnelCount,
                    blockedClient: state.blockedClientCount
                },
                recentEvents: state.recentEvents
            });
        }

        // Strict TV-only client lockdown for actual proxy traffic
        if (runtimeConfig.strictClientLockdown && !netAddr.isLocalClient(remoteAddr)) {
            state.blockedClientCount += 1;
            recordEvent('blocked_http', remoteAddr, reqPath, 'non-local client refused');
            response.writeHead(403, { 'Content-Type': 'text/plain' });
            return response.end('Proxy restricted to local TV only');
        }

        const targetUrl = url.parse(request.url);
        if (!targetUrl.hostname) {
            response.writeHead(400, { 'Content-Type': 'text/plain' });
            return response.end('Bad Request');
        }

        const targetRequest = http.request({
            hostname: targetUrl.hostname,
            port: targetUrl.port || 80,
            method: request.method,
            path: (targetUrl.pathname || '/') + (targetUrl.search || ''),
            headers: request.headers
        }, targetResponse => {
            response.writeHead(targetResponse.statusCode, targetResponse.headers);
            targetResponse.pipe(response);
        });

        targetRequest.setTimeout(15000, () => targetRequest.destroy());
        targetRequest.on('error', () => response.destroy());
        request.pipe(targetRequest);
    });

    proxyServer.on('connect', (request, clientSocket, initialData) => {
        const remoteAddr = clientSocket.remoteAddress;
        if (runtimeConfig.strictClientLockdown && !netAddr.isLocalClient(remoteAddr)) {
            state.blockedClientCount += 1;
            recordEvent('blocked_connect', remoteAddr, request.url, 'non-local client refused');
            clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            clientSocket.destroy();
            return;
        }

        const reqUrl = String(request.url || '').split(':');
        const hostname = reqUrl[0];
        const port = Number(reqUrl[1] || 443);
        state.connectCount += 1;

        // PR #760 fix: only MITM youtube.com and www.youtube.com; tunnel all other subdomains
        // (e.g. m.youtube.com, voice search endpoints) so hostname validation never fails.
        if (hostname !== 'youtube.com' && hostname !== 'www.youtube.com') {
            recordEvent('tunnel', remoteAddr, hostname + ':' + port, '');
            return tunnel(hostname, port, clientSocket, initialData);
        }

        recordEvent('mitm', remoteAddr, hostname + ':' + port, '');
        return mitm(hostname, port, clientSocket, initialData);
    });

    proxyServer.on('error', err => {
        recordEvent('server_error', '', '', err && err.code ? err.code : String(err));
    });

    const listenHost = enableIpv6 ? '::' : '0.0.0.0';
    const listenOpts = enableIpv6
        ? { port: proxyPort, host: '::', ipv6Only: false }
        : { port: proxyPort, host: '0.0.0.0' };

    // Listen FIRST before any synchronous RSA-2048 keygen (eliminates 3-4 s cold-start race)
    proxyServer.listen(listenOpts, () => {
        state.listening = true;
        try {
            const addr = proxyServer.address();
            state.boundAddress = addr ? (addr.address + ':' + addr.port) : (listenHost + ':' + proxyPort);
        } catch (e) {
            state.boundAddress = listenHost + ':' + proxyPort;
        }
        recordEvent('listening', '', state.boundAddress, 'ipv6=' + Boolean(enableIpv6));

        // Warm up host certificates asynchronously after port is already open
        setTimeout(() => {
            try {
                getHostCertificate('www.youtube.com');
                getHostCertificate('youtube.com');
                state.certReady = true;
                state.certError = null;
            } catch (e) {
                state.certError = e && e.message ? e.message : String(e);
                recordEvent('warmup_error', '', '', state.certError);
            }
        }, 0);
    });

    return {
        server: proxyServer,
        state: state
    };
}

module.exports = startServer;
