"use strict";

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const test = require('node:test');

const serviceRoot = path.resolve(__dirname, '..');
const distIndex = path.join(serviceRoot, 'dist', 'index.js');

function httpReq(host, port, reqPath, options) {
    const opts = options || {};
    return new Promise((resolve, reject) => {
        const req = http.request({
            host,
            port,
            path: reqPath,
            method: opts.method || 'GET',
            headers: opts.headers || {},
            timeout: 3000
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('timeout')));
        if (opts.body) req.write(opts.body);
        req.end();
    });
}

function httpGet(host, port, reqPath) {
    return httpReq(host, port, reqPath, { method: 'GET' });
}

test('dist/index.js exists and starts with CommonJS compatibility banner', () => {
    assert.ok(fs.existsSync(distIndex), 'dist/index.js must be built first');
    const head = fs.readFileSync(distIndex, 'utf8').slice(0, 600);
    assert.match(head, /typeof __dirname === 'undefined'/);
    assert.match(head, /typeof __filename === 'undefined'/);
    assert.match(head, /typeof module === 'undefined'/);
    assert.match(head, /typeof exports === 'undefined'/);
});

test('reverseRewrites injects page-origin & network patch cleanly without corrupting JS bundles', () => {
    const rev = require(path.join(serviceRoot, 'utils', 'reverseRewrites.js'));

    // 1. JS & player JSON must NOT be mutated destructively (no this.scheme="http", no double /cors-bypass/)
    const playerJs = 'var a={};this.scheme="https";var u="https://rr1---sn-abc.googlevideo.com/videoplayback?id=1";var f="https://fonts.gstatic.com/s/roboto.ttf";';
    const outJs = rev.rewriteReverseProxyText(playerJs, '/s/_/kabuki/_/js/base.js', 'http://192.0.2.10:8100');
    assert.ok(outJs.includes('this.scheme="https"'), 'Must NOT mutate this.scheme in JS bundles');
    assert.ok(outJs.includes('https://rr1---sn-abc.googlevideo.com/videoplayback?id=1'), 'googlevideo URLs are routed at runtime by originRewrite');
    assert.ok(outJs.includes('http://192.0.2.10:8100/cors-bypass/https://fonts.gstatic.com/s/roboto.ttf'), 'Static gstatic font URL rewritten once');
    assert.ok(!outJs.includes('/cors-bypass/http://192.0.2.10:8100/cors-bypass/'), 'Must NEVER double-prefix /cors-bypass/');

    // Re-running rewriteStaticHosts must be idempotent
    const outJs2 = rev.rewriteStaticHosts(outJs, 'http://192.0.2.10:8100');
    assert.strictEqual(outJs2, outJs, 'rewriteStaticHosts must be idempotent');

    // 2. /tv HTML injects page patch right after <body> and userScript before </body>
    const tvHtml = '<html><head><meta http-equiv="Content-Security-Policy" content="default-src none"></head><body class="tv"><script id="kabuki"></script></body></html>';
    const outHtml = rev.rewriteReverseProxyText(tvHtml, '/tv?env_hideWatermark=true', 'http://192.0.2.10:8100');
    assert.ok(!outHtml.includes('http-equiv="Content-Security-Policy"'), 'Meta CSP stripped on /tv');
    const bodyOpenIdx = outHtml.indexOf('<body class="tv">');
    const patchIdx = outHtml.indexOf('__TIZENTUBE_PAGE_PATCHED__');
    const kabukiIdx = outHtml.indexOf('id="kabuki"');
    const userScriptIdx = outHtml.indexOf('http://192.0.2.10:8100/__tizentube/userScript.js?ver=');
    const bodyCloseIdx = outHtml.indexOf('</body>');
    assert.ok(patchIdx > bodyOpenIdx && patchIdx < kabukiIdx, 'Page patch must execute BEFORE kabuki');
    assert.ok(userScriptIdx > kabukiIdx && userScriptIdx < bodyCloseIdx, 'userScript must be injected inside <body>');
    assert.strictEqual(rev.upgradeGoogleScheme('http://rr1.googlevideo.com/test'), 'https://rr1.googlevideo.com/test');

    // 3. Execute buildPagePatchScript in a simulated Cobalt window with configurable location
    const patchCode = rev.buildPagePatchScript('http://192.0.2.10:8100');
    let currentHref = 'http://192.0.2.10:8100/tv?env_hideWatermark=true';
    const fakeLocation = {
        protocol: 'http:',
        origin: 'http://192.0.2.10:8100',
        host: '192.0.2.10:8100',
        hostname: '192.0.2.10',
        port: '8100',
        assign: (u) => { currentHref = u; },
        replace: (u) => { currentHref = u; }
    };
    Object.defineProperty(fakeLocation, 'href', {
        configurable: true,
        enumerable: true,
        get: () => currentHref,
        set: (v) => { currentHref = v; }
    });
    const openedUrls = [];
    function FakeXHR() {}
    FakeXHR.prototype.open = function (method, url) { openedUrls.push({ method, url }); };
    FakeXHR.prototype.setRequestHeader = function () {};
    FakeXHR.prototype.send = function () {};
    function FakeScript() {}
    Object.defineProperty(FakeScript.prototype, 'src', {
        configurable: true,
        enumerable: true,
        get() { return this._src; },
        set(v) { this._src = v; }
    });
    const fetchCalls = [];
    const win = {
        location: fakeLocation,
        XMLHttpRequest: FakeXHR,
        HTMLScriptElement: FakeScript,
        navigator: { userAgent: 'Cobalt/25.lts' },
        fetch: (u) => { fetchCalls.push(u); return Promise.resolve(); },
        addEventListener: () => {}
    };
    win.window = win;
    vm.runInNewContext(patchCode, win);

    // Verify pageOrigin spoofing for BotGuard/PO-token attestation
    assert.strictEqual(win.location.origin, 'https://www.youtube.com');
    assert.strictEqual(win.location.hostname, 'www.youtube.com');
    assert.strictEqual(win.location.protocol, 'https:');
    assert.strictEqual(win.location.href, 'https://www.youtube.com/tv?env_hideWatermark=true');

    // Verify navigation maps back to real TV LAN origin
    win.location.replace('https://www.youtube.com/tv#/watch?v=abc');
    assert.strictEqual(currentHref, 'http://192.0.2.10:8100/tv#/watch?v=abc');

    // Verify runtime fetch / XHR / script.src redirection & idempotency
    const gvid = 'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1';
    const expectedGvid = 'http://192.0.2.10:8100/cors-bypass/' + gvid;
    assert.strictEqual(win.__tizentubeRedirectUrl(gvid), expectedGvid);
    assert.strictEqual(win.__tizentubeRedirectUrl(expectedGvid), expectedGvid, 'redirectUrl must never double-prefix');
    assert.strictEqual(
        win.__tizentubeRedirectUrl('https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT'),
        'http://192.0.2.10:8100/cors-bypass/https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT'
    );
    assert.strictEqual(
        win.__tizentubeRedirectUrl('https://www.youtube.com/youtubei/v1/player?key=1'),
        'http://192.0.2.10:8100/youtubei/v1/player?key=1'
    );
    win.fetch(gvid);
    assert.strictEqual(fetchCalls[0], expectedGvid);
    const x = new FakeXHR();
    x.open('POST', gvid);
    assert.strictEqual(openedUrls[openedUrls.length - 1].url, expectedGvid);
    const s = new FakeScript();
    s.src = '//www.google.com/js/th/test.js';
    assert.strictEqual(s.src, 'http://192.0.2.10:8100/cors-bypass/https://www.google.com/js/th/test.js');
});

