# TizenTube auf dem Odyssey OLED G8

## Geräte und Netzwerk

Das Zielgerät ist der Odyssey OLED G8 (G80SD, `LS32DG802SUXEN`), Firmware 2140 laut Gerätestand, unter `10.168.168.120`. Die Samsung-API auf Port 8001 meldete den Developer Mode aktiv und den Firmwarewert als `Unknown`. SDB meldete Tizen 9.0, ARMv7 (32 Bit) und eingeschränkte Shell- und Log-Funktionen. Der User-Agent beim echten YouTube-Start zeigte `Tizen/9.0/2025.20.1034877` und `Cobalt/25.lts.30.1034943-gold`. Samsung führt die reguläre Web-Engine für Tizen 9.0 als Chromium M120 und für Tizen 10.0 als M130. [Samsung Web Engine Specifications](https://developer.samsung.com/smarttv/develop/specifications/web-engine-specifications.html)

Der Windows-PC erreicht den G8 über `10.168.168.119`. Bei der ursprünglichen Developer Host IP `127.0.0.1` antworteten ICMP und die HTTP-API. TCP 26101 nahm Verbindungen an, der SDB-Handshake schlug jedoch fehl. Nach Eintrag der Windows-IP am G8 und erneutem Verbindungsversuch war der G8 als `10.168.168.120:26101` verbunden. Die Developer Host IP steuert die Berechtigung für SDB. Die produktive TizenTube-Konfiguration ermittelt die Adresse des Monitors beim Start selbst.

Der Samsung S90F unter `10.168.168.142` blieb während der G8-Arbeiten unverändert. Als Quelle diente der anhand von SHA-256 geprüfte S90F-Produktivstand `2.1.1-S90F-T10-r1` im Verzeichnis `backups/TizenTube-2.1.1-S90F-T10-r1-stable/wgt`.

## Pakete und Signatur

| Rolle | Paket-ID | App-ID | WGT-Version |
|---|---|---|---|
| Cobalt Engine | `xvvl3S1TT1` | `xvvl3S1TT1.TizenTubeStandalone` | 2.1.1 |
| Starter | `xvvl3S1TTL` | `xvvl3S1TTL.TizenTubeStarter` | 2.1.1 |

Vor der Installation waren die beiden IDs in der G8-Inventarliste nicht vorhanden. TizenBrew Standalone und die offizielle YouTube-App waren vorhanden. Ob die früher sichtbare TizenTube-Instanz ein TizenBrew-Modul war, ist ungeklärt.

Das S90F-Distributor-Zertifikat deckt die G8-DUID nicht ab. Das separate Samsung-TV-Profil `G8-TizenTube` verwendet das bestehende Author-Zertifikat (Ablauf 31. Juli 2027) und einen neuen, an die G8-DUID gebundenen Partner-Distributor (Ablauf 12. Dezember 2027). Im Certificate Manager wurde anschließend `S90F-Recovery` wieder als Standardprofil ausgewählt. Die Distributor-PIN ist lokal per Windows-DPAPI an das Benutzerkonto gebunden.

Beide für den G8 signierten Archive verifizieren den ursprünglichen Inhalt inklusive Icon bytegenau. Es gibt für diese Auslieferung dieselbe Anwendungslogik und gerätespezifische Distributor-Signaturen. Das lokale Ausgabeverzeichnis ist `tizentube-tizen10-dev/release/g8-2.1.1-r1` im Samsung-Arbeitsverzeichnis. Dort stehen beide WGTs und `SHA256SUMS.txt`.

## Wiederholung oder Update am G8

1. Falls SDB nach einem Neustart keine Verbindung herstellt, am G8 unter Home → Apps → App-Einstellungen → `12345` die IPv4-Adresse des PCs als Host PC IP eintragen und den G8 neu starten. Vorhandene Apps und Profile behalten.
2. In Windows PowerShell im Projektverzeichnis die G8-Konfiguration prüfen.

   ```powershell
   .\tools\Deploy-TizenTube.ps1 -TvIp 10.168.168.120 -Inspect
   ```

3. Beide geprüften Produktionspakete signieren und auf dem G8 installieren. `-SourceDir` ermöglicht die Angabe eines neueren, geprüften Release-Verzeichnisses mit passender `SHA256SUMS.txt`. Ohne `-OutputDir` verbleiben die signierten WGTs nur während der Installation im temporären Verzeichnis.

   ```powershell
   $cert = Join-Path $env:USERPROFILE 'SamsungCertificate\G8-TizenTube\distributor.p12'
   $pin = Join-Path $env:LOCALAPPDATA 'TizenBrewRecovery\g8-distributor-password.dpapi'
   .\tools\Deploy-TizenTube.ps1 -TvIp 10.168.168.120 -DistributorCertificate $cert -DistributorPasswordFile $pin -Start
   ```

   Ohne PIN-Datei fragt das Skript beim Start verdeckt nach dem Distributor-Passwort. Für eine neue Windows-Installation wird das Zertifikat mit dem zugehörigen Passwort benötigt. Bei einem abgelaufenen Distributor-Zertifikat im Samsung Certificate Manager ein neues Partner-Zertifikat für den G8 anfordern und dasselbe Author-Zertifikat verwenden.
4. Im G8-Launcher **TizenTube** öffnen. Das ist der Starter, der zuerst den Dienst vorbereitet und anschließend die Engine öffnet. **TizenTube Engine** ist das Begleitpaket.

Wenn beim Öffnen die normale YouTube-App erscheint, die **Zurück-Taste gedrückt halten**, bis YouTube vollständig geschlossen ist, und dann direkt die Kachel **TizenTube** öffnen. Die vorhandene Anwendung und die Engine nutzen den regulären nativen YouTube-Cobalt-Slot. Auf dem G8 blieben die Reverse- und Medien-Zähler im ersten Start bei null. Nach dem vollständigen Schließen der vorherigen Sitzung und Öffnen von TizenTube liefen die Anfragen nachweislich über den lokalen Dienst.

Für den täglichen Betrieb kann die Developer Host PC IP am G8 wieder auf `127.0.0.1` stehen. Dann ist für das nächste Deployment der vorübergehende Wechsel auf die aktuelle Windows-IPv4 erforderlich. Die interne Proxy-Adresse bleibt die LAN-IP des G8.

Das Skript verwendet wie das S90F-Deployment `sdb push` und `sdb shell 0 vd_appinstall`. Die Pakete werden vollständig signiert und geprüft, bevor der erste Installationsbefehl ausgeführt wird. Bei bereits installierter kompatibler Version führt das Skript eine Installation mit derselben Paket-ID aus. Bei einer abgelehnten Installation bricht es ab. Wahlweise prüft `-Inspect` das Inventar. `-WhatIf` erreicht die Geräteprüfung und hält vor Signatur und Upload an.

Für den S90F gilt weiterhin dessen bestehender Produktionsablauf im Samsung-Arbeitsverzeichnis über `Install-TizenTube-Optimized.ps1`. Das G8-Skript prüft das Modell und sperrt die bekannte IP des S90F.

## Prüfung

- SDB am PC 4.2.36. Der Gerätebefehl `vd_appinstall` meldete für beide Apps `install completed`; das Inventar bestätigte beide in Version 2.1.1.
- SDB bestätigte den Starter-Start. Die Samsung-API meldete die Engine anschließend als laufend.
- `GET http://10.168.168.120:8100/__tizentube/ping` bestätigte den geräteinternen Dienst in Node v18.18.2 und die richtige Laufzeitadresse. `prepareCount=1` und `bootPageWrites=4` bestätigten die Startvorbereitung. Bei der ersten Abfrage standen die Reverse- und Medien-Zähler auf null.
- Nach vollständigem Schließen von YouTube und Öffnen von TizenTube bestätigte der Benutzer den korrekten Start. Der Dienst meldete `prepareCount=2`, `reverseRequests=50` und `mediaRequests=3`. `/tv`, `/__tizentube/userScript.js`, `/youtubei/v1/browse` und `/api/jnn/v1/GenerateIT` antworteten mit HTTP 200. Der Browser meldete beim Start einmal `Unexpected token u in JSON at position 0`. Die genaue Quelle der Meldung blieb offen. Die Oberfläche lud danach weiter.
- Nach Rückstellung auf `127.0.0.1` bestätigte die Samsung-API den neuen Wert und der Benutzer die Funktion im Alltagstest. Ein erneuter Versuch mit `sdb connect 10.168.168.120:26101` schlug fehl, während der interne Dienst auf `10.168.168.120:8100` weiter aktiv blieb und bis zu 25 Medienanfragen meldete. Die Dienst-PID und ihre fortlaufende Laufzeit lieferten keinen Nachweis eines vollständigen Geräte-Kaltstarts. Die Anmeldung wurde nicht separat bestätigt.
- Der Offline-Test `node --test standalone/service/test/offline-suite.test.js` bestand alle sechs Prüfungen. `tools/Test-TargetWgtPayload.cjs` bestätigte fünf identische Starter-Dateien und vier identische Engine-Dateien jeweils außerhalb der Signaturen.

| Kriterium | G8 | S90F |
|---|---|---|
| Firmware | 2140 laut Gerätestand | 2104 laut Referenz |
| Tizen | 9.0 per SDB | 10.0 laut Wiederherstellungsprotokoll |
| Reguläre Samsung-Web-Engine | M120 laut Samsung | M130 laut Samsung |
| Native YouTube-Runtime | Cobalt 25 LTS aus dem User-Agent | Cobalt aus dem regulären nativen YouTube-Slot |
| Node-Dienst | v18.18.2 | v20.18.1 laut Referenzmessung |
| WGT und Installation | Stabile S90F-Payloads, für G8 signiert und installiert | Referenzpakete und bisherige Installation |
| Start | Nutzerbestätigung und HTTP-Telemetrie nach Beenden der vorherigen YouTube-Sitzung | Laut Referenz zuvor getestet |
| Wiedergabe | Vom Benutzer bei `127.0.0.1` bestätigt, Medienanfragen vom Dienst erfasst | Laut Referenz zuvor getestet |

Für Wiedergabequalität, SponsorBlock und Anmeldepersistenz zählt die Beobachtung am Gerät. Ein HTTP-200 für die Oberfläche, das TizenTube-Skript oder einen Anmelde-Endpunkt belegt nur den zugehörigen Request.

**GO für die bestätigte Nutzung am G8.** 4K, SponsorBlock, Anmeldepersistenz, der vollständige Kaltstart und die separate Sichtprüfung des Kachel-Icons bleiben offen.
