'use strict';

const assert = require('node:assert/strict');
const { normalizeHref, sanitizeId, parseInventory, fromApi, toApi } = require('../../lib/mapping');
const { sampleInventory } = require('../helpers/mockG1');

const byId = list => Object.fromEntries(list.map(x => [x.id, x]));

describe('mapping: helpers', () => {
    it('normalizeHref removes a leading /v1 only before a slash', () => {
        assert.equal(normalizeHref('/v1/devices/d1/e1'), '/devices/d1/e1');
        assert.equal(normalizeHref('/devices/d1/e1'), '/devices/d1/e1');
        assert.equal(normalizeHref('/v10/x'), '/v10/x');
        assert.equal(normalizeHref('/devices/v1/x'), '/devices/v1/x');
        assert.equal(normalizeHref(undefined), undefined);
    });

    it('sanitizeId replaces everything except A-Za-z0-9_-', () => {
        assert.equal(sanitizeId('a b.c/d'), 'a_b_c_d');
        assert.equal(sanitizeId('Ok_1-2'), 'Ok_1-2');
    });
});

describe('mapping: conversion', () => {
    it('bool accepts only booleans', () => {
        assert.deepEqual(fromApi('bool', true), { status: 'ok', value: true });
        assert.equal(fromApi('bool', 1).status, 'invalid');
        assert.equal(fromApi('bool', 'true').status, 'invalid');
        assert.deepEqual(toApi('bool', false), { ok: true, value: false });
        assert.equal(toApi('bool', 1).ok, false);
        assert.equal(toApi('bool', 'true').ok, false);
    });

    it('null and missing values are distinguished', () => {
        assert.deepEqual(fromApi('level', null), { status: 'null' });
        assert.deepEqual(fromApi('level', undefined), { status: 'missing' });
    });

    it('level maps 0..1 to 0..100 and back', () => {
        assert.equal(fromApi('level', 0.39).value, 39);
        assert.equal(fromApi('level', 0.248).value, 24.8);
        assert.equal(fromApi('level', 0.2484).value, 24.8);
        assert.equal(fromApi('level', 1).value, 100);
        assert.equal(fromApi('level', '0.5').status, 'invalid');
        assert.equal(fromApi('level', NaN).status, 'invalid');
        assert.equal(fromApi('level', Infinity).status, 'invalid');
        assert.equal(toApi('level', 39).value, 0.39);
        assert.equal(toApi('level', 7).value, 0.07);
        assert.equal(toApi('level', 150).value, 1);
        assert.equal(toApi('level', -5).value, 0);
        assert.equal(toApi('level', NaN).ok, false);
        assert.equal(toApi('level', '39').ok, false);
        assert.equal(toApi('level', Infinity).ok, false);
    });

    it('lift is inverted in both directions only with invertLift', () => {
        assert.equal(fromApi('lift', 89).value, 89);
        assert.equal(fromApi('lift', 89, { invertLift: true }).value, 11);
        assert.equal(fromApi('lift', 33.33).value, 33.3);
        assert.equal(toApi('lift', 30).value, 30);
        assert.equal(toApi('lift', 30, { invertLift: true }).value, 70);
        assert.equal(toApi('lift', 130, { invertLift: true }).value, 0);
        assert.equal(toApi('lift', -1).value, 0);
    });

    it('tilt is never inverted', () => {
        assert.equal(fromApi('tilt', 20, { invertLift: true }).value, 20);
        assert.equal(toApi('tilt', 20, { invertLift: true }).value, 20);
        assert.equal(toApi('tilt', 120).value, 100);
    });

    it('commands trigger only on true', () => {
        assert.equal(toApi('command', true).ok, true);
        assert.equal(toApi('command', false).ok, false);
        assert.equal(toApi('command', 1).ok, false);
    });
});

