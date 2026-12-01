'use strict';

/**
 * WebSocket protocol client for the ubisys G1 gateway ("Zigbee Gateway G1 HTTP REST API" rev. 1.7, chapter 3).
 * Handles connect, initialisation (subscribe, discover), request/response matching, reconnect and heartbeat.
 * Knows nothing about ioBroker.
 *
 * Events: 'ready' (initialised and snapshot applied), 'disconnected' (a session ended),
 *         'indication' (message object, only from the current connection).
 */

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

const DEFAULTS = {
    requestTimeout: 10000,
    handshakeTimeout: 10000,
    backoff: [5000, 10000, 20000, 40000, 60000],
    heartbeatInterval: 30000,
};

/** Maximum size of a request in bytes (API reference 3.2.1). */
const MAX_REQUEST_BYTES = 10 * 1024;

const noop = () => {};
const NOLOG = { debug: noop, info: noop, warn: noop, error: noop };

/**
 * Validate a host (hostname, IPv4 or IPv6 without scheme/path) and return the URL host part.
 *
 * @param {any} host configured host
 * @returns {string} host usable in a URL (IPv6 in brackets)
 */
function hostPart(host) {
    if (typeof host !== 'string' || host.trim() === '') {
        throw new Error('Invalid host: it must not be empty');
    }
    const h = host.trim();
    const bracketed = /^\[([0-9A-Fa-f:.]+)\]$/.exec(h);
    const v6 = bracketed ? bracketed[1] : h;
    if (/^[0-9A-Fa-f:.]+$/.test(v6) && (v6.match(/:/g) || []).length >= 2) {
        return `[${v6}]`;
    }
    if (/^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(h)) {
        return h;
    }
    throw new Error('Invalid host: enter only a host name or IP address without scheme, port or path');
}

/**
 * Build the WebSocket URL.
 *
 * @param {{host: any, port?: any, useTls?: boolean}} o options
 * @returns {string} ws(s) URL
 */
function buildUrl(o) {
    const h = hostPart(o.host);
    const port = o.port === undefined || o.port === null || o.port === '' ? 0 : o.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('Invalid port: it must be an integer between 0 and 65535 (0 = default)');
    }
    return `${o.useTls ? 'wss' : 'ws'}://${h}${port ? `:${port}` : ''}/api/v1/`;
}

class G1Client extends EventEmitter {
    /**
     * @param {object} options options
     * @param {string} options.host host
     * @param {number} [options.port] port, 0 = default
     * @param {boolean} [options.useTls] use wss
     * @param {string} options.token bearer token
     * @param {object} [options.log] logger with debug/info/warn/error
     * @param {number} [options.requestTimeout] ms
     * @param {number} [options.handshakeTimeout] ms
     * @param {number[]} [options.backoff] reconnect delays in ms, the last one repeats
     * @param {number} [options.heartbeatInterval] ms
     * @param {Function} [options.onSnapshot] called synchronously with the discover payload when it arrives; may return a promise
     */
    constructor(options) {
        super();
        this.options = { ...DEFAULTS, ...options };
        this.url = null;
        this.token = String(options.token || '');
        this.rawLog = { ...NOLOG, ...(options.log || {}) };
        this.onSnapshot = options.onSnapshot || null;

        this.stopped = false;
        this.started = false;
        this.session = null;
        this.sessionSeq = 0;
        this.requestSeq = 0;
        this.pending = new Map();
        this.attempt = 0;
        this.reconnectTimer = null;
        this.lastErrorKey = null;
    }

    /** @returns {boolean} true after initialisation, until the connection ends */
    get ready() {
        return !!(this.session && this.session.ready);
    }

    // ----- logging (the token never leaves this class) -----

    _scrub(text) {
        let s = String(text);
        if (this.token) {
            s = s.split(this.token).join('***');
        }
        return s;
    }

    _log(level, text) {
        try {
            this.rawLog[level](this._scrub(text));
        } catch {
            // logging must never break the client
        }
    }

    /** Log a failure; the same message is logged at error/warn level only once in a row, then at debug. */
    _logFailure(key, level, text) {
        if (this.lastErrorKey === key) {
            this._log('debug', text);
        } else {
            this.lastErrorKey = key;
            this._log(level, text);
        }
    }

    // ----- lifecycle -----

    /** Start connecting. Calling it twice has no effect. */
    start() {
        if (this.started || this.stopped) {
            return;
        }
        this.started = true;
        try {
            this.url = buildUrl(this.options);
        } catch (e) {
            this._log('error', e.message);
            return;
        }
        this._connect();
    }

    /** Stop everything: sockets, timers, pending requests. Idempotent, prevents any reconnect. */
    stop() {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        const session = this.session;
        this.session = null;
        if (session) {
            this._teardown(session);
        }
        this._rejectPending(null, new Error('Client stopped'));
    }

