# Spec 01: ioBroker-Adapter für das Ubisys-Gateway G1

## Ziel und Umfang

Privat nutzbarer Adapter `iobroker.ubisys` 0.1.0 (MIT, JavaScript/CommonJS, kein Build-Schritt).
Er verbindet sich **lokal per WebSocket** mit dem G1 und ermöglicht die **Grundbedienung** von
J1/J1-R, D1/D1-R und S1/S1-R: schalten, dimmen, Behang fahren, Status live anzeigen.

Erkannt wird anhand der API-Interfaces `OnOff`, `Level`, `WindowCovering`, nicht anhand des Modells.

**Nicht enthalten** (nicht einbauen): Cloud/OAuth, Szenen, Gruppen, ColorControl, Sensoren, IAS,
Taster-Events, `*Delta`-Attribute, Kalibrierung, Phasenmodus, Energiemessung. Die letzten drei
kommen in der API-Referenz nicht vor.

## Quelle

"Zigbee Gateway G1 HTTP REST API", Rev. 1.7 (04.04.2024):
https://www.ubisys.de/downloads/ubisys-http-api-technical-reference.pdf
Keine Felder, Meldungen oder Verhaltensweisen erfinden, die dort nicht stehen.

### Belegte API-Fakten
- `ws://<host>/api/v1/` bzw. `wss://`, ab Firmware 4.1. Handshake-Header `Authorization: Bearer <token>`.
  Kein Subprotokoll. Textnachrichten mit JSON, Anfragen höchstens 10 kB.
- Anfrage `{"request", "payload"?, "correlation_token"?}`; Antwort `{"status", "payload"?, "correlation_token"?}`;
  Indication `{"indication", "payload"?}`. Fehler: `status` ist `"error"`, z. B. mit
  `"payload":["reason","NWK:ROUTE_ERROR"]`.
- Genutzte Anfragen: `discover`, `update` (`payload: {href, value}`), `invoke` (`payload: {href}`),
  `subscribe-attributes`, `subscribe-inventory`. Indications: `attribute-update` (`{href, value}`), `inventory-update`.
- `discover` liefert `payload.devices[dev].applications[app].services[svc].interfaces[if]` mit
  `attributes[name] = {href, value?}` und optional `commands[name] = {href}`. `value` kann fehlen oder `null` sein.
  Unbekannte Felder ignorieren. `hardware_address`, `href` und `type` sind optional, `description` kann leer sein.
- hrefs haben im WebSocket **kein** `/v1`-Präfix, in manchen Doku-Beispielen aber doch. Immer normalisieren
  (führendes `/v1` vor `/` entfernen). Fehlt eine href, aus den Schlüsseln bilden: `/devices/<dev>/<app>/<svc>/<if>/<name>`.
- `OnState` bool; `CurrentLevel` Zahl 0..1; `LiftPercentage`/`TiltPercentage` Zahl 0..100. Alle les- und schreibbar.
  Kommandos `up`/`down`/`stop` nur anlegen, wenn das Inventar sie nennt.
- Nicht dokumentiert und daher **nicht behaupten**: ob LiftPercentage 0 "offen" oder "geschlossen" heißt, ob
  `inventory-update` vollständig ist, ob Geräte-IDs dauerhaft stabil sind, welche HTTP-Codes der Handshake bei
  Fehlern liefert, ob das G1 auf WebSocket-Pings antwortet (nach RFC 6455 Pflicht, hier ungeprüft).
- Laut Changelog lässt Firmware ab 4.2.6 redundante Attribut-Updates weg, hat Behang-Kommandos (auf/ab/stopp)
  ergänzt und behebt 4.2.0 sporadische WebSocket-Abbrüche. Empfohlen: 4.2.6 oder neuer.
- Token anlegen: Weboberfläche des G1, Settings, Integrations, "Authentication Tokens", "ADD TOKEN", Scopes
  `facility-discover,facility-control,facility-state`. Das Token wird nur einmal angezeigt.

## Dateien

