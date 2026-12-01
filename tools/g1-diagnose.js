'use strict';

/*
 * Diagnose: Welche Statusmeldungen schickt das G1 wirklich?
 *
 * Nur lesend: sendet ausschließlich discover, subscribe-* und HTTP GET /api/v1/, nie update, invoke oder recall-scene.
 * Das Token wird verdeckt abgefragt und weder ausgegeben noch gespeichert.
 *
 * Aufruf:  node g1-diagnose.js <IP-des-G1> [Port]
 *
 * Variante A: subscribe-attributes, dann discover (wie Adapter 0.1.0)
 * Variante B: discover, dann subscribe-attributes
 * Variante C: subscribe-attribute (Singular, so in Abschnitt 3.2.3.1 der Referenz), dann discover
 * Danach vergleicht eine neue Abfrage die Werte vor und nach dem Schalten. Während des Schaltens wird
 * bewusst nichts abgefragt, damit die Abfrage selbst keine Meldungen auslösen kann.
 */

const { createRequire } = require('node:module');
const { Writable } = require('node:stream');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');

const anchor = ['/opt/iobroker/node_modules/iobroker.ubisys/main.js', path.join(__dirname, '..', 'main.js')].find(f => fs.existsSync(f));
if (!anchor) {
    console.error('Der Adapter iobroker.ubisys wurde nicht gefunden.');
    process.exit(1);
}
const WebSocket = createRequire(anchor)('ws');

const [host, port] = process.argv.slice(2);
if (!host || !/^[A-Za-z0-9._-]+$/.test(host) || (port && !/^\d{1,5}$/.test(port))) {
    console.error('Aufruf: node g1-diagnose.js <IP-des-G1> [Port]');
    process.exit(1);
}
const VERSION = 4;
const url = `ws://${host}${port ? `:${port}` : ''}/api/v1/`;
// Feste Messdauer: Tastendrücke oder eingefügte Zeilenumbrüche dürfen die Messung nicht beenden.
const SECONDS = Number(process.env.G1_DIAG_SECONDS) > 0 ? Number(process.env.G1_DIAG_SECONDS) : 90;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ----- Eingabe (verdeckt beim Token) -----
let muted = false;
const out = new Writable({
    write(chunk, enc, cb) {
        if (!muted) {
            process.stdout.write(chunk);
        }
        cb();
    },
});
const rl = readline.createInterface({ input: process.stdin, output: out, terminal: !!process.stdin.isTTY });
const lines = [];
const waiting = [];
rl.on('line', l => (waiting.length ? waiting.shift()(l) : lines.push(l)));
rl.on('SIGINT', () => process.exit(130));
rl.on('close', () => waiting.splice(0).forEach(w => w('')));
function ask(text, hidden) {
    process.stdout.write(text);
    muted = !!hidden;
    return new Promise(resolve => {
        const done = l => {
            muted = false;
            if (hidden) {
                process.stdout.write('\n');
            }
            resolve(l);
        };
        if (lines.length) {
            done(lines.shift());
        } else {
            waiting.push(done);
        }
    });
}

let token = '';
const scrub = s => (token ? String(s).split(token).join('***') : String(s));
const say = s => console.log(scrub(`${new Date().toISOString().slice(11, 23)}  ${s}`));