describe('mapping: parseInventory with API sample data (2.2.9)', () => {
    const inv = parseInventory(sampleInventory());
    const states = byId(inv.states);

    it('creates exactly the expected states', () => {
        assert.deepEqual(Object.keys(states).sort(), [
            'd13.e1.CurrentLevel',
            'd13.e1.OnState',
            'd2a.e1.OnState',
            'd36.e1.LiftPercentage',
            'd36.e1.TiltPercentage',
            'd36.e1.down',
            'd36.e1.stop',
            'd36.e1.up',
        ]);
    });

    it('creates devices and channels only for supported data points', () => {
        assert.deepEqual(inv.devices.map(d => d.id).sort(), ['d13', 'd2a', 'd36']);
        assert.deepEqual(inv.channels.map(c => c.id).sort(), ['d13.e1', 'd2a.e1', 'd36.e1']);
    });

    it('names and native', () => {
        const dev = byId(inv.devices);
        const ch = byId(inv.channels);
        assert.equal(dev.d13.name, 'Dimmer Hallway');
        assert.equal(dev.d36.name, 'J1 (5502) d36'); // empty description
        assert.equal(ch['d36.e1'].name, 'Window Blind');
        assert.deepEqual(dev.d36.native, {
            href: '/devices/d36',
            model: 'J1 (5502)',
            vendor: 'ubisys',
            hardware_address: '00:1f:ee:00:00:12:07:28',
        });
        assert.equal(dev.d13.native.hardware_address, undefined);
        assert.equal(ch['d36.e1'].native.hardware_address, '00:1f:ee:00:00:00:08:29/1');
        assert.equal(ch['d36.e1'].native.href, '/devices/d36/e1');
    });

    it('roles, types and units', () => {
        assert.equal(states['d13.e1.OnState'].common.role, 'switch.light');
        assert.equal(states['d2a.e1.OnState'].common.role, 'switch');
        const lvl = states['d13.e1.CurrentLevel'].common;
        assert.deepEqual(
            [lvl.type, lvl.role, lvl.unit, lvl.min, lvl.max, lvl.read, lvl.write],
            ['number', 'level.dimmer', '%', 0, 100, true, true],
        );
        assert.equal(states['d36.e1.LiftPercentage'].common.role, 'level.blind');
        assert.equal(states['d36.e1.TiltPercentage'].common.role, 'level.tilt');
        assert.equal(states['d36.e1.up'].common.role, 'button.open.blind');
        assert.equal(states['d36.e1.down'].common.role, 'button.close.blind');
        assert.equal(states['d36.e1.stop'].common.role, 'button.stop.blind');
        const up = states['d36.e1.up'].common;
        assert.deepEqual([up.type, up.read, up.write], ['boolean', false, true]);
    });

    it('normalizes hrefs (no /v1) and keeps raw API values', () => {
        assert.equal(states['d13.e1.CurrentLevel'].href, '/devices/d13/e1/Light/Level/CurrentLevel');
        assert.equal(states['d36.e1.up'].href, '/devices/d36/e1/WindowCoveringControl/WindowCovering/up');
        assert.equal(states['d13.e1.CurrentLevel'].value, 0.39);
        assert.equal(states['d36.e1.LiftPercentage'].value, 89);
        assert.equal(states['d36.e1.up'].kind, 'command');
        assert.equal(states['d13.e1.OnState'].kind, 'attribute');
    });
});

