"use strict";

const URL = require('url');

const GOOGLE_HOST_RE = /(^|\.)(youtube\.com|googlevideo\.com|googleapis\.com|google\.com|ggpht\.com|gstatic\.com|googleusercontent\.com)$/;

function upgradeGoogleScheme(targetUrl) {
    try {
        const parsed = URL.parse(targetUrl);
        if (parsed.protocol === 'http:' && parsed.hostname && GOOGLE_HOST_RE.test(parsed.hostname.toLowerCase())) {
            return 'https://' + targetUrl.slice('http://'.length);
        }
    } catch (e) {}
    return targetUrl;
}

// Inline ES5/Cobalt-safe network + page-origin shim injected at the very top of <body> on /tv.
// 1) Routes fetch / XHR / script.src / sendBeacon calls for YouTube & Google media/attestation hosts
//    through the live TV LAN reverse proxy (no hardcoded localhost:8099).
// 2) When Cobalt leaves window.location configurable, presents https://www.youtube.com to kabuki
//    and BotGuard/attestation so PO tokens are minted for www.youtube.com (required by googlevideo.com).
// 3) Reports boot status and uncaught page errors to /__tizentube/page-log for diagnostics.
function buildPagePatchScript(activeOrigin) {
    const safeOrigin = JSON.stringify(String(activeOrigin || ''));
    return [
        '(function(){',
        '  if (window.__TIZENTUBE_PAGE_PATCHED__) return;',
        '  window.__TIZENTUBE_PAGE_PATCHED__ = true;',
        '  var REAL_ORIGIN = (window.location && window.location.origin && window.location.origin.indexOf("http://") === 0) ? window.location.origin : ' + safeOrigin + ';',
        '  var PRESENTED = "https://www.youtube.com";',
        '  var PRESENTED_HOST = "www.youtube.com";',
        '  var PROXIED = ["googlevideo.com","googleapis.com","google.com","gstatic.com","ggpht.com","googleusercontent.com"];',
        '  var OURS = ["youtube.com","www.youtube.com"];',
        '  var ABSOLUTE = /^(https?:)?\\/\\/([^/?#:]+)(:\\d+)?(.*)$/i;',
        '  var rawOpen = XMLHttpRequest.prototype.open;',
        '  var rawFetch = window.fetch;',
        '  var logCount = 0;',
        '  function pageLog(msg) {',
        '    if (logCount >= 25) return;',
        '    logCount += 1;',
        '    try {',
        '      var x = new XMLHttpRequest();',
        '      rawOpen.call(x, "POST", REAL_ORIGIN + "/__tizentube/page-log", true);',
        '      x.setRequestHeader("Content-Type", "text/plain");',
        '      x.send(String(msg).slice(0, 300));',
        '    } catch (e) {}',
        '  }',
        '  window.__tizentubePageLog = pageLog;',
        '  function throughService(hostname) {',
        '    for (var i = 0; i < PROXIED.length; i++) {',
        '      var h = PROXIED[i];',
        '      if (hostname === h || hostname.slice(-h.length - 1) === "." + h) return true;',
        '    }',
        '    return false;',
        '  }',
        '  function redirectUrl(originalUrl) {',
        '    if (!originalUrl) return originalUrl;',
        '    var str = String(originalUrl);',
        '    if (str.indexOf("/cors-bypass/") !== -1 || str.indexOf("/__tizentube/") !== -1) return originalUrl;',
        '    var parts = ABSOLUTE.exec(str);',
        '    if (!parts) return originalUrl;',
        '    var scheme = parts[1] || "https:";',
        '    var host = parts[2];',
        '    var port = parts[3] || "";',
        '    var rest = parts[4] || "";',
        '    var hostname = host.toLowerCase();',
        '    if (hostname === OURS[0] || hostname === OURS[1]) {',
        '      return REAL_ORIGIN + (rest || "/");',
        '    }',
        '    if (throughService(hostname)) {',
        '      return REAL_ORIGIN + "/cors-bypass/" + scheme + "//" + host + port + rest;',
        '    }',
        '    return originalUrl;',
        '  }',
        '  window.__tizentubeRedirectUrl = redirectUrl;',
        '  window.__tizentubeRealOrigin = REAL_ORIGIN;',
        '  if (rawFetch) {',
        '    window.fetch = function(input, init) {',
        '      try {',
        '        if (typeof input === "string") return rawFetch.call(this, redirectUrl(input), init);',
        '        if (typeof URL === "function" && input instanceof URL) return rawFetch.call(this, redirectUrl(input.toString()), init);',
        '        if (typeof Request === "function" && input instanceof Request) {',
        '          var to = redirectUrl(input.url);',
        '          if (to === input.url) return rawFetch.call(this, input, init);',
        '          return rawFetch.call(this, new Request(to, input), init);',
        '        }',
        '      } catch (e) { pageLog("fetch-hook-err: " + (e && e.message || e)); }',
        '      return rawFetch.call(this, input, init);',
        '    };',
        '  }',
        '  XMLHttpRequest.prototype.open = function(method, url, async, user, password) {',
        '    var target = redirectUrl(url);',
        '    return rawOpen.call(this, method, target, async === undefined ? true : async, user, password);',
        '  };',
        '  if (navigator && typeof navigator.sendBeacon === "function") {',
        '    var rawBeacon = navigator.sendBeacon;',
        '    navigator.sendBeacon = function(url, data) {',
        '      return rawBeacon.call(this, redirectUrl(url), data);',
        '    };',
        '  }',
        '  try {',
        '    var scriptSrcDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src");',
        '    if (scriptSrcDesc && typeof scriptSrcDesc.set === "function") {',
        '      Object.defineProperty(HTMLScriptElement.prototype, "src", {',
        '        configurable: true,',
        '        enumerable: scriptSrcDesc.enumerable,',
        '        get: scriptSrcDesc.get,',
        '        set: function(val) { scriptSrcDesc.set.call(this, redirectUrl(val)); }',
        '      });',
        '    }',
        '  } catch (e) {}',
        '  var locationForged = false;',
        '  try {',
        '    var loc = window.location;',
        '    var hrefDesc = Object.getOwnPropertyDescriptor(loc, "href");',
        '    if (loc.protocol === "http:" && hrefDesc && hrefDesc.configurable && typeof hrefDesc.get === "function") {',
        '      var toPresented = function(h) { var s = String(h); return s.indexOf(REAL_ORIGIN) === 0 ? PRESENTED + s.slice(REAL_ORIGIN.length) : s; };',
        '      var toReal = function(h) { var s = String(h); return s.indexOf(PRESENTED) === 0 ? REAL_ORIGIN + s.slice(PRESENTED.length) : h; };',
        '      var origAssign = loc.assign;',
        '      var origReplace = loc.replace;',
        '      var defineLoc = function(k, fn) {',
        '        Object.defineProperty(loc, k, { configurable: true, enumerable: true, get: fn, set: function() {} });',
        '      };',
        '      Object.defineProperty(loc, "href", {',
        '        configurable: true,',
        '        enumerable: true,',
        '        get: function() { return toPresented(hrefDesc.get.call(loc)); },',
        '        set: function(v) { hrefDesc.set.call(loc, toReal(v)); }',
        '      });',
        '      defineLoc("origin", function() { return PRESENTED; });',
        '      defineLoc("protocol", function() { return "https:"; });',
        '      defineLoc("host", function() { return PRESENTED_HOST; });',
        '      defineLoc("hostname", function() { return PRESENTED_HOST; });',
        '      defineLoc("port", function() { return ""; });',
        '      loc.assign = function(u) { return origAssign.call(loc, toReal(u)); };',
        '      loc.replace = function(u) { return origReplace.call(loc, toReal(u)); };',
        '      loc.toString = function() { return loc.href; };',
        '      if (typeof Document === "function") {',
        '        var docUrlDesc = Object.getOwnPropertyDescriptor(Document.prototype, "URL");',
        '        if (docUrlDesc && docUrlDesc.configurable && docUrlDesc.get) {',
        '          Object.defineProperty(Document.prototype, "URL", {',
        '            configurable: true,',
        '            enumerable: docUrlDesc.enumerable,',
        '            get: function() { return toPresented(docUrlDesc.get.call(this)); }',
        '          });',
        '        }',
        '      }',
        '      locationForged = true;',
        '    }',
        '  } catch (e) { pageLog("loc-forge-err: " + (e && e.message || e)); }',
        '  window.addEventListener("error", function(ev) {',
        '    pageLog("error: " + (ev && ev.message || "unknown") + " @" + (ev && ev.filename || "") + ":" + (ev && ev.lineno || 0));',
        '  });',
        '  window.addEventListener("unhandledrejection", function(ev) {',
        '    var r = ev && ev.reason;',
        '    pageLog("rejection: " + (r && r.message ? r.message : String(r)));',
        '  });',
        '  pageLog("boot-patch: realOrigin=" + REAL_ORIGIN + " locationForged=" + locationForged + " ua=" + String(navigator.userAgent || "").slice(0, 90));',
        '})();'
    ].join('\n');
}