test('bootPage generates valid Cobalt CSP and candidate origins dynamically', () => {
    const bootPage = require(path.join(serviceRoot, 'utils', 'bootPage.js'));
    const html = bootPage.buildBootHtml({ port: 18102, lanIps: ['192.0.2.10', '192.0.2.20'] });
    assert.match(html, /h5vcc-location-src http:\/\/192\.0\.2\.10:18102 http:\/\/192\.0\.2\.20:18102/);
    assert.match(html, /connect-src http:\/\/192\.0\.2\.10:18102/);
    assert.match(html, /\/__tizentube\/ping/);
    assert.match(html, /window\.location\.replace\(target\)/);
});

test('networkAddress enforces local TV-only lockdown and normalizes IPv4-mapped IPv6', () => {
    const netAddr = require(path.join(serviceRoot, 'utils', 'networkAddress.js'));
    assert.strictEqual(netAddr.isLocalClient('127.0.0.1'), true);
    assert.strictEqual(netAddr.isLocalClient('::ffff:127.0.0.1'), true);
    assert.strictEqual(netAddr.isLocalClient('127.0.0.2'), true);
    assert.strictEqual(netAddr.isLocalClient('::1'), true);
    assert.strictEqual(netAddr.isLocalClient('198.51.100.42'), false);
    assert.strictEqual(netAddr.isLocalClient('::ffff:198.51.100.42'), false);
});

