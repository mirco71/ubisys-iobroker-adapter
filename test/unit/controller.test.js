'use strict';

const assert = require('node:assert/strict');
const { G1Client } = require('../../lib/g1Client');
const { Controller, startController } = require('../../lib/controller');
const { startMockG1, sampleInventory, FakeAdapter, waitFor, staysFalse, H, TOKEN } = require('../helpers/mockG1');

describe('controller', () => {
    let mock;
    let adapter;
    let client;
    let ctl;
    const extras = [];

    const baseConfig = () => ({ host: '127.0.0.1', port: mock.port, useTls: false, token: TOKEN, invertLift: false });

    const clientOpts = (over = {}) => ({
        host: '127.0.0.1',
        port: mock.port,
        token: TOKEN,
        log: adapter.log,
        requestTimeout: 300,
        handshakeTimeout: 300,
        backoff: [10, 10, 10],
        heartbeatInterval: 5000,
        ...over,
    });

    /** Build adapter + client + controller; optionally start. */
    async function setup({ config = {}, latency = 0, client: clientOver = {}, debounce = 40, start = true, ready = true } = {}) {
        adapter = new FakeAdapter({ ...baseConfig(), ...config }, latency);
        client = new G1Client(clientOpts(clientOver));
        ctl = new Controller({ adapter, client, inventoryDebounce: debounce });
        extras.push(ctl);
        if (start) {
            await ctl.start();
            if (ready) {
                await waitFor(() => adapter.states.get('info.connection')?.val === true, 3000, 'info.connection true');
            }
        }
    }

    const val = id => adapter.states.get(id)?.val;
    const stateIs = (id, v) => () => adapter.states.has(id) && adapter.states.get(id).val === v && adapter.states.get(id).ack === true;
    const updates = href => mock.received('update', href);
    const warnText = () => adapter.logs.warn.join('\n');

    beforeEach(async () => {
        mock = await startMockG1();
    });

    afterEach(async () => {
        while (extras.length) {
            try {
                await extras.pop().stop();
            } catch {
                // ignore
            }
        }
        await mock.close();
    });

    describe('K1 connection state and config', () => {
        it('info.connection becomes true only after the inventory was applied and false after a drop', async () => {
            await setup({ latency: 3, ready: false });
            assert.equal(val('info.connection'), false);
            await waitFor(() => val('info.connection') === true, 3000, 'connected');
            const connIdx = adapter.stateLog.findIndex(s => s.id === 'info.connection' && s.val === true);
            const lastDataIdx = adapter.stateLog.map(s => s.id).lastIndexOf('d36.e1.TiltPercentage');
            assert.ok(lastDataIdx >= 0 && lastDataIdx < connIdx, 'data written before the connection flag');
            assert.ok(adapter.objects.has('d36.e1.TiltPercentage'));
            mock.handshakeStatus = 500;
            mock.dropAll();
            await waitFor(() => val('info.connection') === false, 3000, 'false after drop');
            mock.handshakeStatus = 0;
            await waitFor(() => val('info.connection') === true, 3000, 'true after reconnect');
        });

        it('subscribes to its own states', async () => {
            await setup();
            assert.deepEqual(adapter.subscribed, ['*']);
        });

        it('startController refuses missing or invalid configuration without connecting', async () => {
            const cases = [
                { host: '', token: TOKEN },
                { host: '127.0.0.1', token: '' },
                { host: 'http://127.0.0.1', token: TOKEN },
                { host: '127.0.0.1/api', token: TOKEN },
                { host: undefined, token: undefined },
                { host: '127.0.0.1', token: 'bad\ntoken-SECRET' },
            ];
            for (const cfg of cases) {
                const a = new FakeAdapter({ port: mock.port, useTls: false, invertLift: false, ...cfg });
                let created = 0;
                const c = await startController(a, {
                    createClient: o => {
                        created++;
                        return new G1Client({ ...o, log: a.log });
                    },
                });
                extras.push({ stop: async () => c && c.stop() });
                assert.equal(c, null, JSON.stringify(cfg));
                assert.equal(created, 0);
                assert.ok(a.logs.error.length >= 1, 'error logged');
                assert.ok(!a.allLogs().join('\n').includes('SECRET'), 'token not logged');
                assert.equal(a.states.get('info.connection')?.val, false);
            }
            assert.equal(mock.handshakes.length, 0);
        });

        it('startController connects with a valid configuration', async () => {
            adapter = new FakeAdapter(baseConfig(), 0);
            ctl = await startController(adapter, {
                createClient: o => new G1Client({ ...o, log: adapter.log, handshakeTimeout: 300, backoff: [10] }),
                inventoryDebounce: 40,
            });
            extras.push(ctl);
            await waitFor(() => val('info.connection') === true, 3000, 'connected');
            assert.equal(mock.handshakes[0].authorization, `Bearer ${TOKEN}`);
        });

        it('never writes the token to logs, states or objects', async () => {
            mock.handlers.update = (msg, conn, reply) => reply({ status: 'error', payload: ['reason', 'NWK:ROUTE_ERROR'] });
            await setup();
            await adapter.userSet(ctl, 'd2a.e1.OnState', false);
            const dump = JSON.stringify([...adapter.objects, ...adapter.states, adapter.allLogs()]);
            assert.ok(!dump.includes(TOKEN));
        });
    });

    describe('K2 objects', () => {
        it('creates the expected objects with roles and values', async () => {
            await setup();
            const ids = [...adapter.objects.keys()].sort();
            assert.deepEqual(ids, [
                'd13',
                'd13.e1',
                'd13.e1.CurrentLevel',
                'd13.e1.OnState',
                'd2a',
                'd2a.e1',
                'd2a.e1.OnState',
                'd36',
                'd36.e1',
                'd36.e1.LiftPercentage',
                'd36.e1.TiltPercentage',
                'd36.e1.down',
                'd36.e1.stop',
                'd36.e1.up',
            ]);
            assert.equal(adapter.objects.get('d13').type, 'device');
            assert.equal(adapter.objects.get('d13.e1').type, 'channel');
            assert.equal(adapter.objects.get('d13.e1.OnState').type, 'state');
            assert.equal(adapter.objects.get('d13.e1.OnState').common.role, 'switch.light');
            assert.equal(adapter.objects.get('d2a.e1.OnState').common.role, 'switch');
            assert.equal(adapter.objects.get('d13').common.name, 'Dimmer Hallway');
            assert.equal(adapter.objects.get('d36').common.name, 'J1 (5502) d36');
            assert.equal(adapter.objects.get('d36').native.hardware_address, '00:1f:ee:00:00:12:07:28');
            assert.equal(adapter.objects.get('d13.e1.OnState').native.href, H.onD13);
            for (const [id, v] of Object.entries({
                'd13.e1.CurrentLevel': 39,
                'd13.e1.OnState': false,
                'd2a.e1.OnState': true,
                'd36.e1.LiftPercentage': 89,
                'd36.e1.TiltPercentage': 0,
            })) {
                assert.deepEqual(adapter.states.get(id), { val: v, ack: true }, id);
            }
            assert.ok(!adapter.states.has('d36.e1.up'));
        });

        it('inverts the lift value with invertLift', async () => {
            await setup({ config: { invertLift: true } });
            assert.equal(val('d36.e1.LiftPercentage'), 11);
            assert.equal(val('d36.e1.TiltPercentage'), 0);
        });

        it('sets null with ack and skips a missing value', async () => {
            const inv = sampleInventory();
            const ifc = inv.devices.d36.applications.e1.services.WindowCoveringControl.interfaces.WindowCovering;
            ifc.attributes.LiftPercentage.value = null;
            delete ifc.attributes.TiltPercentage.value;
            mock.inventory = inv;
            await setup();
            assert.deepEqual(adapter.states.get('d36.e1.LiftPercentage'), { val: null, ack: true });
            assert.ok(!adapter.states.has('d36.e1.TiltPercentage'));
            assert.ok(adapter.objects.has('d36.e1.TiltPercentage'));
        });

        it('discards invalid gateway values and logs them at debug', async () => {
            const inv = sampleInventory();
            inv.devices.d13.applications.e1.services.Light.interfaces.OnOff.attributes.OnState.value = 'yes';
            inv.devices.d13.applications.e1.services.Light.interfaces.Level.attributes.CurrentLevel.value = 'high';
            mock.inventory = inv;
            await setup();
            assert.ok(!adapter.states.has('d13.e1.OnState'));
            assert.ok(!adapter.states.has('d13.e1.CurrentLevel'));
            assert.ok(adapter.logs.debug.some(l => /invalid/i.test(l)));
        });

        it('omits buttons when the inventory lists no commands and uses built hrefs', async () => {
            const inv = {
                devices: {
                    dz: {
                        applications: {
                            e1: {
                                services: {
                                    Cover: {
                                        interfaces: { WindowCovering: { attributes: { LiftPercentage: { value: 50 } } } },
                                    },
                                },
                            },
                        },
                    },
                },
            };
            mock.inventory = inv;
            await setup();
            assert.deepEqual(
                [...adapter.objects.keys()].filter(k => k.startsWith('dz.e1.')),
                ['dz.e1.LiftPercentage'],
            );
            await adapter.userSet(ctl, 'dz.e1.LiftPercentage', 25);
            assert.equal(updates('/devices/dz/e1/Cover/WindowCovering/LiftPercentage').length, 1);
        });

        it('keeps a user-changed name on later inventory refreshes', async () => {
            await setup();
            adapter.objects.get('d13').common.name = 'My dimmer';
            adapter.objects.get('d13.e1.OnState').common.name = 'My switch';
            mock.indicate('inventory-update', {});
            await waitFor(() => mock.received('discover').length === 2, 3000, 'refresh');
            await new Promise(r => setTimeout(r, 40));
            assert.equal(adapter.objects.get('d13').common.name, 'My dimmer');
            assert.equal(adapter.objects.get('d13.e1.OnState').common.name, 'My switch');
            assert.equal(adapter.objects.get('d13').native.model, 'D1-R (5603)');
        });
    });

    describe('K3 live status', () => {
        it('applies attribute updates incl. conversion', async () => {
            await setup();
            mock.attrUpdate(H.onD13, true);
            mock.attrUpdate(H.level, 0.5);
            mock.attrUpdate(H.lift, 20);
            mock.attrUpdate(H.tilt, 77.77);
            await waitFor(stateIs('d13.e1.OnState', true));
            await waitFor(stateIs('d13.e1.CurrentLevel', 50));
            await waitFor(stateIs('d36.e1.LiftPercentage', 20));
            await waitFor(stateIs('d36.e1.TiltPercentage', 77.8));
        });

        it('accepts hrefs with /v1 prefix in indications', async () => {
            await setup();
            mock.attrUpdate(`/v1${H.onD13}`, true);
            await waitFor(stateIs('d13.e1.OnState', true));
        });

        it('applies null, ignores invalid values and unknown hrefs', async () => {
            await setup();
            mock.attrUpdate(H.lift, null);
            await waitFor(stateIs('d36.e1.LiftPercentage', null));
            mock.attrUpdate(H.onD13, 'oops');
            mock.attrUpdate(H.level, 'high');
            mock.attrUpdate('/devices/unknown/e1/x/y/z', 1);
            mock.indicate('attribute-update', { value: 1 });
            mock.indicate('attribute-update', 'broken');
            mock.indicate('attribute-update', null);
            mock.attrUpdate(H.onD2a, false);
            await waitFor(stateIs('d2a.e1.OnState', false));
            assert.equal(val('d13.e1.OnState'), false);
            assert.equal(val('d13.e1.CurrentLevel'), 39);
            assert.equal(adapter.logs.error.length, 0);
        });

        it('a failing step does not block the chain', async () => {
            await setup();
            const orig = adapter.setStateAsync.bind(adapter);
            let failed = 0;
            adapter.setStateAsync = async (id, st) => {
                if (id === 'd13.e1.OnState' && failed++ === 0) {
                    throw new Error('db down');
                }
                return orig(id, st);
            };
            mock.attrUpdate(H.onD13, true);
            mock.attrUpdate(H.onD2a, false);
            await waitFor(stateIs('d2a.e1.OnState', false));
            mock.attrUpdate(H.onD13, true);
            await waitFor(stateIs('d13.e1.OnState', true));
        });

        it('keeps the newest value when updates arrive while the objects are still being created', async () => {
            // snapshot says OnState=false, updates follow immediately in the same burst
            mock.handlers.discover = (msg, conn, reply) => {
                reply({ status: 'success', payload: sampleInventory() });
                conn.send({ indication: 'attribute-update', payload: { href: H.onD2a, value: false } });
                conn.send({ indication: 'attribute-update', payload: { href: H.onD2a, value: true } });
                conn.send({ indication: 'attribute-update', payload: { href: H.level, value: 0.8 } });
            };
            await setup({ latency: 4 });
            await waitFor(stateIs('d2a.e1.OnState', true));
            await waitFor(stateIs('d13.e1.CurrentLevel', 80));
            await new Promise(r => setTimeout(r, 60));
            assert.equal(val('d2a.e1.OnState'), true);
            assert.equal(val('d13.e1.CurrentLevel'), 80);
            assert.equal(adapter.stateLog.filter(s => s.id === 'd2a.e1.OnState').at(-1).val, true);
        });

        it('keeps the newest value when an update directly follows a refresh snapshot', async () => {
            await setup({ latency: 3 });
            mock.handlers.discover = (msg, conn, reply) => {
                const inv = sampleInventory(); // OnState of d2a is true in the snapshot
                reply({ status: 'success', payload: inv });
                conn.send({ indication: 'attribute-update', payload: { href: H.onD2a, value: false } });
            };
            mock.indicate('inventory-update', {});
            await waitFor(() => mock.received('discover').length === 2);
            await waitFor(stateIs('d2a.e1.OnState', false), 3000, 'update applied after the snapshot');
            await new Promise(r => setTimeout(r, 60));
            assert.equal(val('d2a.e1.OnState'), false);
        });

        it('inventory-update triggers exactly one debounced discover and the payload is not adopted', async () => {
            await setup({ debounce: 60 });
            for (let i = 0; i < 5; i++) {
                mock.indicate('inventory-update', { devices: { dbogus: { applications: {} } } });
            }
            assert.equal(mock.received('discover').length, 1, 'not immediately');
            await waitFor(() => mock.received('discover').length === 2, 3000, 'refresh');
            assert.ok(await staysFalse(() => mock.received('discover').length > 2, 200));
            assert.ok(!adapter.objects.has('dbogus'));
        });

        it('runs an inventory-update that arrives during slow initialization once after ready', async () => {
            let first = true;
            mock.handlers.discover = (msg, conn, reply) => {
                reply({ status: 'success', payload: sampleInventory() });
                if (first) {
                    first = false;
                    const inv = sampleInventory();
                    inv.devices.dnew = JSON.parse(JSON.stringify(inv.devices.d2a).replace(/d2a/g, 'dnew'));
                    mock.inventory = inv;
                    mock.handlers.discover = (m, c, r) => r({ status: 'success', payload: mock.inventory });
                    conn.send({ indication: 'inventory-update', payload: {} });
                }
            };
            await setup({ latency: 15, debounce: 30, ready: false });
            await waitFor(() => adapter.objects.has('dnew.e1.OnState'), 5000, 'new device');
            await waitFor(stateIs('dnew.e1.OnState', true), 5000, 'new device value');
            assert.equal(mock.received('discover').length, 2);
            assert.ok(await staysFalse(() => mock.received('discover').length > 2, 250));
        });

        it('drops a pending refresh when the connection ends before ready', async () => {
            let first = true;
            mock.handlers.discover = (msg, conn, reply) => {
                reply({ status: 'success', payload: sampleInventory() });
                if (first) {
                    first = false;
                    conn.send({ indication: 'inventory-update', payload: {} });
                }
            };
            await setup({ latency: 15, debounce: 30, ready: false });
            await new Promise(r => setTimeout(r, 120)); // timer fired while not ready, refresh is pending
            assert.equal(client.ready, false);
            mock.dropAll();
            await waitFor(() => client.ready && mock.handshakes.length === 2, 8000, 'reconnected');
            assert.ok(await staysFalse(() => mock.received('discover').length > 2, 300));
            assert.equal(mock.received('discover').length, 2);
        });

        it('drops a running debounce timer of the old connection on disconnect', async () => {
            await setup({ debounce: 150 });
            mock.indicate('inventory-update', {});
            await new Promise(r => setTimeout(r, 20));
            mock.dropAll();
            await waitFor(() => client.ready && mock.handshakes.length === 2, 3000, 'reconnected');
            assert.ok(await staysFalse(() => mock.received('discover').length > 2, 350));
            assert.equal(mock.received('discover').length, 2);
        });

        it('keeps objects of removed devices but they are no longer writable', async () => {
            await setup();
            const inv = sampleInventory();
            delete inv.devices.d2a;
            mock.inventory = inv;
            mock.indicate('inventory-update', {});
            await waitFor(() => mock.received('discover').length === 2);
            await waitFor(() => !ctl.byId.has('d2a.e1.OnState'), 3000, 'snapshot applied');
            assert.ok(adapter.objects.has('d2a.e1.OnState'));
            await adapter.userSet(ctl, 'd2a.e1.OnState', false);
            assert.equal(updates(H.onD2a).length, 0);
            assert.match(warnText(), /d2a\.e1\.OnState/);
            await adapter.userSet(ctl, 'd13.e1.OnState', true);
            assert.equal(updates(H.onD13).length, 1);
        });

        it('creates objects for devices that appear later', async () => {
            await setup();
            const inv = sampleInventory();
            inv.devices.dnew = JSON.parse(JSON.stringify(inv.devices.d2a).replace(/d2a/g, 'dnew'));
            mock.inventory = inv;
            mock.indicate('inventory-update', {});
            await waitFor(() => adapter.objects.has('dnew.e1.OnState'), 3000, 'new device');
            await waitFor(stateIs('dnew.e1.OnState', true));
            await adapter.userSet(ctl, 'dnew.e1.OnState', false);
            assert.equal(updates('/devices/dnew/e1/Power/OnOff/OnState').length, 1);
        });
    });

    describe('K4 operation', () => {
        beforeEach(async () => {
            await setup();
        });

        it('sends exact update requests and acknowledges with the sent value', async () => {
            await adapter.userSet(ctl, 'd13.e1.OnState', true);
            assert.deepEqual(updates(H.onD13)[0], {
                request: 'update',
                payload: { href: H.onD13, value: true },
                correlation_token: updates(H.onD13)[0].correlation_token,
            });
            assert.deepEqual(adapter.states.get('d13.e1.OnState'), { val: true, ack: true });

            await adapter.userSet(ctl, 'd13.e1.CurrentLevel', 39);
            assert.deepEqual(updates(H.level)[0].payload, { href: H.level, value: 0.39 });
            assert.deepEqual(adapter.states.get('d13.e1.CurrentLevel'), { val: 39, ack: true });

            await adapter.userSet(ctl, 'd36.e1.LiftPercentage', 30);
            assert.deepEqual(updates(H.lift)[0].payload, { href: H.lift, value: 30 });
            assert.deepEqual(adapter.states.get('d36.e1.LiftPercentage'), { val: 30, ack: true });

            await adapter.userSet(ctl, 'd36.e1.TiltPercentage', 20);
            assert.deepEqual(updates(H.tilt)[0].payload, { href: H.tilt, value: 20 });
            assert.deepEqual(adapter.states.get('d36.e1.TiltPercentage'), { val: 20, ack: true });
        });

        it('inverts lift on write and ack when invertLift is set, tilt stays', async () => {
            await ctl.stop();
            await setup({ config: { invertLift: true } });
            await adapter.userSet(ctl, 'd36.e1.LiftPercentage', 30);
            assert.equal(updates(H.lift).at(-1).payload.value, 70);
            assert.deepEqual(adapter.states.get('d36.e1.LiftPercentage'), { val: 30, ack: true });
            await adapter.userSet(ctl, 'd36.e1.TiltPercentage', 30);
            assert.equal(updates(H.tilt).at(-1).payload.value, 30);
        });

        it('clamps numbers to 0..100', async () => {
            await adapter.userSet(ctl, 'd13.e1.CurrentLevel', 150);
            assert.equal(updates(H.level)[0].payload.value, 1);
            await adapter.userSet(ctl, 'd36.e1.LiftPercentage', -10);
            assert.equal(updates(H.lift)[0].payload.value, 0);
        });

        it('invokes up/down/stop only on true, acknowledges and resets to false', async () => {
            for (const [name, href] of [
                ['up', H.up],
                ['down', H.down],
                ['stop', H.stop],
            ]) {
                await adapter.userSet(ctl, `d36.e1.${name}`, true);
                const inv = mock.received('invoke', href);
                assert.equal(inv.length, 1, name);
                assert.deepEqual(inv[0].payload, { href });
                assert.deepEqual(adapter.states.get(`d36.e1.${name}`), { val: false, ack: true });
                assert.deepEqual(
                    adapter.stateLog.filter(s => s.id === `d36.e1.${name}`).map(s => [s.val, s.ack]),
                    [
                        [true, true],
                        [false, true],
                    ],
                    name,
                );
            }
            await adapter.userSet(ctl, 'd36.e1.up', false);
            assert.equal(mock.received('invoke').length, 3);
        });

        it('can trigger the same command again without a manual reset', async () => {
            for (let i = 1; i <= 3; i++) {
                await adapter.userSet(ctl, 'd36.e1.up', true);
                assert.equal(mock.received('invoke', H.up).length, i);
                assert.deepEqual(adapter.states.get('d36.e1.up'), { val: false, ack: true });
            }
        });

        it('resets a command after a timeout without sending it again', async () => {
            mock.handlers.invoke = () => {};
            await adapter.userSet(ctl, 'd36.e1.up', true);
            assert.equal(mock.received('invoke', H.up).length, 1);
            assert.deepEqual(adapter.states.get('d36.e1.up'), { val: false, ack: true });
        });

        it('resets a command left at true when a snapshot is applied, without sending it', async () => {
            adapter.states.set('d36.e1.up', { val: true, ack: true });
            adapter.states.set('d36.e1.down', { val: true, ack: false });
            mock.dropAll();
            await waitFor(() => !client.ready, 3000, 'offline');
            await waitFor(stateIs('d36.e1.up', false), 3000, 'up reset');
            await waitFor(stateIs('d36.e1.down', false), 3000, 'down reset');
            assert.ok(!adapter.stateLog.some(s => s.id === 'd36.e1.stop'), 'untouched command is not written');
            assert.equal(mock.received('invoke').length, 0);
        });

        it('warns and resets when a command fails', async () => {
            mock.handlers.invoke = (msg, conn, reply) => reply({ status: 'error', payload: ['reason', 'NWK:ROUTE_ERROR'] });
            await adapter.userSet(ctl, 'd36.e1.up', true);
            assert.match(warnText(), /NWK:ROUTE_ERROR/);
            assert.deepEqual(adapter.states.get('d36.e1.up'), { val: false, ack: true });
            assert.ok(!adapter.stateLog.some(s => s.id === 'd36.e1.up' && s.val === true), 'never confirmed as executed');
        });

        it('ignores ack=true, deleted states and info.*', async () => {
            const before = mock.received('update').length + mock.received('invoke').length;
            await ctl.onStateChange('ubisys.0.d13.e1.OnState', { val: true, ack: true });
            await ctl.onStateChange('ubisys.0.d13.e1.OnState', null);
            await ctl.onStateChange('ubisys.0.info.connection', { val: false, ack: false });
            assert.equal(mock.received('update').length + mock.received('invoke').length, before);
        });

        it('warns and sends nothing for invalid values', async () => {
            for (const [id, v] of [
                ['d13.e1.OnState', 1],
                ['d13.e1.OnState', 'true'],
                ['d13.e1.CurrentLevel', 'abc'],
                ['d13.e1.CurrentLevel', NaN],
                ['d13.e1.CurrentLevel', Infinity],
                ['d36.e1.LiftPercentage', null],
                ['d36.e1.TiltPercentage', true],
            ]) {
                const w = adapter.logs.warn.length;
                await adapter.userSet(ctl, id, v);
                assert.equal(adapter.logs.warn.length, w + 1, `${id}=${v}`);
            }
            assert.equal(mock.received('update').length, 0);
        });

        it('warns and sends nothing while offline, and buffers nothing', async () => {
            mock.handshakeStatus = 500;
            mock.dropAll();
            await waitFor(() => !client.ready, 3000, 'offline');
            await adapter.userSet(ctl, 'd13.e1.OnState', true);
            await adapter.userSet(ctl, 'd36.e1.up', true);
            assert.match(warnText(), /offline|not connected/i);
            assert.deepEqual(adapter.states.get('d36.e1.up'), { val: false, ack: true });
            mock.handshakeStatus = 0;
            await waitFor(() => client.ready, 3000, 'online again');
            await new Promise(r => setTimeout(r, 60));
            assert.equal(mock.received('update').length, 0);
            assert.equal(mock.received('invoke').length, 0);
        });

        it('warns with the reason and restores the last reported value on error', async () => {
            mock.handlers.update = (msg, conn, reply) => reply({ status: 'error', payload: ['reason', 'NWK:ROUTE_ERROR'] });
            await adapter.userSet(ctl, 'd13.e1.CurrentLevel', 80);
            assert.match(warnText(), /NWK:ROUTE_ERROR/);
            assert.deepEqual(adapter.states.get('d13.e1.CurrentLevel'), { val: 39, ack: true });
        });

        it('restores the last value reported by an attribute-update, not the first snapshot value', async () => {
            mock.attrUpdate(H.level, 0.6);
            await waitFor(stateIs('d13.e1.CurrentLevel', 60));
            mock.handlers.update = (msg, conn, reply) => reply({ status: 'error' });
            await adapter.userSet(ctl, 'd13.e1.CurrentLevel', 10);
            assert.deepEqual(adapter.states.get('d13.e1.CurrentLevel'), { val: 60, ack: true });
        });

        it('on timeout warns that the command may still have been executed and restores', async () => {
            await ctl.stop();
            await setup({ client: { requestTimeout: 50 } });
            mock.handlers.update = () => {};
            await adapter.userSet(ctl, 'd13.e1.OnState', true);
            assert.match(warnText(), /timeout/i);
            assert.match(warnText(), /may (still )?have been executed|not (a )?proof/i);
            assert.deepEqual(adapter.states.get('d13.e1.OnState'), { val: false, ack: true });
        });

        it('does not restore when no value was ever reported', async () => {
            await ctl.stop();
            const inv = sampleInventory();
            delete inv.devices.d13.applications.e1.services.Light.interfaces.OnOff.attributes.OnState.value;
            mock.inventory = inv;
            await setup();
            mock.handlers.update = (msg, conn, reply) => reply({ status: 'error' });
            await adapter.userSet(ctl, 'd13.e1.OnState', true);
            assert.deepEqual(adapter.states.get('d13.e1.OnState'), { val: true, ack: false });
        });

        it('lets an attribute-update that arrives before the response win over the sent value', async () => {
            mock.handlers.update = (msg, conn, reply) => {
                conn.send({ indication: 'attribute-update', payload: { href: H.level, value: 0.8 } });
                reply({ status: 'success' });
            };
            await adapter.userSet(ctl, 'd13.e1.CurrentLevel', 39);
            await new Promise(r => setTimeout(r, 40));
            assert.deepEqual(adapter.states.get('d13.e1.CurrentLevel'), { val: 80, ack: true });
            assert.equal(adapter.stateLog.filter(s => s.id === 'd13.e1.CurrentLevel').at(-1).val, 80);
        });

        it('overlapping writes: older success does not overwrite, newest decides', async () => {
            const held = [];
            mock.handlers.update = (msg, conn, reply) => held.push({ msg, reply });
            const pA = adapter.userSet(ctl, 'd13.e1.CurrentLevel', 30);
            await waitFor(() => held.length === 1);
            const pB = adapter.userSet(ctl, 'd13.e1.CurrentLevel', 60);
            await waitFor(() => held.length === 2);
            held[0].reply({ status: 'success' }); // A answers while B is pending
            await pA;
            assert.ok(!adapter.stateLog.some(s => s.id === 'd13.e1.CurrentLevel' && s.ack && s.val === 30));
            held[1].reply({ status: 'success' });
            await pB;
            assert.deepEqual(adapter.states.get('d13.e1.CurrentLevel'), { val: 60, ack: true });
        });

        it('overlapping writes with swapped answers end with the newest value', async () => {
            const held = [];
            mock.handlers.update = (msg, conn, reply) => held.push({ msg, reply });
            const pA = adapter.userSet(ctl, 'd13.e1.CurrentLevel', 30);
            await waitFor(() => held.length === 1);
            const pB = adapter.userSet(ctl, 'd13.e1.CurrentLevel', 60);
            await waitFor(() => held.length === 2);
            held[1].reply({ status: 'success' });
            await pB;
            held[0].reply({ status: 'success' });
            await pA;
            assert.deepEqual(adapter.states.get('d13.e1.CurrentLevel'), { val: 60, ack: true });
            assert.ok(!adapter.stateLog.some(s => s.id === 'd13.e1.CurrentLevel' && s.ack && s.val === 30));
        });

        it('overlapping writes: failure of the older one does not restore while a newer one runs', async () => {
            const held = [];
            mock.handlers.update = (msg, conn, reply) => held.push({ msg, reply });
            const pA = adapter.userSet(ctl, 'd13.e1.CurrentLevel', 30);
            await waitFor(() => held.length === 1);
            const pB = adapter.userSet(ctl, 'd13.e1.CurrentLevel', 60);
            await waitFor(() => held.length === 2);
            const mark = adapter.stateLog.length;
            held[0].reply({ status: 'error', payload: ['reason', 'X'] });
            await pA;
            assert.ok(!adapter.stateLog.slice(mark).some(s => s.id === 'd13.e1.CurrentLevel'));
            held[1].reply({ status: 'error', payload: ['reason', 'Y'] });
            await pB;
            assert.deepEqual(adapter.states.get('d13.e1.CurrentLevel'), { val: 39, ack: true });
        });

        it('writes to different data points do not influence each other', async () => {
            const held = [];
            mock.handlers.update = (msg, conn, reply) => held.push({ msg, reply });
            const p1 = adapter.userSet(ctl, 'd13.e1.OnState', true);
            const p2 = adapter.userSet(ctl, 'd2a.e1.OnState', false);
            await waitFor(() => held.length === 2);
            held[1].reply({ status: 'success' });
            held[0].reply({ status: 'success' });
            await Promise.all([p1, p2]);
            assert.deepEqual(adapter.states.get('d13.e1.OnState'), { val: true, ack: true });
            assert.deepEqual(adapter.states.get('d2a.e1.OnState'), { val: false, ack: true });
        });

        it('does not send an old command after a reconnect', async () => {
            mock.handlers.update = () => {};
            const p = adapter.userSet(ctl, 'd13.e1.OnState', true);
            await waitFor(() => mock.received('update').length === 1);
            mock.dropAll();
            await p;
            await waitFor(() => client.ready && mock.handshakes.length === 2, 3000, 'reconnected');
            await new Promise(r => setTimeout(r, 60));
            assert.equal(mock.received('update').length, 1);
            assert.deepEqual(adapter.states.get('d13.e1.OnState'), { val: false, ack: true });
        });
    });

    describe('K5 shutdown', () => {
        it('stop sets info.connection=false, stops the client and later changes nothing', async () => {
            await setup();
            await ctl.stop();
            assert.equal(val('info.connection'), false);
            const n = adapter.stateLog.length;
            await waitFor(() => mock.conns.size === 0, 3000, 'closed');
            assert.ok(await staysFalse(() => adapter.stateLog.length !== n || mock.handshakes.length > 1, 200));
            await ctl.stop(); // idempotent
        });

        it('stop during snapshot processing stops all state changes and never sets connection true', async () => {
            await setup({ latency: 15, ready: false });
            await waitFor(() => adapter.objects.size > 2, 3000, 'snapshot running');
            await ctl.stop();
            const logN = adapter.stateLog.length;
            const objN = adapter.objects.size;
            await new Promise(r => setTimeout(r, 200));
            assert.equal(adapter.stateLog.length, logN);
            assert.equal(adapter.objects.size, objN);
            assert.equal(val('info.connection'), false);
            assert.ok(!adapter.stateLog.some(s => s.id === 'info.connection' && s.val === true));
        });

        it('stop cancels a pending inventory debounce', async () => {
            await setup({ debounce: 80 });
            mock.indicate('inventory-update', {});
            await new Promise(r => setTimeout(r, 20));
            await ctl.stop();
            assert.ok(await staysFalse(() => mock.received('discover').length > 1, 250));
        });

        it('ignores state changes after stop', async () => {
            await setup();
            await ctl.stop();
            await adapter.userSet(ctl, 'd13.e1.OnState', true);
            assert.equal(mock.received('update').length, 0);
        });
    });
});