// Prefix matching static hosts only if NOT already preceded by /cors-bypass/
function prefixIfNeeded(str, regex, makeReplacement) {
    return str.replace(regex, function () {
        const args = arguments;
        const offset = args[args.length - 2];
        const fullStr = args[args.length - 1];
        const lookback = fullStr.slice(Math.max(0, offset - 20), offset);
        if (lookback.indexOf('cors-bypass/') !== -1 || lookback.indexOf('cors-bypass\\/') !== -1) {
            return args[0];
        }
        return makeReplacement.apply(null, args);
    });
}

// Engine-loaded static hosts (CSS fonts & branding images loaded by Cobalt's engine outside JS fetch/XHR).
// Must be routed through /cors-bypass/ because Cobalt refuses http: origin on public gstatic hosts.
function rewriteStaticHosts(text, activeOrigin) {
    if (!text) return text;
    const proxyPrefix = activeOrigin + '/cors-bypass/';
    const escapedPrefix = proxyPrefix.replace(/\//g, '\\/');
    text = prefixIfNeeded(
        text,
        /https?:\/\/((?:www|fonts)\.gstatic\.com)/g,
        function (m, host) { return proxyPrefix + 'https://' + host; }
    );
    text = prefixIfNeeded(
        text,
        /https?:\\\/\\\/((?:www|fonts)\.gstatic\.com)/g,
        function (m, host) { return escapedPrefix + 'https:\\/\\/' + host; }
    );
    text = prefixIfNeeded(
        text,
        /(["'(])\/\/((?:www|fonts)\.gstatic\.com)/g,
        function (m, lead, host) { return lead + proxyPrefix + 'https://' + host; }
    );
    return text;
}

// Minimal, non-destructive reverse-proxy text rewriter (aligned with SushyDev/tizen-youtube).
// Never mutates JS player internals (no this.scheme="http", no kabuki/googlevideo regex corruption).
function rewriteReverseProxyText(text, reqUrl, activeOrigin) {
    if (!text) return text;
    const isTvDoc = reqUrl && reqUrl.indexOf('/tv') === 0 && reqUrl.indexOf('/tv_config') === -1;

    if (isTvDoc) {
        // Remove YouTube's meta CSP so our Cobalt-compatible HTTP CSP header governs the document
        text = text.replace(
            /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy(?:-Report-Only)?["'][^>]*>/gi,
            ''
        );

        // Inject our network + pageOrigin shim right after <body> so it runs BEFORE kabuki boots
        const pagePatchTag = '<script>' + buildPagePatchScript(activeOrigin) + '</script>';
        if (/<body[^>]*>/i.test(text)) {
            text = text.replace(/<body[^>]*>/i, function (openTag) {
                return openTag + pagePatchTag;
            });
        } else {
            text = pagePatchTag + text;
        }

        // Inject TizenTube userscript inside <body> (Cobalt drops tags appended past </html>)
        const userScriptTag = '<script src="https://cdn.jsdelivr.net/npm/@foxreis/tizentube/dist/userScript.js?ver=' +
            Date.now() +
            '" onload="window.__tizentubePageLog&&window.__tizentubePageLog(\'userscript: loaded\')" ' +
            'onerror="window.__tizentubePageLog&&window.__tizentubePageLog(\'userscript: load-error\')"></script>';
        text = text.indexOf('</body>') !== -1
            ? text.replace('</body>', userScriptTag + '</body>')
            : (text + userScriptTag);
    }

    return rewriteStaticHosts(text, activeOrigin);
}

module.exports = {
    upgradeGoogleScheme: upgradeGoogleScheme,
    buildPagePatchScript: buildPagePatchScript,
    rewriteStaticHosts: rewriteStaticHosts,
    rewriteReverseProxyText: rewriteReverseProxyText
};