test('cobaltProxyServer listens fast, serves /__tizentube/ping, caches certs, and tunnels subdomains (PR #760)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-test-'));
    try {
        // Prepare a temporary CA + content dir using cobaltSetup-compatible layout
        const forge = require('node-forge');
        const keys = forge.pki.rsa.generateKeyPair(2048);
        const caCert = forge.pki.createCertificate();
        caCert.publicKey = keys.publicKey;
        caCert.serialNumber = '01';
        caCert.validity.notBefore = new Date(Date.now() - 60000);
        caCert.validity.notAfter = new Date(Date.now() + 365 * 86400 * 1000);
        const attrs = [{ name: 'commonName', value: 'TizenTube Test CA' }];
        caCert.setSubject(attrs);
        caCert.setIssuer(attrs);
        caCert.setExtensions([{ name: 'basicConstraints', cA: true, critical: true }, { name: 'subjectKeyIdentifier' }]);
        caCert.sign(keys.privateKey, forge.md.sha256.create());

        const caCertPath = path.join(tmp, 'ca.crt');
        const caKeyPath = path.join(tmp, 'ca.key');
        fs.writeFileSync(caCertPath, forge.pki.certificateToPem(caCert));
        fs.writeFileSync(caKeyPath, forge.pki.privateKeyToPem(keys.privateKey));

        process.env.TT_MITM_PORT = '28101';
        process.env.TT_REVERSE_PORT = '28102';
        process.env.TT_CONTENT_DIR = path.join(tmp, 'content');
        process.env.TT_CA_CERT_PATH = caCertPath;
        process.env.TT_CA_KEY_PATH = caKeyPath;
        process.env.TT_CERT_CACHE_DIR = tmp;

        // Clear require cache so runtimeConfig picks up env overrides
        for (const k of Object.keys(require.cache)) {
            if (k.includes('runtimeConfig') || k.includes('cobaltProxyServer') || k.includes('networkAddress')) {
                delete require.cache[k];
            }
        }
        const startServer = require(path.join(serviceRoot, 'utils', 'cobaltProxyServer.js'));
        const t0 = Date.now();
        const instance = startServer({ port: 28101, enableIpv6: false });

        try {
            await new Promise((resolve, reject) => {
                instance.server.once('listening', resolve);
                instance.server.once('error', reject);
            });
            const listenMs = Date.now() - t0;
            assert.ok(listenMs < 500, `Expected listen-first (<500ms), got ${listenMs}ms`);

            const ping = await httpGet('127.0.0.1', 28101, '/__tizentube/ping');
            assert.strictEqual(ping.status, 200);
            const payload = JSON.parse(ping.body);
            assert.strictEqual(payload.ok, true);
            assert.strictEqual(payload.mitmPort, 28101);
            assert.strictEqual(payload.clockValid, true);
            assert.strictEqual(payload.clientIsLocalTv, true);

            const diag = await httpGet('127.0.0.1', 28101, '/__tizentube/diag');
            assert.strictEqual(diag.status, 200);
            const diagData = JSON.parse(diag.body);
            assert.strictEqual(diagData.ok, true);
            assert.ok(Array.isArray(diagData.interfaces));

            // Wait briefly for async cert warmup and confirm cache files were written
            await new Promise(r => setTimeout(r, 2500));
            assert.ok(fs.existsSync(path.join(tmp, 'tizentube-cert-www.youtube.com.json')), 'www.youtube.com cert cached');
            assert.ok(fs.existsSync(path.join(tmp, 'tizentube-cert-youtube.com.json')), 'youtube.com cert cached');
        } finally {
            await new Promise(r => instance.server.close(r));
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('dist/index.js evaluates cleanly in Node 20 vm wrapper without CommonJS globals and handles DHCP IP change while proxy is already running', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-vm-test-'));
    const code = fs.readFileSync(distIndex, 'utf8');

    // Mock os.networkInterfaces to simulate a real DHCP IP change while proxy is ALREADY running!
    let simulatedIp = '192.0.2.10';
    const origNetIf = os.networkInterfaces;
    os.networkInterfaces = () => ({
        lo: [
            { address: '127.0.0.1', family: 'IPv4', internal: true },
            { address: '::1', family: 'IPv6', internal: true }
        ],
        wlan0: [
            { address: simulatedIp, family: 'IPv4', internal: false }
        ]
    });

    try {
        // Simulate Tizen 10 wrt-service vm.runInNewContext where __dirname, __filename, module, exports, tizen are absent
        const sandbox = {
            require: require,
            process: Object.assign(Object.create(process), {
                env: Object.assign({}, process.env, {
                    TT_MITM_PORT: '28201',
                    TT_REVERSE_PORT: '28202',
                    TT_CONTENT_DIR: path.join(tmp, 'content'),
                    TT_CA_CERT_PATH: path.join(tmp, 'ca.crt'),
                    TT_CA_KEY_PATH: path.join(tmp, 'ca.key'),
                    TT_CERT_CACHE_DIR: tmp,
                    TT_FORCE_MITM_TEST: '1'
                })
            }),
            console: console,
            Buffer: Buffer,
            setTimeout: setTimeout,
            clearTimeout: clearTimeout,
            setInterval: setInterval,
            clearInterval: clearInterval,
            URL: URL
        };
        sandbox.global = sandbox;

        // Create minimal CA so warmup does not fail
        const forge = require('node-forge');
        const keys = forge.pki.rsa.generateKeyPair(2048);
        const caCert = forge.pki.createCertificate();
        caCert.publicKey = keys.publicKey;
        caCert.serialNumber = '01';
        caCert.validity.notBefore = new Date(Date.now() - 60000);
        caCert.validity.notAfter = new Date(Date.now() + 365 * 86400 * 1000);
        const attrs = [{ name: 'commonName', value: 'TizenTube VM CA' }];
        caCert.setSubject(attrs);
        caCert.setIssuer(attrs);
        caCert.setExtensions([{ name: 'basicConstraints', cA: true, critical: true }, { name: 'subjectKeyIdentifier' }]);
        caCert.sign(keys.privateKey, forge.md.sha256.create());
        fs.writeFileSync(path.join(tmp, 'ca.crt'), forge.pki.certificateToPem(caCert));
        fs.writeFileSync(path.join(tmp, 'ca.key'), forge.pki.privateKeyToPem(keys.privateKey));

        assert.doesNotThrow(() => {
            vm.runInNewContext(code, sandbox, { filename: 'service/dist/index.js' });
        });

        await new Promise(r => setTimeout(r, 400));

        // 1. Initial boot.html has initial simulated TV IP 192.0.2.10
        const bootFile = path.join(tmp, 'content', 'web', 'tizentube', 'boot.html');
        assert.ok(fs.existsSync(bootFile), 'boot.html should be written dynamically on startup');
        const bootInitial = fs.readFileSync(bootFile, 'utf8');
        assert.match(bootInitial, /http:\/\/192\.0\.2\.10:28202/);

        // 2. Simulate DHCP lease change while the proxy is ALREADY RUNNING (no restart, well within cache window!)
        simulatedIp = '192.0.2.20';

        // 3. Starter calls /__tizentube/prepare on the already-running proxy
        const prep1 = await httpGet('127.0.0.1', 28202, '/__tizentube/prepare');
        assert.strictEqual(prep1.status, 200);
        const prepData1 = JSON.parse(prep1.body);
        assert.strictEqual(prepData1.ok, true);
        assert.strictEqual(prepData1.ready, true);
        assert.strictEqual(prepData1.primaryAddress, '192.0.2.20');
        assert.strictEqual(prepData1.ipChanged, true);
        assert.strictEqual(prepData1.prepareCount, 1);
        assert.strictEqual(prepData1.addressChanges, 1);

        // 4. Verify boot.html was atomically rewritten with the NEW IP and NO stale old IP!
        const bootUpdated = fs.readFileSync(bootFile, 'utf8');
        assert.match(bootUpdated, /http:\/\/192\.0\.2\.20:28202/);
        assert.doesNotMatch(bootUpdated, /192\.0\.2\.10/, 'stale IP must not remain in boot.html after prepare');

        // 5. Verify /__tizentube/ping reflects the updated IP immediately
        const revPing = await httpGet('127.0.0.1', 28202, '/__tizentube/ping');
        assert.strictEqual(revPing.status, 200);
        const revJson = JSON.parse(revPing.body);
        assert.strictEqual(revJson.ok, true);
        assert.strictEqual(revJson.primaryAddress, '192.0.2.20');
        assert.strictEqual(revJson.prepareCount, 1);

        // 6. Calling /__tizentube/prepare again on same IP keeps ipChanged=false and increments prepareCount
        const prep2 = await httpGet('127.0.0.1', 28202, '/__tizentube/prepare');
        const prepData2 = JSON.parse(prep2.body);
        assert.strictEqual(prepData2.ok, true);
        assert.strictEqual(prepData2.ipChanged, false);
        assert.strictEqual(prepData2.prepareCount, 2);

        // 7. Verify 302 /tv redirect includes Cobalt Content-Security-Policy header
        const tvRedir = await httpReq('127.0.0.1', 28202, '/tv', { method: 'GET' });
        assert.strictEqual(tvRedir.status, 302);
        assert.strictEqual(tvRedir.headers.location, '/tv?env_hideWatermark=true');
        assert.ok(tvRedir.headers['content-security-policy'], '302 /tv redirect MUST include Content-Security-Policy for Cobalt');

        // 8. Verify credentialed CORS (exact Origin echo + Access-Control-Allow-Credentials: true, never '*')
        const corsOrigin = 'http://192.0.2.20:28202';
        const preflight = await httpReq('127.0.0.1', 28202, '/cors-bypass/https://rr1---sn-abc.googlevideo.com/videoplayback', {
            method: 'OPTIONS',
            headers: {
                'Origin': corsOrigin,
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'content-type, range, x-goog-authuser'
            }
        });
        assert.strictEqual(preflight.status, 200);
        assert.strictEqual(preflight.headers['access-control-allow-origin'], corsOrigin);
        assert.strictEqual(preflight.headers['access-control-allow-credentials'], 'true');
        assert.strictEqual(preflight.headers['access-control-allow-headers'], 'content-type, range, x-goog-authuser');

        // 9. Verify /__tizentube/page-log stores diagnostic entries visible in /__tizentube/diag
        const logRes = await httpReq('127.0.0.1', 28202, '/__tizentube/page-log', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain', 'Origin': corsOrigin },
            body: 'boot-patch: test-ok'
        });
        assert.strictEqual(logRes.status, 204);
        assert.strictEqual(logRes.headers['access-control-allow-origin'], corsOrigin);
        assert.strictEqual(logRes.headers['access-control-allow-credentials'], 'true');
        const diagRes = await httpGet('127.0.0.1', 28202, '/__tizentube/diag');
        const diagJson = JSON.parse(diagRes.body);
        assert.ok(diagJson.stats.pageLogs.some(l => l.msg === 'boot-patch: test-ok'));

        const mitmPing = await httpGet('127.0.0.1', 28201, '/__tizentube/ping');
        assert.strictEqual(mitmPing.status, 200);
        const mitmJson = JSON.parse(mitmPing.body);
        assert.strictEqual(mitmJson.ok, true);
        assert.strictEqual(mitmJson.mitmPort, 28201);
    } finally {
        os.networkInterfaces = origNetIf;
        fs.rmSync(tmp, { recursive: true, force: true });
        setTimeout(() => process.exit(0), 50).unref();
    }
});