// ----- Verbindung -----
function connect(name) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 10000, followRedirects: false });
        const pending = new Map();
        const conn = { name, indications: 0, closing: false };
        let seq = 0;
        conn.request = request =>
            new Promise((res, rej) => {
                const id = `${name}-${++seq}`;
                const timer = setTimeout(() => {
                    pending.delete(id);
                    rej(new Error(`${name}: keine Antwort auf ${request}`));
                }, 10000);
                pending.set(id, m => {
                    clearTimeout(timer);
                    if (m.status === 'success') {
                        res(m);
                    } else {
                        rej(new Error(`${name}: ${request} ergab Status ${JSON.stringify(m.status)} ${JSON.stringify(m.payload ?? '').slice(0, 200)}`));
                    }
                });
                ws.send(JSON.stringify({ request, correlation_token: id }));
            });
        conn.close = () => {
            conn.closing = true;
            ws.terminate();
        };
        ws.on('open', () => resolve(conn));
        ws.on('unexpected-response', (req, res) => {
            res.resume();
            req.destroy();
            reject(new Error(`${name}: Anmeldung abgelehnt, HTTP ${res.statusCode}`));
        });
        ws.on('error', e => {
            say(`[${name}] Verbindungsfehler: ${e.message}`);
            reject(e);
        });
        ws.on('close', code => {
            if (!conn.closing) {
                say(`[${name}] VERBINDUNG GESCHLOSSEN (Code ${code})`);
            }
        });
        ws.on('message', (data, isBinary) => {
            const text = data.toString();
            let m = null;
            try {
                m = JSON.parse(text);
            } catch {
                // wird unten roh ausgegeben
            }
            if (m && pending.has(m.correlation_token)) {
                const cb = pending.get(m.correlation_token);
                pending.delete(m.correlation_token);
                cb(m);
                return;
            }
            conn.indications++;
            if (m && m.indication === 'inventory-update') {
                say(`[${name}] inventory-update (Inhalt ausgeblendet)`);
            } else {
                say(`[${name}] EMPFANGEN${isBinary ? ' (binär)' : ''}: ${text.slice(0, 400)}`);
            }
        });
    });
}

/** Geräte-ID -> Modell (Raum- und Gerätenamen werden bewusst nicht ausgegeben). */
const models = new Map();

/** Alle Attributwerte als Map: Pfad -> JSON-Text. */
function values(payload) {
    const result = new Map();
    for (const [d, dev] of Object.entries(payload?.devices ?? {})) {
        models.set(d, typeof dev?.model === 'string' ? dev.model : '');
        for (const [a, app] of Object.entries(dev?.applications ?? {})) {
            for (const [s, svc] of Object.entries(app?.services ?? {})) {
                for (const [i, ifc] of Object.entries(svc?.interfaces ?? {})) {
                    for (const [n, attr] of Object.entries(ifc?.attributes ?? {})) {
                        result.set(`/devices/${d}/${a}/${s}/${i}/${n}`, JSON.stringify(attr?.value) ?? '(fehlt)');
                    }
                }
            }
        }
    }
    return result;
}

/** Werte über eine eigene, kurze Verbindung abfragen. */
async function snapshot(name) {
    const c = await connect(name);
    try {
        return values((await c.request('discover')).payload);
    } finally {
        c.close();
    }
}

/** Dieselben Werte per HTTP abfragen. Ein Fehler beendet die Diagnose nicht. */
function httpSnapshot(name) {
    return new Promise((resolve, reject) => {
        const req = http.get(
            url.replace(/^ws:/, 'http:'),
            { headers: { Authorization: `Bearer ${token}` }, agent: false, signal: AbortSignal.timeout(10000) },
            res => {
                const chunks = [];
                res.on('error', reject);
                res.on('data', d => chunks.push(d));
                res.on('end', () => {
                    if (res.statusCode !== 200) {
                        reject(new Error(`HTTP ${res.statusCode}`));
                        return;
                    }
                    try {
                        resolve(values(JSON.parse(Buffer.concat(chunks).toString())));
                    } catch {
                        reject(new Error('Antwort ist kein gültiges JSON'));
                    }
                });
            },
        );
        req.on('error', reject);
    }).then(
        v => {
            say(`[HTTP] ${name}: ${v.size} Attribute gelesen`);
            return v;
        },
        e => {
            say(`[HTTP] ${name}: FEHLER ${e.message}`);
            return null;
        },
    );
}

