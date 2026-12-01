# ioBroker.ubisys

ioBroker-Adapter für das **ubisys Zigbee Gateway G1**. Er verbindet sich lokal per WebSocket mit dem Gateway
und steuert darüber Schalter, Dimmer und Behänge (Rollläden, Jalousien). Eine Cloud wird nicht benötigt.

> **Inoffizielles Projekt:** Es besteht keine Verbindung zur ubisys technologies GmbH. Nutzung auf eigene Gefahr.
> Der Adapter ist weder im ioBroker-Repository noch auf npm verfügbar.

## Was der Adapter kann

- **Schalten:** z. B. S1/S1-R und D1/D1-R ein- und ausschalten
- **Dimmen:** z. B. die Helligkeit von D1/D1-R von 0 bis 100 % einstellen
- **Behänge steuern:** z. B. J1/J1-R auf, ab und stopp, Position anfahren und Lamellen kippen,
  soweit das Gateway diese Funktionen anbietet
- **Zustände anzeigen:** Der Adapter übernimmt Änderungen, die das G1 meldet, ohne regelmäßige Abfragen.
  Das gilt auch, wenn über die ubisys-App geschaltet wird (siehe [Bekannte Probleme](#bekannte-probleme)).
- **Geräte automatisch anlegen:** Der Adapter übernimmt die Geräteliste des Gateways. Meldet das Gateway
  Änderungen daran, wird sie aktualisiert.
- **Automatisch neu verbinden:** Nach einem Verbindungsabbruch liest der Adapter die Geräteliste und die Werte neu ein.
- **Token verschlüsselt speichern:** Der Adapter schreibt das Token nicht ins Log.

Der Adapter erkennt Geräte an den Schnittstellen `OnOff`, `Level` und `WindowCovering`, nicht am Modell.
Deshalb können auch Geräte anderer Hersteller erscheinen, die mit dem G1 verbunden sind, zum Beispiel Lampen.

## Was der Adapter nicht kann

- **Geräte ohne G1 steuern:** Zigbee-Geräte an einem anderen Koordinator oder USB-Stick werden nicht unterstützt.
- **Farben und Farbtemperatur** einstellen
- **Szenen und Gruppen** nutzen
- **Tasterereignisse** auswerten, etwa kurzes oder langes Drücken
- **Sensoren, Alarmsensoren (IAS Zone) und relative Änderungen** (`*Delta`-Attribute) nutzen
- **Geräte einrichten:** Anlernen, J1-Kalibrierung und D1-Phasenmodus sind nicht möglich.
- **Energie messen**
- **Den Cloud-Zugang (OAuth)** von ubisys nutzen
- **Veraltete Werte des Gateways erkennen** (siehe [Bekannte Probleme](#bekannte-probleme))

## Teststand

| Geprüft | Ergebnis |
|---|---|
| Echte Hardware | Einzelne Installation: G1 mit Firmware 4.4.138, js-controller 7.2.5, Node.js 24, ioBroker in Docker |
| Verbindung und Geräteliste | funktioniert |
| Steuerung | mit mehreren ubisys-Geräten getestet, unter anderem einem D1 |
| `OnState` | stimmt mit der ubisys-App überein |
| `up`, `down`, `stop` | springen nach dem Auslösen automatisch auf `false` zurück |
| Rückmeldung von `CurrentLevel`, `LiftPercentage` und `TiltPercentage` | an echter Hardware noch nicht bestätigt |
| Schalten am Wandtaster | Rückmeldung an echter Hardware noch nicht bestätigt |
| Hutschienengeräte (`-R`) und TLS | an echter Hardware noch nicht getestet |

Die automatischen Tests verwenden ein simuliertes G1, das nur das Verhalten aus der ubisys-Dokumentation nachbildet.

## Voraussetzungen

- ubisys G1 ab Firmware 4.1, empfohlen ab 4.2.6. Version 4.2.0 behebt sporadische WebSocket-Abbrüche,
  4.2.6 ergänzt die Befehle auf, ab und stopp für Behänge.
- ioBroker mit js-controller ab 6.0.11 und Admin ab 7.0.0
- Node.js ab Version 22
- ioBroker muss das G1 im Netzwerk erreichen können.

## Installation

### 1. Token am G1 anlegen

1. Öffne in der Weboberfläche des G1 **Settings → Integrations → Authentication Tokens**.
2. Klicke auf das Bearbeiten-Symbol und dann auf **ADD TOKEN**.
3. Trage bei **Scopes** genau das ein, ohne Leerzeichen:

   ```text
   facility-discover,facility-control,facility-state
   ```

4. Speichere das Token sicher, denn es wird nur einmal angezeigt. Veröffentliche es nicht, auch nicht in GitHub-Issues.

### 2. Paket erstellen

Auf dem Rechner, auf dem du das Paket erstellst, brauchst du Git und Node.js mit npm:

```bash
git clone https://github.com/mirco71/ubisys-iobroker-adapter.git
cd ubisys-iobroker-adapter
npm pack --ignore-scripts
```

Ohne Git kannst du auf GitHub **Code → Download ZIP** wählen, die Datei entpacken und `npm pack --ignore-scripts`
im entpackten Ordner ausführen.

Dabei entsteht zum Beispiel `iobroker.ubisys-0.1.1.tgz`. Passe den Dateinamen in den folgenden Befehlen an,
falls du eine andere Version hast.

### 3. Paket installieren

Kopiere die Datei auf den Rechner, auf dem ioBroker läuft, zum Beispiel mit `scp`. Führe die folgenden Befehle
dort in dem Ordner aus, in dem die Datei liegt.

Das Paket sollte **dauerhaft** auf dem ioBroker-System liegen bleiben, also nicht in `/tmp`.
npm kann sich den Pfad merken und die Datei später wieder benötigen.

**ioBroker direkt unter Linux**

```bash
sudo mkdir -p /opt/iobroker/local-packages
sudo install -m 644 iobroker.ubisys-0.1.1.tgz /opt/iobroker/local-packages/
iobroker url /opt/iobroker/local-packages/iobroker.ubisys-0.1.1.tgz
iobroker add ubisys
```

**ioBroker in Docker**

In diesem Beispiel heißt der Container `iobroker`. `/opt/iobroker` muss auf einem dauerhaften Volume liegen.
Je nach System musst du den Befehlen `sudo` voranstellen.

```bash
docker exec iobroker mkdir -p /opt/iobroker/local-packages
docker cp iobroker.ubisys-0.1.1.tgz iobroker:/opt/iobroker/local-packages/
docker exec iobroker chmod 644 /opt/iobroker/local-packages/iobroker.ubisys-0.1.1.tgz
docker exec -it iobroker iobroker url /opt/iobroker/local-packages/iobroker.ubisys-0.1.1.tgz
docker exec -it iobroker iobroker add ubisys
```

Existiert schon eine Instanz, lass `iobroker add ubisys` weg. Der Befehl würde eine weitere anlegen.

### 4. Adapter einrichten

1. Öffne in ioBroker die Einstellungen der Instanz `ubisys.0`.
2. Trage die Adresse des G1 und das Token ein, speichere und starte die Instanz.
3. Prüfe, ob `ubisys.0.info.connection` auf `true` steht und die Geräte unter **Objekte → ubisys.0** erscheinen.

### Aktualisieren

1. Hol dir die neue Version. Im geklonten Ordner geht das mit `git pull`, sonst lädst du die ZIP-Datei neu herunter.
2. Erstelle das Paket neu und kopiere es wie oben nach `/opt/iobroker/local-packages`.
3. Führe `iobroker url` mit dem **neuen** Dateinamen aus und starte die Instanz mit `iobroker restart ubisys.0` neu.
   In Docker stellst du beiden Befehlen `docker exec -it iobroker` voran.

`iobroker add ubisys` ist dabei nicht nötig.

## Einstellungen

| Einstellung | Bedeutung |
|---|---|
| Host | Hostname, IPv4- oder IPv6-Adresse des G1, ohne `http://` und ohne Pfad |
| Port | 0 = Standard (80, mit TLS 443) |
| TLS | Verschlüsselte Verbindung (`wss`). Dafür muss HTTPS am G1 eingerichtet sein. Das Zertifikat wird immer geprüft. **Ohne TLS wird das Token unverschlüsselt im Netzwerk übertragen.** |
| Token | Token aus der Weboberfläche des G1, wird verschlüsselt gespeichert |
| Behang invertieren | Dreht `LiftPercentage` beim Lesen und Schreiben um (100 − Wert). `TiltPercentage` bleibt unverändert. |

Die Einstellungsseite ist nur auf Englisch verfügbar. Sind Host, Port oder Token ungültig oder fehlt der Host
oder das Token, schreibt der Adapter einen Fehler ins Log und verbindet sich nicht.

## Datenpunkte

Die Datenpunkte sind so aufgebaut: `ubisys.0.<Gerät>.<Application>.<Datenpunkt>`,
zum Beispiel `ubisys.0.d36.e1.LiftPercentage`.

| Datenpunkt | Werte | Rolle | Hinweis |
|---|---|---|---|
| `OnState` | `true` / `false` | `switch.light` oder `switch` | Ein/Aus |
| `CurrentLevel` | 0 bis 100 % | `level.dimmer` | Helligkeit. Das G1 kann auch bei ausgeschaltetem Gerät einen Wert über 0 melden. |
| `LiftPercentage` | 0 bis 100 % | `level.blind` | Position des Behangs, kann invertiert werden |
| `TiltPercentage` | 0 bis 100 % | `level.tilt` | Lamellenstellung |
| `up`, `down`, `stop` | `true` löst aus | `button.open.blind`, `button.close.blind`, `button.stop.blind` | Nur vorhanden, wenn das Gateway die Befehle anbietet |
| `info.connection` | `true` / `false` | `indicator.connected` | Liegt direkt unter `ubisys.0`. Zeigt die Verbindung zum G1, aber **nicht**, ob die Werte aktuell sind. |

- **Steuern:** Schreibe den Wert **ohne Bestätigung** (`ack=false`). Werte mit `ack=true` sendet der Adapter nicht.
- **`up`, `down` und `stop`:** Sie springen nach jedem Versuch auf `false` zurück, auch bei Fehlern oder wenn das
  Gateway offline ist. `false` bedeutet nicht, dass der Behang schon steht. Automationen, die auf diese Datenpunkte
  reagieren, sollten nur bei `true` auslösen.
- **Bestätigte Werte:** Meldet das G1 einen Schreibbefehl als erfolgreich, übernimmt der Adapter den **gesendeten**
  Wert, außer es ist schon eine neuere Meldung oder ein neuerer Befehl eingegangen. Das beweist noch nicht, dass
  das Gerät diesen Zustand erreicht hat.
- **Fehler bei Werten:** Lehnt das G1 eine Wertänderung ab oder antwortet es nicht rechtzeitig, steht der Grund als
  Warnung im Log. Der Adapter stellt dann den zuletzt gemeldeten Wert wieder her, falls er bekannt ist und kein
  neuerer Befehl läuft. Trotz einer Zeitüberschreitung kann der Befehl ausgeführt worden sein.
- **Keine Wiederholungen:** Befehle werden nie zwischengespeichert oder automatisch wiederholt. Ist das Gateway
  offline, schreibt der Adapter nur eine Warnung ins Log.
- **Runden und unbekannte Werte:** Zahlen werden auf eine Nachkommastelle gerundet. Unbekannte Werte (`null`)
  übernimmt der Adapter als `null`.
- **Doppelte Namen:** Gibt es einen Namen in derselben Application mehrfach, heißen die betroffenen Datenpunkte
  `<Service>_<Interface>_<Name>`.
- **Entfernte Geräte:** Ihre Objekte bleiben in ioBroker erhalten, lassen sich aber nicht mehr steuern.

### Richtung bei Behängen prüfen

Die ubisys-Dokumentation sagt nicht, ob `LiftPercentage` bei 0 offen oder geschlossen bedeutet.
**Beobachte den Behang beim ersten Test** und aktiviere bei Bedarf **Behang invertieren** (Invert).

## Bekannte Probleme

### Das G1 liefert keine aktuellen Zustände mehr

Bei einem G1 mit Firmware 4.4.138 kamen trotz bestehender Verbindung keine Statusmeldungen mehr an, Befehle wurden
aber weiter ausgeführt. Auch ein direkter Test ohne den Adapter empfing keine Meldungen. Neue Abfragen per WebSocket
und HTTP zeigten ebenfalls keine geänderten Werte. **Nach einem Neustart des G1 änderte sich `OnState` in ioBroker
wieder.** Die Ursache ist unbekannt, der Fehler kann also erneut auftreten.

Der Adapter erkennt das nicht: `info.connection` bleibt `true`, und nach einem Befehl zeigt der Datenpunkt den
gesendeten Wert. **Wichtige Automationen sollten sich deshalb nicht allein auf diese Werte verlassen.**

Wenn der Fehler auftritt:

1. Notiere den Zeitpunkt und führe **vor dem Neustart** das Diagnoseskript aus (siehe unten).
2. Starte das G1 neu. **Setze es nicht auf Werkseinstellungen zurück.** Während des Neustarts sind Funktionen,
   die über das G1 laufen, kurz nicht verfügbar.
3. Tritt der Fehler wieder auf, wende dich mit den Ergebnissen an den ubisys-Support.

### Diagnoseskript

[`tools/g1-diagnose.js`](tools/g1-diagnose.js) zeigt, welche Meldungen und Werte direkt vom G1 kommen. Es liest nur,
schaltet nichts und unterstützt nur Verbindungen ohne TLS. **Das Token wird dabei unverschlüsselt übertragen.**
Das Skript gehört nicht zum Installationspaket. Kopiere es auf das ioBroker-System und starte es dort:

```bash
node g1-diagnose.js IP-DES-G1
```

In Docker kopierst du es in den Container und startest es dort:

```bash
docker cp tools/g1-diagnose.js iobroker:/opt/iobroker/local-packages/
docker exec -it iobroker node /opt/iobroker/local-packages/g1-diagnose.js IP-DES-G1
```

Das Skript fragt das Token verdeckt ab, speichert es nicht und blendet es in der Ausgabe aus. Schalte während der
90 Sekunden dauernden Messung ein Gerät um und **lass es so**, bis das Skript fertig ist. Die Ausgabe enthält die
Adresse des G1, Modelle und Gerätewerte. **Prüfe sie vor dem Weitergeben auf private Daten.**

## Entwicklung

```bash
npm ci --ignore-scripts
npm test
```

`npm test` führt die Unit- und Paket-Tests aus. Die Paket-Tests laden JSON-Schemas von GitHub und brauchen deshalb
eine Internetverbindung. Beschreibung und Regeln stehen in [`plans/01-g1-adapter.md`](plans/01-g1-adapter.md).
Grundlage ist die
[ubisys-API-Referenz, Rev. 1.7](https://www.ubisys.de/downloads/ubisys-http-api-technical-reference.pdf).

## Changelog

### 0.1.1

- `up`, `down` und `stop` werden nach jedem Auslösen automatisch auf `false` zurückgesetzt, auch bei Fehlern.

### 0.1.0

- Erste Version: lokale WebSocket-Verbindung, Schalten, Dimmen, Behangsteuerung und Statusmeldungen.

## Lizenz

MIT, siehe [`LICENSE`](LICENSE).
