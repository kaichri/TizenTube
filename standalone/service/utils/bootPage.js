"use strict";

const fs = require('fs');
const path = require('path');
const runtimeConfig = require('./runtimeConfig.js');
const netAddr = require('./networkAddress.js');

function ensureDir(dir) {
    if (fs.existsSync(dir)) return;
    const parent = path.dirname(dir);
    if (parent && parent !== dir && !fs.existsSync(parent)) {
        ensureDir(parent);
    }
    fs.mkdirSync(dir);
}

function buildBootHtml(options) {
    const opts = options || {};
    const port = opts.port || runtimeConfig.reversePort;
    const lanIps = opts.lanIps || netAddr.getLanIpv4Addresses(true);
    const candidates = [];

    lanIps.forEach(function (ip) {
        const origin = 'http://' + ip + ':' + port;
        if (candidates.indexOf(origin) === -1) candidates.push(origin);
    });
    ['http://127.0.0.2:' + port, 'http://127.0.0.1:' + port].forEach(function (origin) {
        if (candidates.indexOf(origin) === -1) candidates.push(origin);
    });

    const originsSpace = candidates.join(' ');
    const csp = [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        'connect-src ' + originsSpace + ' https://www.youtube.com',
        'h5vcc-location-src ' + originsSpace + ' https://www.youtube.com'
    ].join('; ');

    const configJson = JSON.stringify({
        candidates: candidates,
        generatedAt: new Date().toISOString(),
        profile: runtimeConfig.profile,
        port: port
    });

    return [
        '<!DOCTYPE html>',
        '<html>',
        '<head>',
        '<meta charset="utf-8">',
        '<meta http-equiv="Content-Security-Policy" content="' + csp + '">',
        '<title>TizenTube</title>',
        '<style>',
        'html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background-color: #0f0f0f; color: #f1f1f1; font-family: sans-serif; }',
        '#box { position: absolute; top: 40%; left: 10%; width: 80%; text-align: center; }',
        'h1 { font-size: 56px; margin: 0 0 20px 0; color: #ffffff; }',
        '#status { font-size: 26px; color: #aaaaaa; margin: 0 0 12px 0; }',
        '#detail { font-size: 18px; color: #777777; }',
        '</style>',
        '</head>',
        '<body>',
        '<div id="box">',
        '  <h1>TizenTube</h1>',
        '  <div id="status">Starting…</div>',
        '  <div id="detail"></div>',
        '</div>',
        '<script>',
        '(function () {',
        '  var CFG = ' + configJson + ';',
        '  var statusEl = document.getElementById("status");',
        '  var detailEl = document.getElementById("detail");',
        '  var startedAt = Date.now();',
        '  var handed = false;',
        '  function setStatus(msg, detail) {',
        '    statusEl.textContent = msg;',
        '    if (detail !== undefined) detailEl.textContent = detail;',
        '  }',
        '  function buildTarget(origin) {',
        '    var search = window.location.search || "";',
        '    if (search.indexOf("env_hideWatermark=") === -1) {',
        '      search = search ? (search + "&env_hideWatermark=true") : "?env_hideWatermark=true";',
        '    }',
        '    return origin + "/tv" + search + (window.location.hash || "");',
        '  }',
        '  function probe(origin, cb) {',
        '    var xhr = new XMLHttpRequest();',
        '    var done = false;',
        '    function finish(ok, info) {',
        '      if (done) return;',
        '      done = true;',
        '      cb(ok, info);',
        '    }',
        '    try {',
        '      xhr.open("GET", origin + "/__tizentube/ping?t=" + Date.now(), true);',
        '      xhr.timeout = 2000;',
        '      xhr.onreadystatechange = function () {',
        '        if (xhr.readyState === 4) {',
        '          finish(xhr.status >= 200 && xhr.status < 300, "HTTP " + xhr.status);',
        '        }',
        '      };',
        '      xhr.onerror = function () { finish(false, "error"); };',
        '      xhr.ontimeout = function () { finish(false, "timeout"); };',
        '      xhr.send();',
        '    } catch (e) {',
        '      finish(false, e && e.message ? e.message : "exception");',
        '    }',
        '  }',
        '  function tryNext(idx, log) {',
        '    if (handed) return;',
        '    if (idx >= CFG.candidates.length) {',
        '      var elapsed = Math.round((Date.now() - startedAt) / 1000);',
        '      if (elapsed >= 3) {',
        '        setStatus("Waiting for TizenTube service… (" + elapsed + "s)", log.join(" | "));',
        '      }',
        '      if (elapsed < 25) {',
        '        setTimeout(function () { tryNext(0, []); }, 700);',
        '      } else {',
        '        setStatus("TizenTube service did not answer.", log.join(" | "));',
        '      }',
        '      return;',
        '    }',
        '    var origin = CFG.candidates[idx];',
        '    probe(origin, function (ok, info) {',
        '      if (ok) {',
        '        handed = true;',
        '        var target = buildTarget(origin);',
        '        setTimeout(function () { window.location.replace(target); }, 50);',
        '      } else {',
        '        log.push(origin + "=" + info);',
        '        tryNext(idx + 1, log);',
        '      }',
        '    });',
        '  }',
        '  tryNext(0, []);',
        '})();',
        '</script>',
        '</body>',
        '</html>',
        ''
    ].join('\n');
}

function getBootFilePath() {
    // Cobalt resolves file:///tizentube/boot.html relative to <contentDir>/web/
    return path.join(runtimeConfig.contentDir, 'web', runtimeConfig.bootRelativeUrl);
}

function writeBootPage(options) {
    try {
        const targetFile = getBootFilePath();
        ensureDir(path.dirname(targetFile));
        const html = buildBootHtml(options);
        const tmpFile = targetFile + '.tmp';
        fs.writeFileSync(tmpFile, html, 'utf8');
        fs.renameSync(tmpFile, targetFile);
        const written = fs.readFileSync(targetFile, 'utf8');
        return {
            ok: true,
            path: targetFile,
            bytes: Buffer.byteLength(written, 'utf8'),
            writtenAt: new Date().toISOString()
        };
    } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
    }
}

module.exports = {
    buildBootHtml: buildBootHtml,
    getBootFilePath: getBootFilePath,
    writeBootPage: writeBootPage
};