async function main() {
    console.log(`Skriptversion ${VERSION}`);
    console.log(`Diagnose für ${url} (nur lesend)`);
    token = (await ask('Token einfügen (bleibt unsichtbar) und Enter drücken: ', true)).trim();
    if (!/^[\x21-\x7e]+$/.test(token)) {
        throw new Error('Das Token ist leer oder enthält ungültige Zeichen.');
    }

    const before = await snapshot('Vorher');
    say(`Werte vorher gelesen: ${before.size} Attribute`);
    const httpBefore = await httpSnapshot('vorher');

    const a = await connect('A');
    await a.request('subscribe-attributes');
    await a.request('discover');
    say('[A] bereit: erst subscribe-attributes, dann discover');

    const b = await connect('B');
    await b.request('discover');
    await b.request('subscribe-attributes');
    say('[B] bereit: erst discover, dann subscribe-attributes');

    // Undokumentierte Schreibweise als Anfrage: eine Ablehnung ist ein Ergebnis, kein Abbruchgrund.
    const c = await connect('C');
    try {
        await c.request('subscribe-attribute');
        say('[C] subscribe-attribute (Singular) wurde angenommen');
        await c.request('discover');
        say('[C] bereit: erst subscribe-attribute, dann discover');
    } catch (e) {
        say(`[C] nicht nutzbar: ${e.message}`);
    }

    await sleep(2000);
    const base = { A: a.indications, B: b.indications, C: c.indications };
    console.log(`\n>>> Jetzt das Gerät EINMAL umschalten und so lassen. Zeit dafür: ${SECONDS} Sekunden.`);
    console.log('>>> Kein Enter nötig. Das Skript endet von selbst.');
    say('Messung gestartet');
    for (let left = SECONDS; left > 0; ) {
        const step = Math.min(15, left);
        await sleep(step * 1000);
        left -= step;
        if (left > 0) {
            say(`noch ${left} Sekunden`);
        }
    }
    say('Messung beendet');
    const counts = { A: a.indications - base.A, B: b.indications - base.B, C: c.indications - base.C };

    const after = await snapshot('Nachher');
    const httpAfter = await httpSnapshot('nachher');
    a.close();
    b.close();
    c.close();

    const changed = [...after].filter(([k, v]) => before.get(k) !== v);
    console.log('\n===== ERGEBNIS =====');
    console.log(`Meldungen nach dem Start des Tests: A=${counts.A}, B=${counts.B}, C=${counts.C}`);
    console.log(`Geänderte Werte bei neuer Abfrage (WebSocket): ${changed.length}`);
    for (const [k, v] of changed) {
        console.log(scrub(`  ${k}: ${before.get(k) ?? '(neu)'} -> ${v}`));
    }
    if (httpBefore && httpAfter) {
        const httpChanged = [...httpAfter].filter(([k, v]) => httpBefore.get(k) !== v);
        console.log(`Geänderte Werte bei neuer Abfrage (HTTP): ${httpChanged.length}`);
        for (const [k, v] of httpChanged) {
            console.log(scrub(`  ${k}: ${httpBefore.get(k) ?? '(neu)'} -> ${v}`));
        }
    } else {
        console.log('Geänderte Werte bei neuer Abfrage (HTTP): nicht vergleichbar, eine Abfrage ist fehlgeschlagen');
    }
    if (httpAfter) {
        const keys = new Set([...after.keys(), ...httpAfter.keys()]);
        const diff = [...keys].filter(k => after.get(k) !== httpAfter.get(k));
        console.log(`Unterschiede zwischen WebSocket und HTTP nachher: ${diff.length}`);
        for (const k of diff) {
            console.log(scrub(`  ${k}: WebSocket ${after.get(k) ?? '(kein Attribut)'}, HTTP ${httpAfter.get(k) ?? '(kein Attribut)'}`));
        }
    }
    const isNull = v => v === 'null';
    const isMissing = v => v === '(fehlt)';
    const all = [...after.values()];
    const nulls = all.filter(isNull).length;
    const missing = all.filter(isMissing).length;
    console.log(`Werte beim G1: ${all.length - nulls - missing} bekannt, ${nulls} null, ${missing} ohne value-Feld`);
    console.log('Schalter, Dimmer und Behänge (vorher -> nachher):');
    for (const [k, v] of after) {
        if (/\/(OnOff\/OnState|Level\/CurrentLevel|WindowCovering\/(Lift|Tilt)Percentage)$/.test(k)) {
            console.log(scrub(`  ${models.get(k.split('/')[2]) || '?'}  ${k}: ${before.get(k) ?? '(neu)'} -> ${v}`));
        }
    }
    console.log('====================');
}

main()
    .then(() => process.exit(0))
    .catch(e => {
        console.error(scrub(`\nABBRUCH: ${e.message}`));
        process.exit(1);
    });