    _connect() {
        if (this.stopped) {
            return;
        }
        const session = { id: ++this.sessionSeq, ws: null, ready: false, alive: true, ended: false, heartbeat: null };
        this.session = session;
        let ws;
        try {
            ws = new WebSocket(this.url, {
                headers: { Authorization: `Bearer ${this.token}` },
                handshakeTimeout: this.options.handshakeTimeout,
                followRedirects: false,
            });
        } catch (e) {
            this._logFailure('construct', 'error', `Cannot open connection: ${e.message}`);
            this._endSession(session);
            return;
        }
        session.ws = ws;
        const current = () => this.session === session && !session.ended;

        ws.on('open', () => {
            if (!current()) {
                return;
            }
            this._startHeartbeat(session);
            this._initialize(session);
        });
        ws.on('message', (data, isBinary) => {
            if (!current()) {
                return;
            }
            session.alive = true;
            this._onMessage(session, data, isBinary);
        });
        ws.on('pong', () => {
            session.alive = true;
        });
        ws.on('unexpected-response', (req, res) => {
            const code = res.statusCode;
            try {
                res.resume();
                req.destroy();
            } catch {
                // ignore
            }
            if (!current()) {
                return;
            }
            if (code === 401 || code === 403) {
                this._logFailure(
                    `http-${code}`,
                    'error',
                    `Gateway refused the connection (HTTP ${code}). Check the token and its scopes (facility-discover, facility-control, facility-state).`,
                );
            } else {
                this._logFailure(
                    `http-${code}`,
                    'error',
                    `Gateway answered the WebSocket handshake with HTTP ${code}. The WebSocket API needs firmware 4.1 or newer (4.2.6 or newer recommended).`,
                );
            }
            this._endSession(session);
        });
        ws.on('error', err => {
            if (!current()) {
                return;
            }
            const msg = err && err.message ? err.message : String(err);
            this._logFailure(`err-${msg}`, 'warn', `Connection error: ${msg}`);
            // 'close' follows; the session is ended there (or by the timers)
        });
        ws.on('close', () => {
            if (this.session === session) {
                this._log('debug', 'Connection closed');
            }
            this._endSession(session);
        });
    }

    /** Remove everything belonging to a session and close its socket. */
    _teardown(session) {
        session.ended = true;
        if (session.heartbeat) {
            clearInterval(session.heartbeat);
            session.heartbeat = null;
        }
        const ws = session.ws;
        if (ws) {
            // a late 'error' (e.g. terminate while connecting) must not become an unhandled error
            ws.removeAllListeners('message');
            ws.removeAllListeners('open');
            ws.removeAllListeners('pong');
            ws.removeAllListeners('close');
            ws.removeAllListeners('unexpected-response');
            ws.removeAllListeners('error');
            ws.on('error', noop);
            try {
                ws.terminate();
            } catch {
                // ignore
            }
        }
    }

    /** A session is over (closed, failed or terminated): clean up and schedule the reconnect. */
    _endSession(session) {
        if (session.ended && this.session !== session) {
            return;
        }
        const wasCurrent = this.session === session;
        this._teardown(session);
        this._rejectPending(session, new Error('Connection closed'));
        if (!wasCurrent) {
            return;
        }
        this.session = null;
        if (this.stopped) {
            return;
        }
        this._emit('disconnected');
        this._scheduleReconnect();
    }

