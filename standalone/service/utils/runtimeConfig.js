"use strict";

const path = require('path');

// Build-time overridable runtime configuration.
// Production defaults match upstream TizenTube Cobalt 2.1.1; experimental builds override
// ports and /home/owner/share paths so the protected production installation is never touched.
const DEFAULT_CONFIG = {
    profile: 'prod',
    releaseTag: '2.1.1-S90F-T10-r1',
    mitmPort: 8101,
    reversePort: 8100,
    enableReverseProxyOnCobalt: true,
    enableIpv6: false,
    contentDir: '/home/owner/share/tizentube-content',
    caCertPath: '/home/owner/share/tizentube-ca.crt',
    caKeyPath: '/home/owner/share/tizentube-ca.key',
    certCacheDir: '/home/owner/share',
    certCachePrefix: 'tizentube-cert-',
    bootRelativeUrl: 'tizentube/boot.html',
    allowLanHealthRead: true,
    strictClientLockdown: true
};

let overrides = {};
try {
    overrides = require('../runtime-config.json');
} catch (e) {
    overrides = {};
}

const config = Object.assign({}, DEFAULT_CONFIG, overrides);

// Optional environment variable overrides for local offline testing
if (process.env.TT_MITM_PORT) config.mitmPort = Number(process.env.TT_MITM_PORT);
if (process.env.TT_REVERSE_PORT) config.reversePort = Number(process.env.TT_REVERSE_PORT);
if (process.env.TT_CONTENT_DIR) config.contentDir = process.env.TT_CONTENT_DIR;
if (process.env.TT_CA_CERT_PATH) config.caCertPath = process.env.TT_CA_CERT_PATH;
if (process.env.TT_CA_KEY_PATH) config.caKeyPath = process.env.TT_CA_KEY_PATH;
if (process.env.TT_CERT_CACHE_DIR) config.certCacheDir = process.env.TT_CERT_CACHE_DIR;
if (process.env.TT_ENABLE_IPV6 === '1') config.enableIpv6 = true;
if (process.env.TT_STRICT_LOCKDOWN === '0') config.strictClientLockdown = false;

config.certCacheFile = function (hostname) {
    return path.join(config.certCacheDir, config.certCachePrefix + hostname + '.json');
};

module.exports = config;
