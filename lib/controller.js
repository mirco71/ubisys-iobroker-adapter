'use strict';

/**
 * Connects the G1 client with the adapter API. Client and adapter are injected, so this runs without js-controller.
 *
 * Ordering rule: inventory snapshots and attribute updates are processed strictly one after another, in the
 * order they were received (promise chain). The chain entries are created synchronously when a message
 * arrives, never later from a promise callback.
 */

const { hostPart } = require('./g1Client');
const { normalizeHref, parseInventory, fromApi, toApi } = require('./mapping');

const DEFAULT_INVENTORY_DEBOUNCE = 2000;

/**
 * Check the adapter configuration.
 *
 * @param {object} config adapter.config
 * @returns {{ok: true, options: object} | {ok: false, errors: string[]}} result
 */
function validateConfig(config) {
    const cfg = config || {};
    const errors = [];
    let host;
    if (typeof cfg.host !== 'string' || cfg.host.trim() === '') {
        errors.push('No host configured. Enter the host name or IP address of the gateway in the adapter settings.');
    } else {
        try {
            host = hostPart(cfg.host);
        } catch (e) {
            errors.push(`${e.message}.`);
        }
    }
    const token = typeof cfg.token === 'string' ? cfg.token.trim() : '';
    if (!token) {
        errors.push('No token configured. Create an authentication token in the gateway web interface and enter it in the adapter settings.');
    } else if (!/^[\x21-\x7e]+$/.test(token)) {
        errors.push('The configured token contains invalid characters (spaces or non-ASCII characters). Please enter it again.');
    }
    let port = cfg.port === undefined || cfg.port === null || cfg.port === '' ? 0 : Number(cfg.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        errors.push('Invalid port: it must be between 0 and 65535 (0 = default).');
        port = 0;
    }
    if (errors.length) {
        return { ok: false, errors };
    }
    return { ok: true, options: { host: cfg.host.trim(), port, useTls: !!cfg.useTls, token, invertLift: !!cfg.invertLift } };
}

class Controller {
    /**
     * @param {object} deps dependencies
     * @param {object} deps.adapter adapter API (namespace, config, log, *Async state/object functions)
     * @param {object} deps.client G1Client (or compatible)
     * @param {number} [deps.inventoryDebounce] ms to wait after an inventory-update before discovering again
     */
    constructor({ adapter, client, inventoryDebounce = DEFAULT_INVENTORY_DEBOUNCE }) {
        this.adapter = adapter;
        this.client = client;
        this.inventoryDebounce = inventoryDebounce;
        this.invertLift = !!(adapter.config && adapter.config.invertLift);
        this.log = adapter.log;

        this.stopped = false;
        this.chain = Promise.resolve();
        this.byHref = new Map();
        this.byId = new Map();
        /** href -> last value reported by the gateway (state domain, may be null) */
        this.reported = new Map();
        /** href -> number of attribute-update indications received */
        this.updateCount = new Map();
        /** href -> sequence number of the newest write */
        this.writeSeq = new Map();
        this.connValue = null;
        this.debounceTimer = null;
        this.refreshPending = false;

        client.onSnapshot = payload => this.enqueue(() => this._applySnapshot(payload));
        client.on('indication', msg => this._onIndication(msg));
        client.on('ready', () => {
            this._queueConnectionSync();
            if (this.refreshPending) {
                this.refreshPending = false;
                this._refreshInventory();
            }
        });
        client.on('disconnected', () => {
            // the next initialisation discovers a fresh state anyway
            this.refreshPending = false;
            if (this.debounceTimer) {
                clearTimeout(this.debounceTimer);
                this.debounceTimer = null;
            }
            this._queueConnectionSync();
        });
    }

    // ----- lifecycle -----

    async start() {
        await this._setConnection(false);
        if (this.stopped) {
            return;
        }
        await this.adapter.subscribeStatesAsync('*');
        if (!this.stopped) {
            this.client.start();
        }
    }

