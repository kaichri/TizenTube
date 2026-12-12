'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {createRequire} = require('node:module');

async function main() {
    const [anchor, originalPath, targetPath] = process.argv.slice(2);
    if (!targetPath) throw new Error('Provide the signer anchor, original WGT and target WGT.');
    const JSZip = createRequire(anchor)('jszip');
    const [original, target] = await Promise.all([originalPath, targetPath].map(async path =>
        JSZip.loadAsync(await fs.readFile(path))));
    const signatures = /^(?:author-signature|signature\d+)\.xml$/i;
    const payload = archive => Object.values(archive.files)
        .filter(entry => !entry.dir && !signatures.test(entry.name))
        .map(entry => entry.name).sort();
    const entries = payload(original);
    assert.deepEqual(payload(target), entries);
    for (const name of entries) {
        const [before, after] = await Promise.all([original, target].map(archive =>
            archive.file(name).async('nodebuffer')));
        assert.ok(before.equals(after), `Payload changed: ${name}`);
    }
    assert.ok(target.file('author-signature.xml'));
    assert.ok(target.file('signature1.xml'));
    console.log(`Payload verified: ${entries.length} files are byte-identical.`);
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