```
main.js                  Adapter-Klasse, nur Verdrahtung (Export-Muster von adapter-core)
lib/g1Client.js          WebSocket-Protokoll, Reconnect, Heartbeat; kennt ioBroker nicht
lib/mapping.js           reine Funktionen: Inventar -> Objektdefinitionen, Wertumrechnung
lib/controller.js        verbindet Client und Adapter-API (beides injiziert, ohne js-controller testbar)
admin/jsonConfig.json, admin/ubisys.svg (eigenes neutrales Symbol, KEIN Ubisys-Logo)
io-package.json, package.json, package-lock.json, LICENSE, README.md (deutsch), CLAUDE.md (kurz), .gitignore
test/unit/*.test.js, test/package.js, test/helpers/mockG1.js (echter ws-Server auf 127.0.0.1, Port 0)
```

## Verhalten

### Konfiguration (`native`)
- `host` (Pflicht; Hostname, IPv4 oder IPv6 ohne Schema/Pfad), `port` (0 = Standard 80/443), `useTls` (false),
  `token` (Pflicht, in `encryptedNative` **und** `protectedNative`, Passwortfeld), `invertLift` (false).
- Fehlt host/token oder ist host ungültig: verständlicher `error`-Logeintrag, kein Verbindungsversuch, kein Absturz.
- Zertifikatsprüfung bei TLS nie abschalten. Das Token darf nie in Logs, Fehlertexten, States oder Objekten auftauchen.
- README: Ohne TLS wird das Token unverschlüsselt im LAN übertragen.

### Client
- Ablauf nach `open`: `subscribe-attributes`, `subscribe-inventory`, dann `discover`. Erst abonnieren, damit
  keine Änderung verloren geht. Erst wenn alle drei erfolgreich sind **und** das Inventar angewendet ist, wird
  `info.connection` true. Schlägt einer fehl: Verbindung schließen und per Backoff neu verbinden.
- Eindeutiges `correlation_token` je Anfrage, Zuordnung nur darüber, auch bei vertauschter Reihenfolge.
  Timeout 10 s. Bei Verbindungsabbruch alle offenen Anfragen ablehnen. Befehle nie automatisch wiederholen
  und nie offline puffern, denn sonst fährt ein Motor verspätet los.
- Handshake-Timeout 10 s. Reconnect-Backoff 5, 10, 20, 40, dann maximal 60 s; Reset nach erfolgreicher Initialisierung.
- Heartbeat: alle 30 s Ping; kam seit dem letzten Ping kein Pong und keine Nachricht, Verbindung `terminate`.
- Handshake-Fehler per `unexpected-response`: 401/403 → Hinweis auf Token/Scopes, sonst Statuscode plus Hinweis auf
  Firmware >= 4.1. Weiter mit Backoff; dieselbe Meldung nicht bei jedem Versuch auf `error` wiederholen.
- Ungültiges JSON, Nicht-Objekte, unbekannte Tokens oder Indications: höchstens `debug`/`warn`, kein Absturz.
- `stop()` ist idempotent, räumt alle Timer/Sockets auf und verhindert jeden Reconnect, auch während des Handshakes.
- Alle Zeiten per Optionen überschreibbar (für schnelle Tests).

### Objekte
- `info.connection` (`indicator.connected`, boolean, ro) als instanceObject.
- `<dev>` (device) → `<app>` (channel) → State, z. B. `d36.e1.LiftPercentage`. IDs bereinigen
  (alles außer `A-Za-z0-9_-` wird `_`). Kommt ein Name in derselben Application mehrfach vor (Attribute und
  Kommandos zusammen), erhalten **alle** Betroffenen die ID `<svc>_<if>_<name>`.
- Nur Geräte/Applications anlegen, die mindestens einen unterstützten Datenpunkt haben.
- Name: `description`, sonst bei Geräten `<model> <dev>` und bei Applications `<app>`. Vom Nutzer geänderte
  `common.name` bleiben erhalten. `native`: href, Modell, Hersteller, hardware_address (soweit vorhanden).