describe('mapping: parseInventory edge cases', () => {
    const mk = (interfaces, extra = {}) => ({
        devices: {
            dx: {
                applications: {
                    e1: { services: { Svc: { interfaces } } },
                },
                ...extra,
            },
        },
    });

    it('builds a missing href from the keys', () => {
        const inv = parseInventory(mk({ OnOff: { attributes: { OnState: { value: true } } } }));
        assert.equal(inv.states[0].href, '/devices/dx/e1/Svc/OnOff/OnState');
        assert.equal(inv.devices[0].native.href, '/devices/dx');
    });

    it('handles missing and null values, and no commands in inventory', () => {
        const inv = parseInventory(
            mk({
                WindowCovering: {
                    attributes: { LiftPercentage: { href: '/devices/dx/a/b/c/Lift', value: null }, TiltPercentage: { href: '/x' } },
                },
            }),
        );
        const s = byId(inv.states);
        assert.equal(s['dx.e1.LiftPercentage'].value, null);
        assert.equal('value' in s['dx.e1.TiltPercentage'] && s['dx.e1.TiltPercentage'].value !== undefined, false);
        assert.deepEqual(Object.keys(s).sort(), ['dx.e1.LiftPercentage', 'dx.e1.TiltPercentage']);
    });

    it('ignores unknown interfaces, unknown attributes and unknown commands', () => {
        const inv = parseInventory(
            mk({
                ColorControl: { attributes: { Hue: { value: 1 } } },
                OnOff: { attributes: { OnState: { value: true }, Weird: { value: 1 } }, commands: { toggle: { href: '/t' } } },
            }),
        );
        assert.deepEqual(
            inv.states.map(s => s.id),
            ['dx.e1.OnState'],
        );
    });

    it('creates no device for an inventory without supported data points', () => {
        const inv = parseInventory(mk({ UbisysAutomationSwitch: { attributes: {} } }));
        assert.deepEqual(inv.devices, []);
        assert.deepEqual(inv.channels, []);
        assert.deepEqual(inv.states, []);
    });

    it('uses the long id for all colliding names in one application', () => {
        const payload = {
            devices: {
                dx: {
                    applications: {
                        e1: {
                            services: {
                                Light: { interfaces: { OnOff: { attributes: { OnState: { value: true } } } } },
                                Power: {
                                    interfaces: {
                                        OnOff: { attributes: { OnState: { value: false } } },
                                        Level: { attributes: { CurrentLevel: { value: 0.5 } } },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        };
        const ids = parseInventory(payload)
            .states.map(s => s.id)
            .sort();
        assert.deepEqual(ids, ['dx.e1.CurrentLevel', 'dx.e1.Light_OnOff_OnState', 'dx.e1.Power_OnOff_OnState']);
    });

    it('treats attribute and command with the same name as a collision', () => {
        // contrived but covered by the spec: "Attribute und Kommandos zusammen"
        const payload = {
            devices: {
                dx: {
                    applications: {
                        e1: {
                            services: {
                                A: { interfaces: { WindowCovering: { attributes: { LiftPercentage: { value: 1 } } } } },
                                B: { interfaces: { WindowCovering: { commands: { up: { href: '/u' } } } } },
                                C: { interfaces: { WindowCovering: { commands: { up: { href: '/u2' } } } } },
                            },
                        },
                    },
                },
            },
        };
        const ids = parseInventory(payload)
            .states.map(s => s.id)
            .sort();
        assert.deepEqual(ids, ['dx.e1.LiftPercentage', 'dx.e1.B_WindowCovering_up', 'dx.e1.C_WindowCovering_up'].sort());
    });

    it('sanitizes ids but keeps the real keys in hrefs', () => {
        const payload = {
            devices: {
                'd 1': {
                    applications: { 'e.1': { services: { Svc: { interfaces: { OnOff: { attributes: { OnState: { value: true } } } } } } } },
                },
            },
        };
        const inv = parseInventory(payload);
        assert.equal(inv.states[0].id, 'd_1.e_1.OnState');
        assert.equal(inv.states[0].href, '/devices/d 1/e.1/Svc/OnOff/OnState');
    });

    it('tolerates garbage without throwing', () => {
        for (const bad of [null, undefined, 5, 'x', [], {}, { devices: 5 }, { devices: { d: null } }, { devices: { d: { applications: 7 } } }]) {
            const inv = parseInventory(bad);
            assert.deepEqual(inv.states, []);
        }
    });
});
