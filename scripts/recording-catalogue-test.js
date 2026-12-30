'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { RecordingCatalogue } = require('../server/services/recordingCatalogue');
async function main() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-dvr-'));
    try {
        const catalogue = new RecordingCatalogue(dir);
        const rows = await Promise.all(Array.from({length: 20}, (_, i) =>
            catalogue.create({ title: 'Programme ' + i, ownerId: 'owner' })));
        assert.equal(new Set(rows.map(row => row.id)).size, 20);
        assert.equal((await catalogue.read()).length, 20);
        await assert.rejects(catalogue.setProtected(rows[0].id, true, {id:'other'}), /not found/);
        await catalogue.setProtected(rows[0].id, true, {id:'owner'});
        const restarted = new RecordingCatalogue(dir);
        assert.equal((await restarted.read()).find(row => row.id === rows[0].id).protected, true);
        await restarted.setProtected(rows[0].id, false, {id:'admin', role:'admin'});
        assert.equal((await restarted.read()).find(row => row.id === rows[0].id).protected, false);
        assert.equal((await restarted.listFor({id:'other'})).length, 0);
        assert.equal((await restarted.listFor({id:'admin', role:'admin'})).length, 20);
        const id = rows[0].id;
        assert.throws(() => restarted.mediaPath('../outside'), /Invalid recording ID/);
        await restarted.transition(id, 'pending', 'recording');
        await assert.rejects(restarted.transition(id, 'recording', 'completed'), /ENOENT/);
        await fs.writeFile(restarted.mediaPath(id), Buffer.alloc(188));
        const completed = await restarted.transition(id, 'recording', 'completed');
        assert.equal(completed.sizeBytes, 188);
        await assert.rejects(restarted.transition(id, 'recording', 'failed'), /state changed/);
        await fs.writeFile(restarted.filename, '{invalid');
        await assert.rejects(restarted.create({title:'New', ownerId:'owner'}));
        assert.equal(await fs.readFile(restarted.filename, 'utf8'), '{invalid');
        console.log('Recording catalogue tests passed');
    } finally { await fs.rm(dir, {recursive:true, force:true}); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
