# TizenTube — Samsung S90F / Tizen 10 DHCP-Independent Edition

<p align="center">
    <img width="600px" src=".github/assets/TizenTube Standalone Banner.png" alt="TizenTube Standalone Banner">
    <br>
    <sub>Original TizenTube project by <a href="https://github.com/reisxd">@reisxd</a> · Logo and banner by <a href="https://github.com/Zyborg777">@Zyborg777</a></sub>
</p>

> **Modified Fork Notice (GPL-3.0 §5a):** This repository is an independent, modified fork of [reisxd/TizenTube](https://github.com/reisxd/TizenTube) (`v2.1.1` / `f99945a`), updated in December 2026 to run reliably on **Samsung 2025 OLED TVs (Samsung S90F)** running **Tizen 10.0** without hardcoded TV LAN IP addresses, external proxies, or a running PC.

---

## Table of Contents

1. [Overview](#overview)
2. [Differences from Official TizenTube 2.1.1](#differences-from-official-tizentube-211)
3. [Architecture: DHCP-Independent Reverse Proxy](#architecture-dhcp-independent-reverse-proxy)
4. [Automatic Proxy Service Startup (Tizen 10 `wrt:service`)](#automatic-proxy-service-startup-tizen-10-wrtservice)
5. [Two-Package Concept: Starter (`TizenTube`) + Engine (`TizenTube Engine`)](#two-package-concept-starter-tizentube--engine-tizentube-engine)
6. [Regular Native Cobalt Slot (`com.samsung.tv.cobalt-yt`)](#regular-native-cobalt-slot-comsamsungtvcobalt-yt)
7. [Per-Launch Dynamic IP Discovery](#per-launch-dynamic-ip-discovery)
8. [Build, Signing, and Installation Guide](#build-signing-and-installation-guide)
9. [Confirmed Compatibility](#confirmed-compatibility)
10. [Automated Offline Tests](#automated-offline-tests)
11. [Known Limitations](#known-limitations)
12. [Pending Long-Term Tests](#pending-long-term-tests)
13. [Syncing Future Upstream Updates](#syncing-future-upstream-updates)
14. [License & Credits](#license--credits)

---

## Overview

**TizenTube** enhances the YouTube TV experience on Samsung Smart TVs with ad blocking, SponsorBlock, DeArrow, playback speed control, video queuing, and UI customization.

On **Samsung S90F (2025) / Tizen 10.0 (Firmware 2104)**, official TizenTube Cobalt 2.1.1 fails with network errors because:

1. **Cobalt 25 cannot reach any loopback address** (`127.0.0.1`, `127.0.0.2`, `127.0.0.3`, `localhost`, `[::1]`) of a Tizen Web Service (empirically verified via a 6-case loopback test matrix: `0` connections on all loopback addresses, full connectivity only on the TV's live LAN IPv4 address).
2. **Hardcoding the TV's LAN IP** into `--proxy=http://<TV_IP>:8101` works only until the router's DHCP server assigns a new IP address.
3. **Tizen 9/10 `wrt-service` (Node 20 in a VM wrapper)** fails to load `ncc` bundles without a CommonJS compatibility banner, and Cobalt native wrappers do not reliably wake web services via `on-boot` / `launchAppControl` alone.

This fork solves all of those issues **entirely on the TV**, with zero external infrastructure and no static IP baked into the WGT packages.

---

## Differences from Official TizenTube 2.1.1

| Area | Official TizenTube 2.1.1 | This Fork (`v2.1.1-s90f-t10-r1`) |
|---|---|---|
| **TV IP handling** | Static `--proxy=http://127.0.0.2:8101` (blocked on S90F/Tizen 10) | **DHCP-independent** dynamic `boot.html` + live TV LAN reverse proxy (`:8100`) |
| **Per-start IP refresh** | Not available | Mandatory `GET /__tizentube/prepare` on **every launch** (no playback polling) |
| **Tizen 10 service start** | Relies on `on-boot` / `launchAppControl` | Companion Starter using `import('wrt:service')` with GC-safe reference |
| **Node 20 `wrt-service` VM** | Crashes without CommonJS globals / `tizen` guard | CommonJS compat banner (`build-service.js`) + `typeof tizen` guard (`injector.js`) |
| **Cobalt 25 playback & attestation** | `userScript.js` proxy hooks only activate on `localhost:8099` | Inline `<body>` Cobalt shim (`originRewrite` + `pageOrigin` → `https://www.youtube.com`) enabling first-party `/api/jnn/v1/GenerateIT` & `SABR: ok` |
| **Userscript loading** | External HTTPS `cdn.jsdelivr.net` script tag | Served **same-origin** via `/__tizentube/userScript.js` with in-memory cache |
| **CORS & CSP** | Wildcard `*` CORS; CSP missing on `302` redirects | Credentialed CORS (`Origin` echo + `Access-Control-Allow-Credentials: true`), Cobalt CSP middleware on all responses incl. `302`, `allow.mixedcontent=true` |
| **Network security** | Open listener on `0.0.0.0` | **Strict TV-only client lockdown** (`HTTP 403` for external LAN hosts on proxy/bypass/prepare routes) + Google host allowlist |
| **MITM fallback hardening** | Synchronous cert gen, terminates all `*.youtube.com` | Listen-first startup, disk cert cache with clock/1970 check, subdomain tunneling, IPv4-first DNS |

---

## Architecture: DHCP-Independent Reverse Proxy

Instead of baking a static `--proxy=http://<TV_IP>:8101` into `config.xml`, the Cobalt container boots a dynamically generated local page inside its staged `--content` directory:

```text
--base_url=file:///tizentube/boot.html --content=/home/owner/share/tizentube-content --dial_name=TizenTube --use_eden
```

```text
[User opens "TizenTube" Starter (xvvl3S1TTL)]
        │
        ├─ 1. Reads live TV LAN IP (webapis.network + tizen.systeminfo)
        ├─ 2. Starts ProxyService via wrt:service (if not running)
        ├─ 3. Calls GET http://<TV_LAN_IP>:8100/__tizentube/prepare
        │        └─ Proxy clears interface cache, reads os.networkInterfaces(),
        │           atomically rewrites <content>/web/tizentube/boot.html
        ├─ 4. Verifies GET http://<TV_LAN_IP>:8100/__tizentube/ping
        └─ 5. Launches "TizenTube Engine" (xvvl3S1TT1 / com.samsung.tv.cobalt-yt)
                 └─ Starter self-exits after 5 s; ProxyService stays running

[Cobalt loads file:///tizentube/boot.html]
        │
        └─ Probes live TV LAN IP → replaces location with:
           http://<TV_LAN_IP>:8100/tv?env_hideWatermark=true
                 │
                 ├─ Inline <body> shim patches fetch / XHR / script.src / sendBeacon
                 │  and presents window.location & document.URL as https://www.youtube.com
                 ├─ Same-origin /__tizentube/userScript.js loads @foxreis/tizentube
                 ├─ First-party POST /api/jnn/v1/GenerateIT mints valid PO token
                 └─ googlevideo.com SABR/UMP media streams route via /cors-bypass/
                    with credentialed CORS and keep-alive agents (no idle timeout)
```

### Security Model
- The reverse proxy binds `0.0.0.0:8100` because Cobalt on Tizen 10 can only connect via the TV's LAN IPv4 interface.
- **Strict Client Lockdown:** Every proxy, `/cors-bypass/`, `/__tizentube/prepare`, `/__tizentube/userScript.js`, and `/__tizentube/page-log` request checks `req.socket.remoteAddress` against the TV's own local/LAN IP addresses. Any external LAN client receives **`HTTP 403 Forbidden`**.
- **Upstream Host Allowlist:** `/cors-bypass/` only permits Google/YouTube media, static, and attestation domains (`*.youtube.com`, `*.googlevideo.com`, `*.gstatic.com`, `*.ggpht.com`, `*.googleusercontent.com`, `*.googleapis.com`, `*.google.com`, `cdn.jsdelivr.net`, `sponsor.ajay.app`, `dearrow-thumb.ajay.app`).

---

## Automatic Proxy Service Startup (Tizen 10 `wrt:service`)

On Tizen 9/10, Cobalt native-wrapper apps do not execute their own HTML/JS entrypoint and cannot reliably wake a bundled web service on their own.

The companion Starter web app (`standalone/starter/`) uses Tizen's ES module service API:

```js
const { Service } = await import("wrt:service");
svc = svc || new Service(serviceId);
await svc.start();
```

Key Tizen 10 reliability details implemented in `standalone/starter/`:
- Keeps the `Service` object referenced globally (`svc`) so garbage collection cannot tear down the service while launching.
- Never calls `svc.stop()`; exits only the Starter UI (`exit()`) 5 seconds after Cobalt launches while `ProxyService` keeps running in the background.
- Includes `build-service.js` CommonJS runtime compatibility banner (`__dirname`, `__filename`, `module`, `exports`) for Node 20's `wrt-service` VM wrapper and guards `tizen.systeminfo` in `utils/injector.js`.

---

## Two-Package Concept: Starter (`TizenTube`) + Engine (`TizenTube Engine`)

Because Tizen 10 requires a Web App to reliably wake `wrt:service` and a separate Cobalt wrapper package to host YouTube, this edition installs **two cooperating packages**:

| Tile | Package / App ID | Role | Public Fork Icon |
|---|---|---|---|
| **`TizenTube`** | `xvvl3S1TTL.TizenTubeStarter` | **Main tile — launch & pin this one.** Starts `ProxyService`, refreshes live IP & `boot.html`, runs health check, launches Cobalt, self-exits. | Neutral TizenTube icon (`standalone/icon.png`) |
| **`TizenTube Engine`** | `xvvl3S1TT1.TizenTubeStandalone` | **Internal Cobalt container — do not launch directly.** Hosts YouTube inside `com.samsung.tv.cobalt-yt`. | Neutral grayscale icon with gear badge (`standalone/icon-engine.png`) |

> **Tip for the Smart Hub Home Bar:** Pin **only** the `TizenTube` Starter tile (`xvvl3S1TTL`) to your Home bar. Leave `TizenTube Engine` (`xvvl3S1TT1`) installed in *Downloaded Apps* (do **not** uninstall it, or the Starter will have no Cobalt target to launch).

---

## Regular Native Cobalt Slot (`com.samsung.tv.cobalt-yt`)

This fork intentionally keeps the regular native YouTube Cobalt slot:

```xml
<tizen:metadata key="http://samsung.com/tv/metadata/pkgid" value="com.samsung.tv.cobalt"/>
<tizen:metadata key="http://samsung.com/tv/metadata/nativeID" value="com.samsung.tv.cobalt-yt"/>
```

`com.samsung.tv.cobalt-app-test` is **not** used in production. Keeping `com.samsung.tv.cobalt-yt` preserves full native 4K/HDR/codec support and regular YouTube Cobalt behavior. With `background-support="disable"` on the Cobalt container, exiting TizenTube cleanly closes the container instead of suspending a stale instance.

---

## Per-Launch Dynamic IP Discovery

- No permanent background IP polling runs during playback.
- On **every** launch of `TizenTube` (`xvvl3S1TTL`), the Starter waits up to 15 s for a valid non-link-local TV LAN IPv4 address (for standby/cold-boot recovery) and unconditionally calls `GET http://<TV_LAN_IP>:8100/__tizentube/prepare` — **even if `ProxyService` is already running**.
- `/__tizentube/prepare` invalidates the interface cache, re-reads `os.networkInterfaces()`, drops pooled sockets if the IP changed, and atomically rewrites `/home/owner/share/tizentube-content/web/tizentube/boot.html` (`.tmp` + `rename`).
- Only after `GET /__tizentube/ping` passes on the active `primaryAddress` does the Starter launch `xvvl3S1TT1.TizenTubeStandalone`.

---

## Build, Signing, and Installation Guide

For the Samsung Odyssey OLED G8 (G80SD), see the [G8 deployment and verification guide](docs/G8-Deployment.md).

### Prerequisites

- **Node.js 18+ / 20+** and **npm**
- **Tizen Studio CLI / SDB** (e.g., SDB `4.2.36`, Tizen SDK 10.0)
- A valid **Samsung Partner Distributor Certificate** bound to your TV's DUID (Author + Samsung Partner Distributor profile)
- **Developer Mode** enabled on the Samsung TV, with your PC's IP configured as Host PC IP

> **Important (DHCP Notice):** Your TV's IP address is assigned dynamically via DHCP by your router and may change over time. **Always check your TV's current IP address first** (on the TV under *Settings → Connection → Network → Network Status*, or in your router's DHCP lease table) before running `sdb connect <TV_LAN_IP>:26101`. The WGT packages themselves do **not** contain any hardcoded TV IP.

### 1. Build the Service Bundle

```bash
cd standalone/service
npm ci
npm run build
```

This transpiles with Babel, bundles with `@vercel/ncc` into `standalone/service/dist/index.js`, and prepends the Tizen 9/10 CommonJS VM compatibility banner.

### 2. Run the Offline Verification Suite

```bash
node --test standalone/service/test/offline-suite.test.js
```

All **6 tests** must pass before packaging.

### 3. Stage, Sign, and Package Both WGTs

You must package and sign **two** WGT directories with your own Samsung Partner certificate profile:

1. **Starter WGT (`xvvl3S1TTL.TizenTubeStarter`):**
   - `config.xml` ← `standalone/starter/config.xml`
   - `index.html` ← `standalone/starter/index.html`
   - `starter-config.js` ← `standalone/starter/starter-config.js`
   - `icon.png` ← `standalone/icon.png`
   - `service/dist/index.js` ← `standalone/service/dist/index.js`
2. **Engine WGT (`xvvl3S1TT1.TizenTubeStandalone`):**
   - `config.xml` ← `standalone/config.xml`
   - `index.html` ← `standalone/index.html`
   - `icon-engine.png` ← `standalone/icon-engine.png`
   - `service/dist/index.js` ← `standalone/service/dist/index.js`

Sign each staged directory using Tizen Studio (`tizen package -t wgt -s <YOUR_PROFILE>`) or a local Tizen WGT signer. **Never commit signed `.wgt` files, `.p12` certificates, or passwords.**

### 4. Install onto Your Samsung TV via SDB

First determine your TV's current DHCP IP address (`<TV_LAN_IP>`), then connect and install both WGTs:

```bash
sdb connect <TV_LAN_IP>:26101

sdb -s <TV_LAN_IP>:26101 push TizenTube-Starter-signed.wgt /home/owner/share/tmp/sdk_tools/tmp/
sdb -s <TV_LAN_IP>:26101 shell 0 vd_appinstall xvvl3S1TTL.TizenTubeStarter /home/owner/share/tmp/sdk_tools/tmp/TizenTube-Starter-signed.wgt

sdb -s <TV_LAN_IP>:26101 push TizenTube-Engine-signed.wgt /home/owner/share/tmp/sdk_tools/tmp/
sdb -s <TV_LAN_IP>:26101 shell 0 vd_appinstall xvvl3S1TT1.TizenTubeStandalone /home/owner/share/tmp/sdk_tools/tmp/TizenTube-Engine-signed.wgt
```

Verify the launch and service health:

```bash
sdb -s <TV_LAN_IP>:26101 shell 0 execute xvvl3S1TTL.TizenTubeStarter
curl http://<TV_LAN_IP>:8100/__tizentube/ping
```

*(External LAN clients receive `HTTP 403` on `/tv` and `/__tizentube/prepare`, while read-only `/__tizentube/ping` and `/__tizentube/diag` remain accessible from the same LAN subnet by default and can be disabled via `runtime-config.json`.)*

---

## Confirmed Compatibility

Verified live on hardware:
- **TV Model:** Samsung S90F OLED (2025)
- **OS / Runtime:** Tizen `10.0`, Cobalt `25.lts.40.1035033-gold` (V8), `org.tizen.chromium-efl.wrt-service` (`Node.js v20.18.1`)
- **Firmware:** `2104`
- **Verified Live:**
  - Automatic `ProxyService` startup via `wrt:service` + Starter self-exit
  - Dynamic IP discovery & atomic `boot.html` update via `/__tizentube/prepare`
  - `locationForged=true` on Cobalt 25, zero page JS errors
  - Same-origin `@foxreis/tizentube` loading (`GET /__tizentube/userScript.js → 200`)
  - First-party PO-token attestation (`POST /api/jnn/v1/GenerateIT → 200`)
  - Real video playback with SABR/UMP streaming (`googlevideo.com` `POST 200 application/vnd.yt-ump`, `20/20 SABR: ok`, `watchtime`/`qoe` `204`)
  - Strict client lockdown (`HTTP 403` for external LAN devices)
  - Clean return via Home button and repeated launches without black screen

---

## Automated Offline Tests

`standalone/service/test/offline-suite.test.js` runs **6 automated Node.js tests** (`node --test`):

1. **CommonJS VM banner check** on built `dist/index.js`.
2. **Page-origin & runtime network shim VM test:** Verifies `window.location` spoofing (`https://www.youtube.com`), navigation mapping back to the real LAN origin, `fetch`/`XHR`/`HTMLScriptElement.src` redirection to `/cors-bypass/` without double-prefixing, same-origin `/__tizentube/userScript.js` injection inside `<body>`, and zero destructive JS mutation (`this.scheme="https"` preserved).
3. **`boot.html` generator test:** Verifies Cobalt CSP (`h5vcc-location-src`, `connect-src`) and dynamic candidate origins.
4. **TV-only client lockdown test:** Verifies IPv4 / IPv4-mapped IPv6 normalization and rejection of external LAN clients (`198.51.100.42`).
5. **Hardened MITM fallback test:** Verifies listen-first startup (< 500 ms), `/__tizentube/ping` & `/__tizentube/diag`, disk cert caching, and subdomain tunneling.
6. **End-to-end Node 20 VM & simulated DHCP IP-change test:** Evaluates `dist/index.js` in a sandboxed `vm.runInNewContext` without CommonJS/Tizen globals, simulates a live DHCP IP change (`192.0.2.10` → `192.0.2.20`) while the proxy is already running, verifies `/__tizentube/prepare` atomically rewrites `boot.html`, verifies `Content-Security-Policy` on `302 /tv` redirects, credentialed CORS (`Access-Control-Allow-Origin` echo + `Access-Control-Allow-Credentials: true`), and `/__tizentube/page-log`.

---

## Known Limitations

- **Login persistence on DHCP IP change:** Because Architecture A serves YouTube on `http://<TV_LAN_IP>:8100`, cookies and localStorage are bound to that HTTP origin. As long as the TV retains its LAN IP, sign-in persists across restarts. If the router assigns a brand-new IP via DHCP, YouTube will work immediately without reinstalling anything, but you will need to sign in once on the new origin.
- **Samsung remote YouTube shortcut button:** The dedicated YouTube button on Samsung remotes is hardcoded in firmware to official YouTube (`111299001912`) and cannot be remapped on stock Tizen. Launch TizenTube from the pinned `TizenTube` tile on your Home bar instead. Keep stock YouTube installed; if it is accidentally opened in the background, close it with a long press on **Back** before opening TizenTube.
- **Two app entries in Downloaded Apps:** Both `TizenTube` (Starter) and `TizenTube Engine` (Cobalt container) must stay installed; only `TizenTube` needs to be pinned to the Home bar.
- **Smart Hub icon caching:** Updating an existing package in-place with the same version (`2.1.1`) may keep the previous icon cached in Smart Hub until a TV standby/restart refresh.

---

## Pending Long-Term Tests

The following real-world scenarios are designed and supported by the architecture (and covered by offline simulations where possible), but still require long-term soaking on hardware:

- Full power-off cold boot (unplugged from mains) and automatic `waitForLanIp` + `wrt:service` recovery
- Multi-hour / overnight standby resume
- Real router DHCP lease reassignment to a new IPv4 address
- Extended 4K / HDR / 60 fps *Stats for Nerds* soak (VP9/AV1, dropped frames, seeking/scrubbing) and DRM/purchased movies

---

## Syncing Future Upstream Updates

To pull future updates from `reisxd/TizenTube` without force-pushing:

```bash
git remote add upstream https://github.com/reisxd/TizenTube.git
git fetch upstream
git checkout main
git merge --ff-only upstream/main
git push origin main

git checkout feat/s90f-tizen10-optimization
git merge main
# Resolve any conflicts, rebuild service, and verify:
cd standalone/service && npm run build && node --test test/offline-suite.test.js
```

---

## License & Credits

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see [LICENSE](./LICENSE). All original upstream copyright notices are preserved verbatim.

### Credits & References
- **[reisxd/TizenTube](https://github.com/reisxd/TizenTube)** (GPL-3.0) — Original TizenTube standalone app, userscript (`@foxreis/tizentube`), and community PRs/Issues that informed this work:
  - PR `#767` (Tizen 9/10 CommonJS VM compatibility banner)
  - PR `#760` (Subdomain tunneling for Voice Search / non-root `*.youtube.com` hosts)
  - PR `#775` (Tizen 9/10 `wrt:service` Starter pattern & GC reference retention)
  - PR `#770` (Cobalt slot isolation analysis — used only for isolated testing, intentionally excluded from production)
  - Issues `#695`, `#702`, `#738`, `#771` (Tizen 10 loopback restrictions, IPv4-first DNS, cold-start cert timing)
- **[SushyDev/tizen-youtube](https://github.com/SushyDev/tizen-youtube)** (GPL-3.0) — Crucial architectural insights for Cobalt 25 / Tizen 10 reverse-proxy operation, `pageOrigin` location presentation for first-party `/api/jnn/v1/GenerateIT` attestation, `originRewrite` runtime hooks, credentialed CORS handling, Cobalt CSP middleware, keep-alive agents, `STREAM_PROTECTION_STATUS` diagnostics, and issues/PRs `#56`, `#57`, `#66`, `#68`, `#101`, `#107`, `#112`.
- **[cgrkz/tizentube-cobalt-coldstart-fix](https://github.com/cgrkz/tizentube-cobalt-coldstart-fix)** (GPL-3.0) — Listen-first startup and cached certificate design for MITM fallback mode.
- **[@Zyborg777](https://github.com/Zyborg777)** — Original TizenTube logo and banner assets.