| API | State | common |
|---|---|---|
| OnOff/OnState | `OnState` | boolean, rw; `switch.light` im Service `Light`, sonst `switch` |
| Level/CurrentLevel | `CurrentLevel` | number, %, 0..100, rw, `level.dimmer`; API 0..1 ↔ 0..100 |
| WindowCovering/LiftPercentage | `LiftPercentage` | number, %, 0..100, rw, `level.blind`; `invertLift`: 100 − x in beide Richtungen |
| WindowCovering/TiltPercentage | `TiltPercentage` | number, %, 0..100, rw, `level.tilt`; nie invertiert |
| up / down / stop | wie API | boolean, read false, write true; `button.open.blind` / `button.close.blind` / `button.stop.blind` |

- Werte beim Lesen auf eine Nachkommastelle runden. Ungültige Werte (falscher Typ, nicht endlich) vom Gateway
  verwerfen und auf `debug` loggen. `value: null` → State auf `null` mit ack=true; fehlendes `value` → State nicht setzen.
- Entfernte Geräte: Objekte **nicht** löschen (Verlauf und Nutzereinstellungen). Ihre hrefs aus der Zuordnung
  entfernen; Schreibversuche ergeben dann eine Warnung und keine Anfrage.

### Reihenfolge
- Inventar und Attribut-Updates **streng nacheinander** in Empfangsreihenfolge verarbeiten (Promise-Kette), damit
  Updates, die während des Anlegens der Objekte eintreffen, weder verloren gehen noch vom Snapshot überschrieben
  werden. Ein Fehler in einem Schritt darf die Kette nicht blockieren.
- Verspätete Schritte einer alten Verbindung dürfen `info.connection` nicht wieder auf true setzen.
- `inventory-update` nur als Signal nutzen: entprellt (2 s) neues `discover`. Payload nicht übernehmen.

### Schreiben
- Nur `ack === false` verarbeiten; gelöschte States (null) und `info.*` ignorieren. Buttons lösen nur bei `true` aus (`invoke`).
- Bool: nur echtes Boolean. Zahlen: nur endliche Number, auf 0..100 begrenzen. Sonst Warnung, keine Anfrage.
- Offline: Warnung, keine Anfrage, nichts puffern.
- Erfolg bei Attributen: gesendeten Wert mit ack=true setzen, **außer** wenn seit dem Senden für diese href ein
  `attribute-update` empfangen wurde oder ein neuerer Schreibbefehl gestartet ist. Beides synchron beim
  Empfang/Start zählen, nicht erst in der Warteschlange. Diese Prüfung auch unmittelbar vor dem Setzen machen.
- Fehler/Timeout bei Attributen: `warn` mit Grund (falls vorhanden). Letzten vom Gateway **gemeldeten** Wert mit
  ack=true wiederherstellen, falls bekannt und kein neuerer Schreibbefehl läuft. Ein Timeout ist kein Beweis,
  dass der Befehl nicht ausgeführt wurde; so auch loggen.
- Buttons: bei Erfolg `true` mit ack=true und im selben Kettenschritt direkt danach `false` mit ack=true. Bei Fehler,
  Timeout oder offline Warnung und nur `false` mit ack=true (ohne bestätigtes `true`). Nie wiederholen.
  Beim Anwenden eines Snapshots ein stehen gebliebenes `true` (egal welches ack) auf `false` mit ack=true setzen,
  ohne einen Befehl zu senden. (ab 0.1.1)

### Beenden
- `onUnload`: Client und Entprell-Timer stoppen, danach keine State-Änderungen aus der Kette mehr,
  `info.connection` false; Callback in jedem Fall aufrufen.

## Abhängigkeiten (exakt gepinnt, kein ^ oder ~)
- dependencies: `@iobroker/adapter-core` 3.4.3, `ws` 8.23.0
- devDependencies: `@iobroker/testing` 6.3.1, `mocha` 12.0.3
- Bewusst nicht die allerneuesten Versionen (Supply-Chain-Schutz). Keine weiteren direkten Pakete.
- Einmalig `npm install --ignore-scripts`, danach nur `npm ci --ignore-scripts`. `npm audit` ausführen und
  high/critical melden; nicht automatisch beheben.
