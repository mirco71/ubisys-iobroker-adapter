# iobroker.ubisys

Spec: `plans/01-g1-adapter.md` (verbindlich). Tests: `npm test` (unit + Paket; der Paket-Test lädt JSON-Schemas von GitHub).
Struktur: `main.js` verdrahtet nur; `lib/g1Client.js` (WebSocket), `lib/mapping.js` (rein), `lib/controller.js` (Client + Adapter-API, injiziert).

Stolperfallen:
- hrefs im WebSocket ohne `/v1` (immer normalisieren); Pegel in der API 0..1, im State 0..100.
- Snapshot und Updates strikt in Empfangsreihenfolge (Promise-Kette); Kettenschritte synchron beim Empfang anlegen.
- Befehle nie puffern oder wiederholen; Ack/Wiederherstellung hängt an Update-Zähler und Schreib-Sequenz je href.
- Token nie loggen (Client scrubbt Logs; keine Fehlertexte mit Token weitergeben).
- Öffentliches Repo (github.com/mirco71/ubisys-iobroker-adapter): keine privaten Daten committen, GitHub-noreply-Adresse nutzen, Push nur nach Freigabe. Keine npm-Veröffentlichung.
- Keine echten Gateways ansprechen; `.claude/verify.json` nicht anlegen.
