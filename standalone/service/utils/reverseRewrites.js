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

// Single-pass safe rewriter: NEVER double-prefixes URLs that already start with /cors-bypass/
function rewriteReverseProxyText(text, reqUrl, activeOrigin, activeHostOnly) {
    if (!text) return text;
    const proxyPrefix = activeOrigin + '/cors-bypass/';
    const escapedPrefix = proxyPrefix.replace(/\//g, '\\/');
    const isTvDoc = reqUrl && reqUrl.indexOf('/tv') === 0 && reqUrl.indexOf('/tv_config') === -1;

    if (isTvDoc) {
        text = text.replace(
            /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy(?:-Report-Only)?["'][^>]*>/gi,
            ''
        );
        // Ensure kabuki and player route innertube API calls to our dynamic origin
        if (text.indexOf('"INNERTUBE_HOST_OVERRIDE"') === -1) {
            text = text.replace(
                '"INNERTUBE_CONTEXT_CLIENT_NAME"',
                '"INNERTUBE_HOST_OVERRIDE":' + JSON.stringify(activeOrigin) + ',"INNERTUBE_CONTEXT_CLIENT_NAME"'
            );
        }
        const injectTag = '<script src="https://cdn.jsdelivr.net/npm/@foxreis/tizentube/dist/userScript.js?ver=' + Date.now() + '"></script>';
        // Cobalt drops scripts appended past </html>; inject inside <body>
        text = text.indexOf('</body>') !== -1
            ? text.replace('</body>', injectTag + '</body>')
            : (text + injectTag);
    }

    // Helper: replace matching URLs only if NOT already preceded by /cors-bypass/ (plain or JSON-escaped)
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

    // 1. SABR streaming URL in /youtubei/v1/player responses
    text = prefixIfNeeded(
        text,
        /"serverAbrStreamingUrl":"(https?:\\?\/\\?\/[^"]+)"/g,
        function (whole, rawUrl) {
            const isEsc = rawUrl.indexOf('\\/') !== -1;
            const normalized = rawUrl.replace(/^http:/i, 'https:');
            return '"serverAbrStreamingUrl":"' + (isEsc ? escapedPrefix : proxyPrefix) + normalized + '"';
        }
    );

    // 2. Googlevideo media & redirector URLs (plain, JSON-escaped, protocol-relative)
    text = prefixIfNeeded(
        text,
        /https?:\/\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g,
        function (m, sub) { return proxyPrefix + 'https://' + sub + '.googlevideo.com'; }
    );
    text = prefixIfNeeded(
        text,
        /https?:\\\/\\\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g,
        function (m, sub) { return escapedPrefix + 'https:\\/\\/' + sub + '.googlevideo.com'; }
    );
    text = prefixIfNeeded(
        text,
        /"\/\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g,
        function (m, sub) { return '"' + proxyPrefix + 'https://' + sub + '.googlevideo.com'; }
    );

    // 3. Static Google hosts (www.gstatic.com, fonts.gstatic.com, yt3.ggpht.com, yt3.googleusercontent.com, clients1.google.com, s.youtube.com)
    text = prefixIfNeeded(
        text,
        /https?:\/\/((?:www|fonts)\.gstatic\.com|yt3\.ggpht\.com|yt3\.googleusercontent\.com|clients1\.google\.com|s\.youtube\.com)/g,
        function (m, host) { return proxyPrefix + 'https://' + host; }
    );
    text = prefixIfNeeded(
        text,
        /https?:\\\/\\\/((?:www|fonts)\.gstatic\.com|yt3\.ggpht\.com|yt3\.googleusercontent\.com|clients1\.google\.com|s\.youtube\.com)/g,
        function (m, host) { return escapedPrefix + 'https:\\/\\/' + host; }
    );
    text = prefixIfNeeded(
        text,
        /(["'(])\/\/((?:www|fonts)\.gstatic\.com|yt3\.ggpht\.com|yt3\.googleusercontent\.com|clients1\.google\.com)/g,
        function (m, lead, host) { return lead + proxyPrefix + 'https://' + host; }
    );

    // 4. BotGuard / PO-Token Attestation endpoints (jnn-pa.googleapis.com and www.google.com/js/th/)
    text = prefixIfNeeded(
        text,
        /(?:https?:)?((?:\\?\/){2})(jnn-pa\.googleapis\.com|www\.google\.com(?=\\?\/js\\?\/th\\?\/))/g,
        function (whole, slashes, host) {
            const isEsc = slashes.indexOf('\\') !== -1;
            return (isEsc ? escapedPrefix : proxyPrefix) + 'https:' + slashes + host;
        }
    );

    // 5. YouTube origin & history fixes
    text = text.replace(
        'Set(["www.youtube.com","accounts.google.com"]);',
        'Set(["www.youtube.com", "accounts.google.com", "localhost", "' + activeHostOnly + '"]);'
    );
    text = text.replace(
        /:document\.location\.toString\(\)/g,
        ':document.location.toString().replace("' + activeOrigin + '", "https://www.youtube.com")'
    );
    text = text.replace(
        /euri:[^,]+,/g,
        'euri:document.location.toString().replace("' + activeOrigin + '", "https://www.youtube.com"),'
    );
    text = text.replace(/this\.scheme="https"/, 'this.scheme="http"');
    text = text.replace(
        /=window\.location\.href;/,
        '=window.location.href.replace("' + activeOrigin + '", "https://www.youtube.com");'
    );
    text = text.replace(
        /=document\.location\.href/,
        '=document.location.href.replace("' + activeOrigin + '", "https://www.youtube.com")'
    );

    return text;
}

module.exports = {
    upgradeGoogleScheme: upgradeGoogleScheme,
    rewriteReverseProxyText: rewriteReverseProxyText
};
