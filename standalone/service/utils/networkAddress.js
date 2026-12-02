"use strict";

const os = require('os');

const FRESH_FOR_MS = 5000;
let cachedAt = 0;
let cachedSnapshot = null;

function normalizeIp(addr) {
    if (!addr) return '';
    let ip = String(addr).trim();
    if (ip.indexOf('::ffff:') === 0) {
        ip = ip.slice(7);
    }
    const zoneIdx = ip.indexOf('%');
    if (zoneIdx !== -1) {
        ip = ip.slice(0, zoneIdx);
    }
    return ip.toLowerCase();
}

function readInterfacesSnapshot() {
    const interfaces = os.networkInterfaces() || {};
    const lanIpv4 = [];
    const lanIpv6 = [];
    const allIps = new Set(['127.0.0.1', '::1']);
    const details = [];

    Object.keys(interfaces).forEach(function (name) {
        const entries = interfaces[name] || [];
        entries.forEach(function (entry) {
            if (!entry || !entry.address) return;
            const ip = normalizeIp(entry.address);
            const isV4 = entry.family === 'IPv4' || entry.family === 4;
            const isV6 = entry.family === 'IPv6' || entry.family === 6;
            allIps.add(ip);
            details.push({
                iface: name,
                address: ip,
                family: isV4 ? 'IPv4' : (isV6 ? 'IPv6' : String(entry.family)),
                internal: !!entry.internal
            });
            if (!entry.internal && isV4 && ip.indexOf('169.254.') !== 0) {
                lanIpv4.push({ iface: name, address: ip });
            } else if (!entry.internal && isV6 && ip.indexOf('fe80:') !== 0) {
                lanIpv6.push({ iface: name, address: ip });
            }
        });
    });

    // Prefer ethernet/wifi standard interface names deterministically
    lanIpv4.sort(function (a, b) {
        const rank = function (iface) {
            if (/^eth/i.test(iface)) return 0;
            if (/^en/i.test(iface)) return 1;
            if (/^wlan|^wl/i.test(iface)) return 2;
            return 3;
        };
        const diff = rank(a.iface) - rank(b.iface);
        return diff !== 0 ? diff : a.address.localeCompare(b.address);
    });

    return {
        lanIpv4: lanIpv4.map(function (item) { return item.address; }),
        lanIpv6: lanIpv6.map(function (item) { return item.address; }),
        allIps: allIps,
        details: details
    };
}

function invalidateCache() {
    cachedAt = 0;
    cachedSnapshot = null;
}

function getSnapshot(force) {
    const now = Date.now();
    if (!force && cachedSnapshot && (now - cachedAt) < FRESH_FOR_MS) {
        return cachedSnapshot;
    }
    cachedAt = now;
    cachedSnapshot = readInterfacesSnapshot();
    return cachedSnapshot;
}

function getLanIpv4Addresses(force) {
    return getSnapshot(force).lanIpv4.slice();
}

function getPrimaryServiceAddress(force) {
    const list = getLanIpv4Addresses(force);
    return list.length > 0 ? list[0] : '127.0.0.1';
}

function isLoopbackIp(rawAddr) {
    const ip = normalizeIp(rawAddr);
    return ip === '::1' || ip.indexOf('127.') === 0;
}

function isLocalClient(rawAddr) {
    const ip = normalizeIp(rawAddr);
    if (!ip) return false;
    if (isLoopbackIp(ip)) return true;
    const snap = getSnapshot(false);
    if (snap.allIps.has(ip)) return true;
    // Re-check fresh in case DHCP just updated the TV address
    const fresh = getSnapshot(true);
    return fresh.allIps.has(ip);
}

function isSameLanSubnet(rawAddr) {
    const ip = normalizeIp(rawAddr);
    if (!ip) return false;
    if (isLocalClient(ip)) return true;
    const parts = ip.split('.');
    if (parts.length !== 4) return false;
    const prefix = parts[0] + '.' + parts[1] + '.' + parts[2] + '.';
    const lanList = getLanIpv4Addresses(false);
    for (let i = 0; i < lanList.length; i++) {
        if (lanList[i].indexOf(prefix) === 0) return true;
    }
    return false;
}

function watchAddressChanges(onChange, intervalMs) {
    let lastKey = getLanIpv4Addresses(true).join(',');
    const timer = setInterval(function () {
        try {
            const current = getLanIpv4Addresses(true);
            const key = current.join(',');
            if (key !== lastKey) {
                const previous = lastKey;
                lastKey = key;
                onChange(current, previous);
            }
        } catch (e) {
            // Never crash the service on interface poll errors
        }
    }, intervalMs || 10000);
    if (timer && typeof timer.unref === 'function') {
        timer.unref();
    }
    return timer;
}

module.exports = {
    normalizeIp: normalizeIp,
    invalidateCache: invalidateCache,
    getSnapshot: getSnapshot,
    getLanIpv4Addresses: getLanIpv4Addresses,
    getPrimaryServiceAddress: getPrimaryServiceAddress,
    isLoopbackIp: isLoopbackIp,
    isLocalClient: isLocalClient,
    isSameLanSubnet: isSameLanSubnet,
    watchAddressChanges: watchAddressChanges
};