    _scheduleReconnect() {
        if (this.stopped || this.reconnectTimer) {
            return;
        }
        const list = this.options.backoff.length ? this.options.backoff : DEFAULTS.backoff;
        const delay = list[Math.min(this.attempt, list.length - 1)];
        this.attempt++;
        this._log('debug', `Reconnecting in ${delay} ms`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this._connect();
        }, delay);
    }

    _startHeartbeat(session) {
        session.heartbeat = setInterval(() => {
            if (this.session !== session || session.ended) {
                return;
            }
            if (!session.alive) {
                this._logFailure('heartbeat', 'warn', 'No answer from the gateway (no pong, no message), closing the connection');
                this._endSession(session);
                return;
            }
            session.alive = false;
            try {
                session.ws.ping();
            } catch {
                this._endSession(session);
            }
        }, this.options.heartbeatInterval);
    }

    _emit(event, arg) {
        try {
            this.emit(event, arg);
        } catch (e) {
            this._log('warn', `Listener for ${event} failed: ${e && e.message}`);
        }
    }

    // ----- initialisation -----

    async _initialize(session) {
        const alive = () => this.session === session && !session.ended;
        try {
            await this._send(session, 'subscribe-attributes');
            if (!alive()) {
                return;
            }
            await this._send(session, 'subscribe-inventory');
            if (!alive()) {
                return;
            }
            await this._send(session, 'discover', undefined, res => (this.onSnapshot ? this.onSnapshot(res.payload) : undefined));
            if (!alive()) {
                return;
            }
            session.ready = true;
            this.attempt = 0;
            this.lastErrorKey = null;
            this._log('info', 'Connected to the gateway');
            this._emit('ready');
        } catch (e) {
            if (alive()) {
                this._logFailure(`init-${e.message}`, 'warn', `Initialisation failed: ${e.message}`);
                this._endSession(session);
            }
        }
    }

    // ----- requests -----

    /**
     * Send a request and wait for the response. Never retries; rejects when offline.
     *
     * @param {string} name request name
     * @param {any} [payload] payload
     * @returns {Promise<any>} response message
     */
    request(name, payload) {
        const session = this.session;
        if (!session || !session.ready) {
            return Promise.reject(new Error('Not connected to the gateway'));
        }
        return this._send(session, name, payload);
    }

    /**
     * Request a new inventory snapshot. The snapshot is handed to onSnapshot synchronously on arrival.
     *
     * @returns {Promise<any>} result of onSnapshot
     */
    discover() {
        const session = this.session;
        if (!session || !session.ready) {
            return Promise.reject(new Error('Not connected to the gateway'));
        }
        return this._send(session, 'discover', undefined, res => (this.onSnapshot ? this.onSnapshot(res.payload) : undefined));
    }

    /**
     * @param {object} session session
     * @param {string} name request
     * @param {any} [payload] payload
     * @param {Function} [sync] called synchronously with the success response; its (promise) result resolves the request
     * @returns {Promise<any>} response or result of sync
     */
    _send(session, name, payload, sync) {
        return new Promise((resolve, reject) => {
            if (this.session !== session || session.ended || !session.ws || session.ws.readyState !== WebSocket.OPEN) {
                reject(new Error('Not connected to the gateway'));
                return;
            }
            const token = `${session.id}-${++this.requestSeq}`;
            const msg = { request: name, correlation_token: token };
            if (payload !== undefined) {
                msg.payload = payload;
            }
            const text = JSON.stringify(msg);
            if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) {
                reject(new Error('Request too large (limit 10 kB)'));
                return;
            }
            const entry = {
                session,
                name,
                sync,
                resolve,
                reject,
                timer: setTimeout(() => {
                    this.pending.delete(token);
                    const err = new Error(`Timeout after ${this.options.requestTimeout} ms waiting for the answer to "${name}"`);
                    err.code = 'TIMEOUT';
                    reject(err);
                }, this.options.requestTimeout),
            };
            this.pending.set(token, entry);
            session.ws.send(text, err => {
                if (err && this.pending.get(token) === entry) {
                    this._settle(token, entry);
                    reject(new Error(`Sending failed: ${err.message}`));
                }
            });
        });
    }

    _settle(token, entry) {
        clearTimeout(entry.timer);
        this.pending.delete(token);
    }

    /** Reject the open requests of one session (or all when session is null). */
    _rejectPending(session, error) {
        for (const [token, entry] of [...this.pending]) {
            if (!session || entry.session === session) {
                this._settle(token, entry);
                entry.reject(error);
            }
        }
    }

    // ----- incoming messages -----

    _onMessage(session, data, isBinary) {
        if (isBinary) {
            this._log('debug', 'Ignoring binary message');
            return;
        }
        let msg;
        try {
            msg = JSON.parse(data.toString());
        } catch {
            this._log('debug', 'Ignoring message that is not valid JSON');
            return;
        }
        if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
            this._log('debug', 'Ignoring message that is not a JSON object');
            return;
        }
        if (typeof msg.indication === 'string') {
            this._emit('indication', msg);
            return;
        }
        if ('status' in msg) {
            const token = typeof msg.correlation_token === 'string' ? msg.correlation_token : undefined;
            const entry = token !== undefined ? this.pending.get(token) : undefined;
            if (!entry || entry.session !== session) {
                this._log('debug', 'Ignoring response with unknown correlation token');
                return;
            }
            this._settle(token, entry);
            if (msg.status !== 'success') {
                let reason;
                if (Array.isArray(msg.payload) && msg.payload[0] === 'reason' && msg.payload[1] !== undefined) {
                    reason = String(msg.payload[1]);
                }
                const err = new Error(`Gateway answered "${entry.name}" with status "${msg.status}"${reason ? ` (reason: ${reason})` : ''}`);
                err.status = msg.status;
                err.reason = reason;
                entry.reject(err);
                return;
            }
            try {
                entry.resolve(entry.sync ? entry.sync(msg) : msg);
            } catch (e) {
                entry.reject(e);
            }
            return;
        }
        this._log('debug', 'Ignoring unknown message');
    }
}

module.exports = { G1Client, buildUrl, hostPart, DEFAULTS, MAX_REQUEST_BYTES };
