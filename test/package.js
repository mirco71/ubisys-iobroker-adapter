'use strict';

const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const path = require('node:path');
const { tests } = require('@iobroker/testing');

const root = path.join(__dirname, '..');
const ioPackage = require('../io-package.json');
const pkg = require('../package.json');

// Standard ioBroker package checks (downloads the public JSON schemas from GitHub).
tests.packageFiles(root);

describe('K5 package contents', () => {
    it('token is encrypted and protected', () => {
        assert.deepEqual(ioPackage.encryptedNative, ['token']);
        assert.deepEqual(ioPackage.protectedNative, ['token']);
        assert.equal(ioPackage.native.token, '');
    });

    it('declares the agreed platform data', () => {
        assert.equal(ioPackage.common.mode, 'daemon');
        assert.equal(ioPackage.common.tier, 3);
        assert.equal(ioPackage.common.type, 'lighting');
        assert.equal(ioPackage.common.connectionType, 'local');
        assert.equal(ioPackage.common.dataSource, 'push');
        assert.equal(ioPackage.common.adminUI.config, 'json');
        assert.deepEqual(ioPackage.common.dependencies, [{ 'js-controller': '>=6.0.11' }]);
        assert.deepEqual(ioPackage.common.globalDependencies, [{ admin: '>=7.0.0' }]);
        assert.equal(pkg.engines.node, '>=22');
    });

    it('pins all dependencies exactly', () => {
        for (const group of [pkg.dependencies, pkg.devDependencies]) {
            for (const [name, version] of Object.entries(group)) {
                assert.match(version, /^\d+\.\d+\.\d+$/, name);
            }
        }
        assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@iobroker/adapter-core', 'ws']);
        assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['@iobroker/testing', 'mocha']);
    });

    it('npm pack contains only the intended files', function () {
        this.timeout(60000);
        const out = execSync('npm pack --dry-run --json --ignore-scripts', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const files = JSON.parse(out)[0].files.map(f => f.path.replace(/\\/g, '/'));
        const allowed = f =>
            ['main.js', 'io-package.json', 'LICENSE', 'README.md', 'package.json'].includes(f) ||
            /^lib\/[^/]+\.js$/.test(f) ||
            /^admin\/[^/]+$/.test(f);
        const bad = files.filter(f => !allowed(f));
        assert.deepEqual(bad, []);
        for (const need of ['main.js', 'lib/g1Client.js', 'lib/mapping.js', 'lib/controller.js', 'io-package.json', 'admin/jsonConfig.json', 'admin/ubisys.svg']) {
            assert.ok(files.includes(need), `${need} missing`);
        }
    });
});
