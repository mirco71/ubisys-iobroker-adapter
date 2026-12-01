'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { G1Client, buildUrl, DEFAULTS } = require('../../lib/g1Client');
const { startMockG1, waitFor, staysFalse } = require('../helpers/mockG1');

describe('g1Client', () => {
    let mock;
    let clients;
    let logs;

    const log = {
        debug: t => logs.push(['debug', String(t)]),
        info: t => logs.push(['info', String(t)]),
        warn: t => logs.push(['warn', String(t)]),
        error: t => logs.push(['error', String(t)]),
    };
    const logText = level => logs.filter(l => !level || l[0] === level).map(l => l[1]);

    const make = (over = {}) => {
        const c = new G1Client({
            host: '127.0.0.1',
            port: mock.port,
            token: mock.token,
            log,
            requestTimeout: 300,
            handshakeTimeout: 300,
            backoff: [10, 10, 10],
            heartbeatInterval: 5000,
            ...over,
        });
        c.events = [];
        for (const ev of ['ready', 'disconnected']) {
            c.on(ev, () => c.events.push(ev));
        }
        clients.push(c);
        return c;
    };

    beforeEach(async () => {
        logs = [];
        clients = [];
        mock = await startMockG1();
    });

    afterEach(async () => {
        for (const c of clients) {
            c.stop();
        }
        await mock.close();
    });

    describe('defaults and url', () => {
        it('uses the documented timings', () => {
            assert.deepEqual(DEFAULTS.backoff, [5000, 10000, 20000, 40000, 60000]);
            assert.equal(DEFAULTS.requestTimeout, 10000);
            assert.equal(DEFAULTS.handshakeTimeout, 10000);
            assert.equal(DEFAULTS.heartbeatInterval, 30000);
        });

        it('builds ws/wss urls with the /api/v1/ path', () => {
            assert.equal(buildUrl({ host: 'g1.local', port: 0, useTls: false }), 'ws://g1.local/api/v1/');
            assert.equal(buildUrl({ host: 'g1.local', port: 0, useTls: true }), 'wss://g1.local/api/v1/');
            assert.equal(buildUrl({ host: '192.168.1.5', port: 8080, useTls: false }), 'ws://192.168.1.5:8080/api/v1/');
            assert.equal(buildUrl({ host: 'fe80::1', port: 0, useTls: false }), 'ws://[fe80::1]/api/v1/');
            assert.equal(buildUrl({ host: '[fe80::1]', port: 81, useTls: false }), 'ws://[fe80::1]:81/api/v1/');
        });

        it('rejects invalid hosts and ports', () => {
            for (const host of ['', '  ', 'http://g1', 'g1/api', 'g1?x', 'g1#x', 'u@g1', 'a b', 'g1:80', '-bad', undefined, 5]) {
                assert.throws(() => buildUrl({ host, port: 0 }), /host/i, String(host));
            }
            for (const port of [-1, 65536, 1.5, 'x']) {
                assert.throws(() => buildUrl({ host: 'g1', port }), /port/i, String(port));
            }
        });

        it('never disables certificate verification', () => {
            const src = fs.readFileSync(path.join(__dirname, '../../lib/g1Client.js'), 'utf8');
            assert.ok(!/rejectUnauthorized/.test(src));
            assert.ok(!/NODE_TLS_REJECT_UNAUTHORIZED/.test(src));
        });
    });

    describe('K1 connection', () => {
        it('connects to /api/v1/ with bearer header and without subprotocol', async () => {
            const c = make();
            c.start();
            await waitFor(() => c.ready, 3000, 'ready');
            assert.equal(mock.handshakes[0].url, '/api/v1/');
            assert.equal(mock.handshakes[0].authorization, `Bearer ${mock.token}`);
            assert.equal(mock.handshakes[0].subprotocol, undefined);
        });

        it('subscribes before discover and becomes ready only after the snapshot is applied', async () => {
            let release;
            const gate = new Promise(r => (release = r));
            let snapshotPayload;
            const c = make({
                onSnapshot: async payload => {
                    snapshotPayload = payload;
                    await gate;
                },
            });
            c.start();
            await waitFor(() => snapshotPayload, 3000, 'snapshot');
            assert.deepEqual(
                mock.requests.map(r => r.msg.request),
                ['subscribe-attributes', 'subscribe-inventory', 'discover'],
            );
            assert.ok(snapshotPayload.devices.d13);
            assert.equal(c.ready, false);
            assert.deepEqual(c.events, []);
            release();
            await waitFor(() => c.ready, 3000, 'ready');
            assert.deepEqual(c.events, ['ready']);
        });

        it('sends unique correlation tokens per request', async () => {
            const c = make();
            c.start();
            await waitFor(() => c.ready);
            await Promise.all([c.request('update', { href: '/a', value: 1 }), c.request('update', { href: '/b', value: 2 })]);
            const tokens = mock.requests.map(r => r.msg.correlation_token);
            assert.ok(tokens.every(t => t !== undefined));
            assert.equal(new Set(tokens).size, tokens.length);
        });

        it('reconnects after a drop and initializes again', async () => {
            const c = make();
            c.start();
            await waitFor(() => c.ready);
            mock.dropAll();
            await waitFor(() => c.events.includes('disconnected'), 3000, 'disconnected');
            assert.equal(c.ready, false);
            await waitFor(() => c.ready && mock.handshakes.length === 2, 3000, 'second ready');
            assert.deepEqual(c.events, ['ready', 'disconnected', 'ready']);
            const names = mock.requests.map(r => r.msg.request);
            assert.deepEqual(names, [
                'subscribe-attributes',
                'subscribe-inventory',
                'discover',
                'subscribe-attributes',
                'subscribe-inventory',
                'discover',
            ]);
        });

        it('backs off between attempts and keeps the last delay', async () => {
            mock.handshakeStatus = 500;
            const c = make({ backoff: [30, 60, 90] });
            c.start();
            await waitFor(() => mock.handshakes.length >= 4, 3000, '4 attempts');
            const t = mock.handshakes.map(h => h.t);
            assert.ok(t[1] - t[0] >= 25, `gap1 ${t[1] - t[0]}`);
            assert.ok(t[2] - t[1] >= 55, `gap2 ${t[2] - t[1]}`);
            assert.ok(t[3] - t[2] >= 85, `gap3 ${t[3] - t[2]}`);
        });

        it('resets the backoff after a successful initialization', async () => {
            mock.handshakeStatus = 500;
            const c = make({ backoff: [20, 400, 400] });
            c.start();
            await waitFor(() => mock.handshakes.length >= 2, 3000, '2 attempts'); // next gap is 400
            mock.handshakeStatus = 0;
            await waitFor(() => c.ready, 3000, 'ready');
            const before = mock.handshakes.length;
            const dropAt = Date.now();
            mock.dropAll();
            await waitFor(() => mock.handshakes.length > before, 3000, 'reconnect');
            assert.ok(Date.now() - dropAt < 350, 'used the first (short) backoff again');
        });

        it('reports 401 with a token/scope hint, retries and does not repeat the error', async () => {
            mock.handshakeStatus = 401;
            const c = make();
            c.start();
            await waitFor(() => mock.handshakes.length >= 4, 3000, 'retries');
            const errors = logText('error');
            assert.equal(errors.length, 1, errors.join('|'));
            assert.match(errors[0], /401/);
            assert.match(errors[0], /token/i);
            assert.match(errors[0], /facility-control/);
            assert.equal(c.ready, false);
        });

        it('reports other handshake status codes with a firmware hint', async () => {
            mock.handshakeStatus = 404;
            const c = make();
            c.start();
            await waitFor(() => mock.handshakes.length >= 3, 3000, 'retries');
            const errors = logText('error');
            assert.equal(errors.length, 1);
            assert.match(errors[0], /404/);
            assert.match(errors[0], /4\.1/);
        });

        it('treats a request timeout during initialization as failure and reconnects', async () => {
            let first = true;
            mock.handlers.discover = (msg, conn, reply) => {
                if (first) {
                    first = false; // never answer on the first connection
                } else {
                    reply({ status: 'success', payload: mock.inventory });
                }
            };
            const c = make({ requestTimeout: 60 });
            c.start();
            await waitFor(() => c.ready, 3000, 'ready after retry');
            assert.equal(mock.handshakes.length, 2);
        });

        it('treats an error answer during initialization as failure', async () => {
            let n = 0;
            mock.handlers['subscribe-inventory'] = (msg, conn, reply) =>
                reply(n++ === 0 ? { status: 'error', payload: ['reason', 'NOPE'] } : { status: 'success' });
            const c = make();
            c.start();
            await waitFor(() => c.ready, 3000, 'ready after retry');
            assert.equal(mock.handshakes.length, 2);
            assert.equal(mock.received('discover').length, 1);
        });

        it('treats a failing snapshot step as initialization failure', async () => {
            let n = 0;
            const c = make({
                onSnapshot: async () => {
                    if (n++ === 0) {
                        throw new Error('boom');
                    }
                },
            });
            c.start();
            await waitFor(() => c.ready, 3000, 'ready after retry');
            assert.equal(mock.handshakes.length, 2);
        });

        it('terminates the connection when no pong arrives', async () => {
            await mock.close();
            mock = await startMockG1({ autoPong: false });
            const c = make({ heartbeatInterval: 40 });
            c.start();
            await waitFor(() => c.ready, 3000, 'ready');
            await waitFor(() => c.events.includes('disconnected'), 3000, 'heartbeat disconnect');
            await waitFor(() => mock.handshakes.length >= 2, 3000, 'reconnect');
        });

        it('keeps a healthy connection alive with pings', async () => {
            const c = make({ heartbeatInterval: 30 });
            c.start();
            await waitFor(() => c.ready);
            assert.ok(await staysFalse(() => c.events.includes('disconnected'), 200));
        });

        it('stop() during the handshake prevents any further attempt', async () => {
            const sockets = new Set();
            const server = net.createServer(s => {
                sockets.add(s);
                s.on('error', () => {});
                s.resume(); // read (and ignore) the upgrade request so a close is noticed
            });
            await new Promise(r => server.listen(0, '127.0.0.1', r));
            const c = make({ port: server.address().port, handshakeTimeout: 40 });
            c.start();
            await waitFor(() => sockets.size === 1, 3000, 'socket connected');
            c.stop();
            c.stop(); // idempotent
            assert.ok(await staysFalse(() => sockets.size > 1, 250), 'no reconnect after stop');
            await waitFor(() => [...sockets].every(s => s.destroyed), 3000, 'socket closed');
            await new Promise(r => server.close(r));
            assert.equal(logText('error').length, 0);
        });

        it('stop() when connected closes the socket, rejects pending requests and does not reconnect', async () => {
            const c = make();
            c.start();
            await waitFor(() => c.ready);
            mock.handlers.update = () => {};
            const p = c.request('update', { href: '/x', value: 1 });
            const rejected = assert.rejects(p, /stop/i);
            await waitFor(() => mock.received('update').length === 1);
            c.stop();
            await rejected;
            await waitFor(() => mock.conns.size === 0, 3000, 'socket closed');
            assert.ok(await staysFalse(() => mock.handshakes.length > 1, 200));
            assert.equal(c.ready, false);
            c.stop();
        });

        it('never leaves a reconnect timer behind after stop()', async () => {
            mock.handshakeStatus = 500;
            const c = make({ backoff: [30] });
            c.start();
            await waitFor(() => mock.handshakes.length >= 1);
            c.stop();
            const n = mock.handshakes.length;
            assert.ok(await staysFalse(() => mock.handshakes.length > n + 1, 200));
        });

        it('does not let a stale snapshot step of an old connection make the client ready', async () => {
            let release;
            const gate = new Promise(r => (release = r));
            let started = false;
            const c = make({
                backoff: [100000],
                onSnapshot: async () => {
                    started = true;
                    await gate;
                },
            });
            c.start();
            await waitFor(() => started);
            mock.dropAll();
            await waitFor(() => mock.conns.size === 0);
            release();
            assert.ok(await staysFalse(() => c.ready || c.events.includes('ready'), 150));
        });

        it('never logs the token', async () => {
            // 401, other status, timeout, dropped connection and refused port
            mock.handshakeStatus = 401;
            const c1 = make();
            c1.start();
            await waitFor(() => mock.handshakes.length >= 2);
            c1.stop();
            mock.handshakeStatus = 0;
            mock.handlers.discover = () => {};
            const c2 = make({ requestTimeout: 40 });
            c2.start();
            await waitFor(() => mock.handshakes.length >= 4);
            c2.stop();
            const closedPort = mock.port;
            await mock.close();
            const c3 = make({ port: closedPort });
            c3.start();
            await new Promise(r => setTimeout(r, 80));
            c3.stop();
            assert.ok(logs.length > 0);
            for (const [, text] of logs) {
                assert.ok(!text.includes(mock.token), text);
            }
            mock = await startMockG1(); // for afterEach
        });
    });

    describe('requests', () => {
        it('rejects when not connected', async () => {
            const c = make();
            await assert.rejects(c.request('update', { href: '/x', value: 1 }), /not connected/i);
        });

        it('resolves the matching request when responses arrive in swapped order', async () => {
            const c = make();
            c.start();
            await waitFor(() => c.ready);
            const held = [];
            mock.handlers.update = (msg, conn, reply) => held.push({ msg, reply });
            const p1 = c.request('update', { href: '/first', value: 1 });
            const p2 = c.request('update', { href: '/second', value: 2 });
            const r1 = assert.rejects(p1, e => e.reason === 'NWK:ROUTE_ERROR');
            await waitFor(() => held.length === 2);
            held[1].reply({ status: 'success' });
            held[0].reply({ status: 'error', payload: ['reason', 'NWK:ROUTE_ERROR'] });
            await p2;
            await r1;
        });

        it('rejects with a timeout error and ignores the late answer', async () => {
            const c = make({ requestTimeout: 40 });
            c.start();
            await waitFor(() => c.ready);
            let late;
            mock.handlers.update = (msg, conn, reply) => (late = reply);
            await assert.rejects(c.request('update', { href: '/x', value: 1 }), e => e.code === 'TIMEOUT');
            late({ status: 'success' });
            await new Promise(r => setTimeout(r, 30));
            assert.equal(c.ready, true);
        });

        it('rejects all open requests when the connection drops and never resends them', async () => {
            const c = make();
            c.start();
            await waitFor(() => c.ready);
            mock.handlers.update = () => {};
            const p = c.request('update', { href: '/x', value: 1 });
            const rej = assert.rejects(p);
            await waitFor(() => mock.received('update').length === 1);
            mock.dropAll();
            await rej;
            await waitFor(() => c.ready && mock.handshakes.length === 2, 3000, 'reconnected');
            assert.equal(mock.received('update').length, 1);
        });

        it('refuses requests larger than 10 kB without sending', async () => {
            const c = make();
            c.start();
            await waitFor(() => c.ready);
            await assert.rejects(c.request('update', { href: '/x', value: 'x'.repeat(11000) }), /10 ?kB|too large/i);
            assert.equal(mock.received('update').length, 0);
        });

        it('treats any status other than "success" as failure', async () => {
            const c = make();
            c.start();
            await waitFor(() => c.ready);
            mock.handlers.update = (msg, conn, reply) => reply({ status: 'maybe' });
            await assert.rejects(c.request('update', { href: '/x', value: 1 }), /maybe/);
        });
    });

    describe('robustness against bad input', () => {
        it('survives invalid json, non-objects, unknown tokens and unknown indications', async () => {
            const c = make();
            const seen = [];
            c.on('indication', m => seen.push(m));
            c.start();
            await waitFor(() => c.ready);
            for (const c1 of mock.conns) {
                c1.send('not json {');
                c1.send('42');
                c1.send('null');
                c1.send('[]');
                c1.send({ status: 'success', correlation_token: 'unknown-token' });
                c1.send({ foo: 'bar' });
                c1.send({ indication: 'input-event', payload: { x: 1 } });
            }
            mock.attrUpdate('/devices/d13/e1/Light/OnOff/OnState', true);
            await waitFor(() => seen.some(m => m.indication === 'attribute-update'));
            assert.equal(c.ready, true);
            await c.request('update', { href: '/x', value: 1 });
            assert.equal(logText('error').length, 0);
        });
    });
});