- `engines.node`: `>=22`. io-package: js-controller `>=6.0.11`, admin `>=7.0.0`, `mode: daemon`, `tier: 3`,
  `type: lighting`, `connectionType: local`, `dataSource: push`, `adminUI.config: json`. Was
  `@iobroker/testing` verlangt, ergänzen. Keine erfundenen Repository-URLs, E-Mails oder Namen: Autor neutral
  "ioBroker.ubisys contributors". Kann der Paket-Test deshalb nicht grün werden, melden statt Daten zu erfinden.
- `package.json` `files`: nur main.js, lib/, admin/, io-package.json, LICENSE, README.md.
- npm-Skripte: `test:unit`, `test:package`, `test` (beide), knapper Reporter (`dot`).

## Kriterien und Tests (Tests zuerst schreiben und rot sehen)
- **K1 Verbindung:** Richtiger Pfad und Header; subscribe vor discover; `info.connection` erst nach dem Anwenden
  true, nach Abbruch false; Reconnect initialisiert neu; 401, sonstiger Handshake-Fehler, Request-Timeout,
  ausbleibender Pong und `stop()` während des Handshakes getestet; Token in keinem Log.
- **K2 Objekte:** Mit Beispieldaten nach Abschnitt 2.2.9 (D1-R, S1-R, J1) entstehen exakt die erwarteten IDs,
  Rollen und Werte; `/v1`-Präfix, fehlende href, Namenskollision, `null`/fehlender Wert, unbekannte Interfaces
  und Inventar ohne `commands` getestet.
- **K3 Live-Status:** Updates (auch während des Anlegens der Objekte) ergeben am Ende den neuesten Wert;
  `inventory-update` löst entprellt genau ein `discover` aus; entferntes Gerät bleibt als Objekt, ist aber nicht schreibbar.
- **K4 Bedienung:** Exakte Anfragen für OnState, CurrentLevel (39 → 0,39), Lift (normal/invertiert), Tilt, up/down/stop;
  ack=true, ungültige Werte, offline, Fehler mit Wiederherstellung, Update vor der Antwort, überlappende
  Schreibbefehle und vertauschte Antworten getestet; nach Reconnect wird kein alter Befehl gesendet.
- **K5 Paket:** `npm test` grün; `npm pack --dry-run` enthält nur die vorgesehenen Dateien; `token` ist
  verschlüsselt und geschützt.

Der Mock bildet nur dokumentiertes Verhalten ab. Er beweist nicht, dass ein echtes G1 sich genauso verhält.

## README (deutsch, kurz)
Inoffiziell, keine Verbindung zu Ubisys; Funktionen, Grenzen, bekannte Probleme und ehrlicher Teststand. Voraussetzungen, Token anlegen,
Installation (`npm pack`, `.tgz` auf den ioBroker-Host kopieren, dort
`iobroker url /opt/iobroker/local-packages/iobroker.ubisys-<Version>.tgz`, dann `iobroker add ubisys`), Einstellungen, Datenpunkte, Grenzen
(siehe "Nicht enthalten"). Für den Behang: erst prüfen, ob 0 % offen oder geschlossen bedeutet, dann bei Bedarf
`invertLift` setzen. Behang beim ersten Test beobachten. Changelog-Eintrag je Version.

## CLAUDE.md des Projekts
Höchstens 15 Zeilen: Testbefehl, Struktur in einem Satz, Stolperfallen (hrefs ohne /v1, Pegel 0..1, Reihenfolge der
Verarbeitung, Befehle nie puffern oder wiederholen, Token nie loggen), Verweis auf diese Spec.

## Nicht tun
Kein git init, commit oder push, nichts veröffentlichen, keine Zugriffe auf echte Gateways oder andere LAN-Geräte,
keine `.claude/verify.json` anlegen, nichts freigeben (trust).

## Rückmeldung (max. 25 Zeilen, kein Code)
Ergebnis je Kriterium, Ausgabe von `npm test` (Zusammenfassung), `npm audit` (high/critical), Inhalt von
`npm pack --dry-run` (Dateiliste), ob die Tests vorher rot waren, Abweichungen von der Spec, ungeprüfte Punkte.
