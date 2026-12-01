'use strict';

/**
 * Test helpers.
 *
 * - startMockG1(): real WebSocket server on 127.0.0.1 that only models behaviour documented in the
 *   "Zigbee Gateway G1 HTTP REST API" (rev. 1.7). It does NOT prove that a real G1 behaves the same.
 * - FakeAdapter: in-memory stand-in for the parts of the ioBroker adapter API the controller uses.
 * - waitFor(): wait for a condition instead of fixed sleeps.
 */

const { WebSocketServer } = require('ws');

const TOKEN = 'tok-SECRET-1234567890';

/** Shortened sample data after API reference section 2.2.9 (D1-R, S1-R, J1). hrefs with "/v1" like in the HTTP doc. */
function sampleInventory() {
    return {
        devices: {
            d13: {
                applications: {
                    e1: {
                        description: 'Hallway Light',
                        href: '/v1/devices/d13/e1',
                        services: {
                            Light: {
                                href: '/v1/devices/d13/e1/Light',
                                interfaces: {
                                    Level: {
                                        attributes: {
                                            CurrentLevel: { href: '/v1/devices/d13/e1/Light/Level/CurrentLevel', value: 0.39 },
                                        },
                                    },
                                    OnOff: {
                                        attributes: {
                                            OnState: { href: '/v1/devices/d13/e1/Light/OnOff/OnState', value: false },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                description: 'Dimmer Hallway',
                model: 'D1-R (5603)',
                vendor: 'ubisys',
            },
            d2a: {
                applications: {
                    e1: {
                        description: 'Entrance Light',
                        href: '/v1/devices/d2a/e1',
                        services: {
                            Power: {
                                href: '/v1/devices/d2a/e1/Power',
                                interfaces: {
                                    OnOff: {
                                        attributes: {
                                            OnState: { href: '/v1/devices/d2a/e1/Power/OnOff/OnState', value: true },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                description: 'Entrance S1-R',
                model: 'S1-R (5601)',
                vendor: 'ubisys',
            },
            d36: {
                applications: {
                    e1: {
                        description: 'Window Blind',
                        hardware_address: '00:1f:ee:00:00:00:08:29/1',
                        href: '/v1/devices/d36/e1',
                        services: {
                            WindowCoveringControl: {
                                href: '/v1/devices/d36/e1/WindowCoveringControl',
                                interfaces: {
                                    WindowCovering: {
                                        attributes: {
                                            LiftPercentage: {
                                                href: '/v1/devices/d36/e1/WindowCoveringControl/WindowCovering/LiftPercentage',
                                                value: 89,
                                            },
                                            TiltPercentage: {
                                                href: '/v1/devices/d36/e1/WindowCoveringControl/WindowCovering/TiltPercentage',
                                                value: 0,
                                            },
                                        },
                                        commands: {
                                            down: { href: '/v1/devices/d36/e1/WindowCoveringControl/WindowCovering/down' },
                                            stop: { href: '/v1/devices/d36/e1/WindowCoveringControl/WindowCovering/stop' },
                                            up: { href: '/v1/devices/d36/e1/WindowCoveringControl/WindowCovering/up' },
                                        },
                                        href: '/v1/devices/d36/e1/WindowCoveringControl/WindowCovering',
                                        type: 'TiltBlindLiftAndTilt',
                                    },
                                },
                            },
                        },
                    },
                    e2: {
                        description: 'Window Blind Inputs',
                        hardware_address: '00:1f:ee:00:00:00:08:29/2',
                        href: '/v1/devices/d36/e2',
                        services: {
                            Switch: {
                                href: '/v1/devices/d36/e2/Switch',
                                interfaces: {
                                    UbisysAutomationSwitch: {
                                        attributes: {},
                                        href: '/v1/devices/d36/e2/Switch/UbisysAutomationSwitch',
                                    },
                                },
                            },
                        },
                    },
                },
                description: '',
                hardware_address: '00:1f:ee:00:00:12:07:28',
                href: '/v1/devices/d36',
                model: 'J1 (5502)',
                vendor: 'ubisys',
            },
        },
        groups: { g1: { description: 'Hallway lights', href: '/v1/groups/g1' } },
        scenes: { s5: { description: 'Hallway Light On/dimmed', href: '/v1/scenes/s5' } },
    };
}

/** Href prefixes used by the sample inventory without the "/v1" prefix (as the WebSocket delivers them). */
const H = {
    level: '/devices/d13/e1/Light/Level/CurrentLevel',
    onD13: '/devices/d13/e1/Light/OnOff/OnState',
    onD2a: '/devices/d2a/e1/Power/OnOff/OnState',
    lift: '/devices/d36/e1/WindowCoveringControl/WindowCovering/LiftPercentage',
    tilt: '/devices/d36/e1/WindowCoveringControl/WindowCovering/TiltPercentage',
    up: '/devices/d36/e1/WindowCoveringControl/WindowCovering/up',
    down: '/devices/d36/e1/WindowCoveringControl/WindowCovering/down',
    stop: '/devices/d36/e1/WindowCoveringControl/WindowCovering/stop',
};

/**
 * Wait until fn() returns something truthy.
 *
 * @param {() => any} fn condition
 * @param {number} [timeout] max. wait in ms
 * @param {string} [what] description for the error message
 */
async function waitFor(fn, timeout = 3000, what = 'condition') {
    const start = Date.now();
    for (;;) {
        let v;
        try {
            v = await fn();
        } catch {
            v = false;
        }
        if (v) {
            return v;
        }
        if (Date.now() - start > timeout) {
            throw new Error(`Timeout waiting for ${what}`);
        }
        await new Promise(r => setTimeout(r, 3));
    }
}

/** Assert that fn() stays falsy for a short time. */
async function staysFalse(fn, ms = 60) {
    const start = Date.now();
    while (Date.now() - start < ms) {
        if (await fn()) {
            return false;
        }
        await new Promise(r => setTimeout(r, 5));
    }
    return true;
}

/**
 * Start a mock G1 WebSocket server.
 *
 * @param {object} [opts] options
 * @param {string} [opts.token] expected bearer token
 * @param {object} [opts.inventory] payload returned by "discover"
 * @param {number} [opts.handshakeStatus] answer the upgrade with this HTTP status instead
 * @param {boolean} [opts.autoPong] answer pings (default true)
 * @param {boolean} [opts.checkAuth] require path and bearer header (default true)
 */
async function startMockG1(opts = {}) {
    const token = opts.token || TOKEN;
    const mock = {
        token,
        inventory: opts.inventory || sampleInventory(),
        /** every request received: {conn, msg} */
        requests: [],
        /** open connections */
        conns: new Set(),
        /** all upgrade attempts: {url, authorization, subprotocol} */
        handshakes: [],
        handshakeStatus: opts.handshakeStatus || 0,
        checkAuth: opts.checkAuth !== false,
        /**
         * Per request handler: (msg, conn, reply) => void. reply(obj) answers with echoed correlation_token.
         * Replace entries to delay, reorder or fail responses.
         */
        handlers: {},
    };

    const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: 0,
        autoPong: opts.autoPong !== false,
        verifyClient: (info, cb) => {
            mock.handshakes.push({
                url: info.req.url,
                authorization: info.req.headers.authorization,
                subprotocol: info.req.headers['sec-websocket-protocol'],
                t: Date.now(),
            });
            if (mock.handshakeStatus) {
                return cb(false, mock.handshakeStatus, 'handshake refused');
            }
            if (mock.checkAuth) {
                if (info.req.url !== '/api/v1/' || info.req.headers.authorization !== `Bearer ${mock.token}`) {
                    return cb(false, 401, 'Unauthorized');
                }
            }
            cb(true);
        },
    });
    await new Promise(resolve => wss.once('listening', resolve));
    mock.port = wss.address().port;

    const defaults = {
        'subscribe-attributes': (msg, conn, reply) => reply({ status: 'success' }),
        'subscribe-inventory': (msg, conn, reply) => reply({ status: 'success' }),
        discover: (msg, conn, reply) => reply({ status: 'success', payload: JSON.parse(JSON.stringify(mock.inventory)) }),
        update: (msg, conn, reply) => reply({ status: 'success' }),
        invoke: (msg, conn, reply) => reply({ status: 'success' }),
    };

    wss.on('connection', ws => {
        const conn = {
            ws,
            requests: [],
            send: obj => ws.readyState === 1 && ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)),
        };
        mock.conns.add(conn);
        ws.on('close', () => mock.conns.delete(conn));
        ws.on('error', () => {});
        ws.on('message', data => {
            let msg;
            try {
                msg = JSON.parse(data.toString());
            } catch {
                return;
            }
            mock.requests.push({ conn, msg });
            conn.requests.push(msg);
            const reply = obj => {
                const out = { ...obj };
                if (msg.correlation_token !== undefined) {
                    out.correlation_token = msg.correlation_token;
                }
                conn.send(out);
            };
            const handler = mock.handlers[msg.request] || defaults[msg.request];
            if (handler) {
                handler(msg, conn, reply);
            } else {
                reply({ status: 'error', payload: ['reason', 'UNKNOWN_REQUEST'] });
            }
        });
    });

    /** Requests of a given type, optionally restricted by href. */
    mock.received = (name, href) =>
        mock.requests.map(r => r.msg).filter(m => m.request === name && (!href || (m.payload && m.payload.href === href)));
    /** Send an indication to every open connection. */
    mock.indicate = (indication, payload) => {
        for (const c of mock.conns) {
            c.send({ indication, payload });
        }
    };
    mock.attrUpdate = (href, value) => mock.indicate('attribute-update', { href, value });
    mock.dropAll = () => {
        for (const c of mock.conns) {
            c.ws.terminate();
        }
    };
    mock.close = async () => {
        mock.dropAll();
        await new Promise(resolve => wss.close(() => resolve()));
    };
    return mock;
}

/** In-memory replacement for the adapter API used by lib/controller.js. */
class FakeAdapter {
    /**
     * @param {object} config adapter.config
     * @param {number} [latency] ms each async call takes (to provoke interleaving)
     */
    constructor(config, latency = 0) {
        this.namespace = 'ubisys.0';
        this.config = config;
        this.latency = latency;
        this.objects = new Map();
        this.states = new Map();
        /** every setState call in order: {id, val, ack} */
        this.stateLog = [];
        this.subscribed = [];
        this.logs = { debug: [], info: [], warn: [], error: [], silly: [] };
        this.log = {};
        for (const level of Object.keys(this.logs)) {
            this.log[level] = text => this.logs[level].push(String(text));
        }
    }

    async _lag() {
        await new Promise(r => (this.latency > 0 ? setTimeout(r, this.latency) : setImmediate(r)));
    }

    allLogs() {
        return Object.values(this.logs).flat();
    }

    async getObjectAsync(id) {
        await this._lag();
        const o = this.objects.get(id);
        return o ? JSON.parse(JSON.stringify(o)) : null;
    }

    async setObjectAsync(id, obj) {
        await this._lag();
        this.objects.set(id, JSON.parse(JSON.stringify(obj)));
        return { id };
    }

    async extendObjectAsync(id, part) {
        await this._lag();
        const old = this.objects.get(id) || {};
        const merge = (a, b) => {
            const r = { ...a };
            for (const [k, v] of Object.entries(b)) {
                r[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(a && a[k] ? a[k] : {}, v) : v;
            }
            return r;
        };
        this.objects.set(id, merge(old, JSON.parse(JSON.stringify(part))));
        return { id };
    }

    async setStateAsync(id, state) {
        await this._lag();
        const s = typeof state === 'object' && state !== null ? state : { val: state, ack: false };
        this.stateLog.push({ id, val: s.val, ack: !!s.ack });
        this.states.set(id, { val: s.val, ack: !!s.ack });
        return { id };
    }

    async getStateAsync(id) {
        await this._lag();
        return this.states.get(id) || null;
    }

    async subscribeStatesAsync(pattern) {
        this.subscribed.push(pattern);
    }

    /** Simulate a user write (ack=false) through the state change handler. */
    userSet(controller, id, val) {
        this.states.set(id, { val, ack: false });
        return controller.onStateChange(`${this.namespace}.${id}`, { val, ack: false });
    }
}

module.exports = { startMockG1, sampleInventory, FakeAdapter, waitFor, staysFalse, TOKEN, H };
