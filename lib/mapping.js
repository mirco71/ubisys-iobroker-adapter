'use strict';

/**
 * Pure functions: G1 inventory -> object definitions, value conversion.
 * Knows nothing about ioBroker adapters or WebSockets.
 */

/**
 * Remove a leading "/v1" (the WebSocket protocol hrefs have none, some documentation examples do).
 *
 * @param {any} href href as received
 * @returns {any} normalized href
 */
function normalizeHref(href) {
    if (typeof href !== 'string') {
        return href;
    }
    return href.replace(/^\/v1(?=\/)/, '');
}

/**
 * @param {string} s any string
 * @returns {string} id part with everything except A-Za-z0-9_- replaced by "_"
 */
function sanitizeId(s) {
    return String(s).replace(/[^A-Za-z0-9_-]/g, '_');
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clamp100 = n => Math.min(100, Math.max(0, n));
const round1 = n => Math.round(n * 10) / 10;
/** Remove floating point noise (e.g. 100 - 33.3). */
const clean = n => Math.round(n * 1e6) / 1e6;

/**
 * Converters per data point kind. fromApi gets a finite number / boolean and returns the state value.
 * toApi gets the state value and returns the API value. Both are only called with validated input.
 */
const CONVERTERS = {
    bool: {
        valid: v => typeof v === 'boolean',
        from: v => v,
        to: v => v,
    },
    level: {
        valid: v => typeof v === 'number' && Number.isFinite(v),
        from: v => round1(clamp100(v * 100)),
        to: v => clean(clamp100(v) / 100),
    },
    lift: {
        valid: v => typeof v === 'number' && Number.isFinite(v),
        from: (v, o) => round1(o.invertLift ? 100 - clamp100(v) : clamp100(v)),
        to: (v, o) => clean(o.invertLift ? 100 - clamp100(v) : clamp100(v)),
    },
    tilt: {
        valid: v => typeof v === 'number' && Number.isFinite(v),
        from: v => round1(clamp100(v)),
        to: v => clean(clamp100(v)),
    },
};

/**
 * Convert a value reported by the gateway into a state value.
 *
 * @param {string} conv converter name (bool, level, lift, tilt)
 * @param {any} raw value from the API (undefined = field missing)
 * @param {{invertLift?: boolean}} [opts] options
 * @returns {{status: 'ok', value: any} | {status: 'null'} | {status: 'missing'} | {status: 'invalid', reason: string}} result
 */
function fromApi(conv, raw, opts = {}) {
    if (raw === undefined) {
        return { status: 'missing' };
    }
    if (raw === null) {
        return { status: 'null' };
    }
    const c = CONVERTERS[conv];
    if (!c) {
        return { status: 'invalid', reason: `unknown converter ${conv}` };
    }
    if (!c.valid(raw)) {
        return { status: 'invalid', reason: `unexpected value ${JSON.stringify(raw)}` };
    }
    return { status: 'ok', value: c.from(raw, opts) };
}

/**
 * Convert a state value written by the user into an API value.
 *
 * @param {string} conv converter name (bool, level, lift, tilt, command)
 * @param {any} value state value
 * @param {{invertLift?: boolean}} [opts] options
 * @returns {{ok: true, value?: any} | {ok: false, reason: string}} result
 */
function toApi(conv, value, opts = {}) {
    if (conv === 'command') {
        return value === true ? { ok: true } : { ok: false, reason: 'commands are triggered by true only' };
    }
    const c = CONVERTERS[conv];
    if (!c) {
        return { ok: false, reason: `unknown converter ${conv}` };
    }
    if (!c.valid(value)) {
        return { ok: false, reason: `invalid value ${JSON.stringify(value)}` };
    }
    return { ok: true, value: c.to(value, opts) };
}

const NUM = { type: 'number', unit: '%', min: 0, max: 100, read: true, write: true };

/** Supported data points: interface -> attribute/command -> definition. */
const SUPPORTED = {
    OnOff: {
        attributes: { OnState: { conv: 'bool', common: svc => ({ type: 'boolean', role: svc === 'Light' ? 'switch.light' : 'switch', read: true, write: true }) } },
    },
    Level: {
        attributes: { CurrentLevel: { conv: 'level', common: () => ({ ...NUM, role: 'level.dimmer' }) } },
    },
    WindowCovering: {
        attributes: {
            LiftPercentage: { conv: 'lift', common: () => ({ ...NUM, role: 'level.blind' }) },
            TiltPercentage: { conv: 'tilt', common: () => ({ ...NUM, role: 'level.tilt' }) },
        },
        commands: {
            up: { role: 'button.open.blind' },
            down: { role: 'button.close.blind' },
            stop: { role: 'button.stop.blind' },
        },
    },
};

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function pickNative(src, extra) {
    const native = { ...extra };
    for (const key of ['model', 'vendor', 'hardware_address']) {
        if (typeof src[key] === 'string' && src[key] !== '') {
            native[key] = src[key];
        }
    }
    return native;
}

/**
 * Turn a discover payload into object definitions.
 *
 * @param {any} payload discover payload ({devices: {...}})
 * @returns {{devices: object[], channels: object[], states: object[], skipped: string[]}} definitions; ids are relative to the adapter namespace
 */
function parseInventory(payload) {
    const result = { devices: [], channels: [], states: [], skipped: [] };
    const devices = isObj(payload) && isObj(payload.devices) ? payload.devices : {};
    const usedIds = new Set();

    for (const [devKey, dev] of Object.entries(devices)) {
        if (!isObj(dev) || !isObj(dev.applications)) {
            continue;
        }
        const devId = sanitizeId(devKey);
        const channelsOfDev = [];

        for (const [appKey, app] of Object.entries(dev.applications)) {
            if (!isObj(app) || !isObj(app.services)) {
                continue;
            }
            const appId = `${devId}.${sanitizeId(appKey)}`;
            const candidates = [];

            for (const [svcKey, svc] of Object.entries(app.services)) {
                if (!isObj(svc) || !isObj(svc.interfaces)) {
                    continue;
                }
                for (const [ifKey, ifc] of Object.entries(svc.interfaces)) {
                    const def = own(SUPPORTED, ifKey) ? SUPPORTED[ifKey] : null;
                    if (!def || !isObj(ifc)) {
                        continue;
                    }
                    const base = `/devices/${devKey}/${appKey}/${svcKey}/${ifKey}`;
                    if (isObj(ifc.attributes)) {
                        for (const [name, attr] of Object.entries(ifc.attributes)) {
                            if (!own(def.attributes || {}, name) || !isObj(attr)) {
                                continue;
                            }
                            const d = def.attributes[name];
                            candidates.push({
                                kind: 'attribute',
                                name,
                                svcKey,
                                ifKey,
                                conv: d.conv,
                                common: d.common(svcKey),
                                href: typeof attr.href === 'string' && attr.href ? normalizeHref(attr.href) : `${base}/${name}`,
                                value: attr.value,
                            });
                        }
                    }
                    if (isObj(ifc.commands)) {
                        for (const [name, cmd] of Object.entries(ifc.commands)) {
                            if (!own(def.commands || {}, name) || !isObj(cmd)) {
                                continue;
                            }
                            candidates.push({
                                kind: 'command',
                                name,
                                svcKey,
                                ifKey,
                                conv: 'command',
                                common: { type: 'boolean', role: def.commands[name].role, read: false, write: true, def: false },
                                href: typeof cmd.href === 'string' && cmd.href ? normalizeHref(cmd.href) : `${base}/${name}`,
                                value: undefined,
                            });
                        }
                    }
                }
            }

            if (!candidates.length) {
                continue;
            }

            // Names occurring more than once in this application get the long id
            const counts = new Map();
            for (const c of candidates) {
                counts.set(c.name, (counts.get(c.name) || 0) + 1);
            }
            const appStates = [];
            for (const c of candidates) {
                const part = counts.get(c.name) > 1 ? sanitizeId(`${c.svcKey}_${c.ifKey}_${c.name}`) : sanitizeId(c.name);
                const id = `${appId}.${part}`;
                if (usedIds.has(id)) {
                    result.skipped.push(id);
                    continue;
                }
                usedIds.add(id);
                appStates.push({
                    id,
                    channelId: appId,
                    deviceId: devId,
                    kind: c.kind,
                    conv: c.conv,
                    href: c.href,
                    value: c.value,
                    common: { name: part, ...c.common },
                    native: { href: c.href, [c.kind === 'command' ? 'command' : 'attribute']: c.name },
                });
            }
            if (!appStates.length) {
                continue;
            }
            result.states.push(...appStates);
            channelsOfDev.push({
                id: appId,
                deviceId: devId,
                name: typeof app.description === 'string' && app.description !== '' ? app.description : appKey,
                native: pickNative(app, { href: typeof app.href === 'string' && app.href ? normalizeHref(app.href) : `/devices/${devKey}/${appKey}` }),
            });
        }

        if (channelsOfDev.length) {
            const model = typeof dev.model === 'string' ? dev.model : '';
            result.devices.push({
                id: devId,
                name: typeof dev.description === 'string' && dev.description !== '' ? dev.description : `${model ? `${model} ` : ''}${devKey}`,
                native: pickNative(dev, { href: typeof dev.href === 'string' && dev.href ? normalizeHref(dev.href) : `/devices/${devKey}` }),
            });
            result.channels.push(...channelsOfDev);
        }
    }
    return result;
}

module.exports = { normalizeHref, sanitizeId, parseInventory, fromApi, toApi };
