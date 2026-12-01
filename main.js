'use strict';

/*
 * ioBroker adapter for the ubisys Zigbee Gateway G1. Wiring only; the logic lives in lib/.
 */

const utils = require('@iobroker/adapter-core');
const { G1Client } = require('./lib/g1Client');
const { startController } = require('./lib/controller');

class Ubisys extends utils.Adapter {
    /** @param {Partial<utils.AdapterOptions>} [options] adapter options */
    constructor(options) {
        super({ ...options, name: 'ubisys' });
        this.controller = null;
        this.unloaded = false;
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        try {
            const controller = await startController(this, { createClient: options => new G1Client(options) });
            if (this.unloaded && controller) {
                await controller.stop();
            } else {
                this.controller = controller;
            }
        } catch (e) {
            this.log.error(`Start failed: ${e && e.message}`);
        }
    }

    /**
     * @param {string} id state id
     * @param {ioBroker.State | null | undefined} state new state
     */
    onStateChange(id, state) {
        if (this.controller) {
            this.controller.onStateChange(id, state).catch(e => this.log.warn(`Handling ${id} failed: ${e && e.message}`));
        }
    }

    /** @param {() => void} callback must always be called */
    onUnload(callback) {
        this.unloaded = true;
        let timer;
        const finish = () => {
            clearTimeout(timer);
            try {
                callback();
            } catch {
                // nothing left to do
            }
        };
        try {
            const stopping = this.controller ? this.controller.stop() : Promise.resolve();
            // do not wait forever for the last state write
            timer = setTimeout(finish, 2000);
            Promise.resolve(stopping).then(finish, finish);
        } catch {
            finish();
        }
    }
}

if (require.main !== module) {
    // export the constructor in compact mode
    module.exports = options => new Ubisys(options);
} else {
    // otherwise start the instance directly
    new Ubisys();
}