    /** Stop client and timers; afterwards no state changes come from the chain. */
    async stop() {
        const first = !this.stopped;
        this.stopped = true;
        this.refreshPending = false;
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }
        try {
            this.client.stop();
        } catch (e) {
            this.log.warn(`Stopping the client failed: ${e.message}`);
        }
        if (first) {
            try {
                await this.adapter.setStateAsync('info.connection', { val: false, ack: true });
                this.connValue = false;
            } catch (e) {
                this.log.warn(`Cannot set info.connection: ${e.message}`);
            }
        }
    }

    // ----- serial processing -----

    /**
     * Append a step to the chain. An error in a step never blocks the following ones.
     *
     * @param {Function} fn step
     * @returns {Promise<any>} result of the step
     */
    enqueue(fn) {
        const p = this.chain.then(() => {
            if (this.stopped) {
                throw new Error('Adapter is stopping');
            }
            return fn();
        });
        this.chain = p.catch(() => {});
        return p;
    }

    /** Fire-and-forget step, errors are logged. */
    _run(fn, what) {
        return this.enqueue(fn).catch(e => {
            if (!this.stopped) {
                this.log.warn(`${what} failed: ${e && e.message}`);
            }
        });
    }

    async _setConnection(val) {
        if (this.connValue === val) {
            return;
        }
        this.connValue = val;
        await this.adapter.setStateAsync('info.connection', { val, ack: true });
    }

    _queueConnectionSync() {
        // evaluated when the step runs, so a late step of an old connection cannot set true again
        this._run(() => this._setConnection(!this.stopped && this.client.ready), 'Updating info.connection');
    }

    // ----- incoming -----

    _onIndication(msg) {
        if (msg.indication === 'attribute-update') {
            const p = msg.payload;
            if (!p || typeof p !== 'object' || typeof p.href !== 'string') {
                this.log.debug('Ignoring attribute-update without href');
                return;
            }
            const href = normalizeHref(p.href);
            // counted synchronously on arrival (used to decide whether a write answer may overwrite the value)
            this.updateCount.set(href, (this.updateCount.get(href) || 0) + 1);
            const value = p.value;
            this._run(() => this._applyValue(href, value), 'Applying attribute update');
        } else if (msg.indication === 'inventory-update') {
            // only a signal; the payload is not used
            if (this.debounceTimer) {
                clearTimeout(this.debounceTimer);
            }
            this.debounceTimer = setTimeout(() => {
                this.debounceTimer = null;
                if (this.stopped) {
                    return;
                }
                if (!this.client.ready) {
                    this.refreshPending = true; // run once after the next 'ready'
                    return;
                }
                this._refreshInventory();
            }, this.inventoryDebounce);
        } else {
            this.log.debug(`Ignoring indication ${String(msg.indication)}`);
        }
    }

    _refreshInventory() {
        this.client.discover().catch(e => {
            if (!this.stopped) {
                this.log.warn(`Refreshing the inventory failed: ${e.message}`);
            }
        });
    }

    /** Write a value reported by the gateway to its state. Runs inside the chain. */
    async _applyValue(href, raw) {
        const entry = this.byHref.get(href);
        if (!entry || entry.kind !== 'attribute') {
            this.log.debug(`Ignoring value for unknown href ${href}`);
            return;
        }
        const r = fromApi(entry.conv, raw, { invertLift: this.invertLift });
        if (r.status === 'missing') {
            return;
        }
        if (r.status === 'invalid') {
            this.log.debug(`Discarding invalid value for ${entry.id}: ${r.reason}`);
            return;
        }
        const value = r.status === 'null' ? null : r.value;
        this.reported.set(href, value);
        await this.adapter.setStateAsync(entry.id, { val: value, ack: true });
    }

    /** Create/update objects and values from a discover payload. Runs inside the chain. */
    async _applySnapshot(payload) {
        if (!payload || typeof payload !== 'object' || typeof payload.devices !== 'object' || payload.devices === null) {
            throw new Error('Gateway sent an invalid inventory');
        }
        const inv = parseInventory(payload);
        for (const id of inv.skipped) {
            this.log.warn(`Skipping ${id}: duplicate object id`);
        }
        const check = () => {
            if (this.stopped) {
                throw new Error('Adapter is stopping');
            }
        };
        for (const d of inv.devices) {
            await this._ensureObject(d.id, 'device', { name: d.name }, d.native);
            check();
        }
        for (const c of inv.channels) {
            await this._ensureObject(c.id, 'channel', { name: c.name }, c.native);
            check();
        }
        for (const s of inv.states) {
            await this._ensureObject(s.id, 'state', s.common, s.native);
            check();
        }

        // hrefs of devices that vanished are dropped here; their objects stay
        const byHref = new Map();
        const byId = new Map();
        for (const s of inv.states) {
            const entry = { id: s.id, href: s.href, kind: s.kind, conv: s.conv };
            byHref.set(s.href, entry);
            byId.set(s.id, entry);
        }
        this.byHref = byHref;
        this.byId = byId;
        for (const href of [...this.reported.keys()]) {
            if (!byHref.has(href)) {
                this.reported.delete(href);
            }
        }

        for (const s of inv.states) {
            if (s.kind === 'attribute') {
                await this._applyValue(s.href, s.value);
                check();
            } else {
                // left over from a crash or from version 0.1.0
                const state = await this.adapter.getStateAsync(s.id);
                check();
                if (state && state.val === true) {
                    await this.adapter.setStateAsync(s.id, { val: false, ack: true });
                    check();
                }
            }
        }
    }

    /** Create an object, or update an existing one without touching a (user-changed) name. */
    async _ensureObject(id, type, common, native) {
        const existing = await this.adapter.getObjectAsync(id);
        if (this.stopped) {
            throw new Error('Adapter is stopping');
        }
        if (existing) {
            const { name, ...rest } = common; // keep the name the user may have changed
            void name;
            await this.adapter.extendObjectAsync(id, { common: rest, native });
        } else {
            await this.adapter.setObjectAsync(id, { type, common, native });
        }
    }

    // ----- writing -----

    /**
     * Handle a state change (full id with namespace).
     *
     * @param {string} fullId state id
     * @param {object|null} state new state
     * @returns {Promise<void>} resolves when the write is completely handled
     */
    async onStateChange(fullId, state) {
        if (this.stopped || !state || state.ack !== false) {
            return;
        }
        const prefix = `${this.adapter.namespace}.`;
        const id = fullId.startsWith(prefix) ? fullId.slice(prefix.length) : fullId;
        if (id.startsWith('info.')) {
            return;
        }
        const entry = this.byId.get(id);
        if (!entry) {
            this.log.warn(`${id} cannot be written: the data point is not (or no longer) provided by the gateway`);
            return;
        }
        if (entry.kind === 'command') {
            return this._writeCommand(entry, state);
        }
        return this._writeAttribute(entry, state);
    }

    async _writeCommand(entry, state) {
        const r = toApi('command', state.val);
        if (!r.ok) {
            this.log.debug(`${entry.id}: ignoring ${JSON.stringify(state.val)} (${r.reason})`);
            return;
        }
        if (!this.client.ready) {
            this.log.warn(`${entry.id}: not sent, the gateway is offline`);
            return this._resetCommand(entry);
        }
        try {
            await this.client.request('invoke', { href: entry.href });
        } catch (e) {
            this.log.warn(`${entry.id}: command failed: ${this._describe(e)}`);
            return this._resetCommand(entry);
        }
        await this._run(async () => {
            await this.adapter.setStateAsync(entry.id, { val: true, ack: true });
            await this.adapter.setStateAsync(entry.id, { val: false, ack: true });
        }, 'Acknowledging command');
    }

    /** Put a command back to false, so that triggers which only react to changes work again. */
    _resetCommand(entry) {
        return this._run(() => this.adapter.setStateAsync(entry.id, { val: false, ack: true }), 'Resetting command');
    }

    async _writeAttribute(entry, state) {
        const opts = { invertLift: this.invertLift };
        const r = toApi(entry.conv, state.val, opts);
        if (!r.ok) {
            this.log.warn(`${entry.id}: value not sent, ${r.reason}`);
            return;
        }
        if (!this.client.ready) {
            this.log.warn(`${entry.id}: not sent, the gateway is offline`);
            return;
        }
        const href = entry.href;
        // both counters are taken synchronously at the start of the write
        const mySeq = (this.writeSeq.get(href) || 0) + 1;
        this.writeSeq.set(href, mySeq);
        const updatesAtStart = this.updateCount.get(href) || 0;
        const stillCurrent = () => this.writeSeq.get(href) === mySeq && (this.updateCount.get(href) || 0) === updatesAtStart;
        const isNewest = () => this.writeSeq.get(href) === mySeq;
        // what the gateway would report for this value
        const shown = fromApi(entry.conv, r.value, opts).value;

        let error = null;
        try {
            await this.client.request('update', { href, value: r.value });
        } catch (e) {
            error = e;
        }

        if (!error) {
            if (!stillCurrent()) {
                return;
            }
            await this._run(async () => {
                if (!stillCurrent()) {
                    return; // checked again right before setting
                }
                await this.adapter.setStateAsync(entry.id, { val: shown, ack: true });
            }, 'Acknowledging write');
            return;
        }

        let text = `${entry.id}: write failed: ${this._describe(error)}`;
        if (error.code === 'TIMEOUT') {
            text += '. A timeout does not prove that the command was not executed; it may still have been executed.';
        }
        this.log.warn(text);
        if (!isNewest()) {
            return;
        }
        await this._run(async () => {
            if (!isNewest() || !this.reported.has(href)) {
                return;
            }
            await this.adapter.setStateAsync(entry.id, { val: this.reported.get(href), ack: true });
        }, 'Restoring value');
    }

    _describe(e) {
        return e && e.message ? e.message : String(e);
    }
}

/**
 * Validate the configuration, then create and start a controller. Returns null if the configuration is unusable.
 *
 * @param {object} adapter adapter API
 * @param {object} deps dependencies
 * @param {Function} deps.createClient factory (options) => client
 * @param {number} [deps.inventoryDebounce] ms
 * @returns {Promise<Controller|null>} the running controller
 */
async function startController(adapter, { createClient, inventoryDebounce } = {}) {
    const v = validateConfig(adapter.config);
    if (!v.ok) {
        for (const e of v.errors) {
            adapter.log.error(e);
        }
        try {
            await adapter.setStateAsync('info.connection', { val: false, ack: true });
        } catch {
            // ignore
        }
        return null;
    }
    const o = v.options;
    const log = {
        debug: m => adapter.log.debug(m),
        info: m => adapter.log.info(m),
        warn: m => adapter.log.warn(m),
        error: m => adapter.log.error(m),
    };
    const client = createClient({ host: o.host, port: o.port, useTls: o.useTls, token: o.token, log });
    const controller = new Controller({ adapter, client, inventoryDebounce });
    await controller.start();
    return controller;
}

module.exports = { Controller, startController, validateConfig };
