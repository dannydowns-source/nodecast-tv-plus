'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { sweepTimeshiftStorage, RECOVERY_GRACE_MS } = require('../server/services/timeshiftStorage');

async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-dvr-storage-'));
    const rootDirectory = path.join(root, 'timeshift');
    const format = 'h264-aac-1080p-v1';
    const generation = '123e4567-e89b-12d3-a456-426614174000';
    const now = Date.now();
    const old = new Date(now - RECOVERY_GRACE_MS - 60000);
    const capacity = { availableBytes: 10000, reserveBytes: 1000 };
    const make = async (letter, { expired = true, marker = format, extra = null } = {}) => {
        const key = letter.repeat(64);
        const directory = path.join(rootDirectory, key, generation);
        await fs.mkdir(directory, {recursive:true});
        await fs.writeFile(path.join(directory, 'capture-format'), marker);
        await fs.writeFile(path.join(directory, 'index.m3u8'), '#EXTM3U');
        await fs.writeFile(path.join(directory, 'seg1234567890.ts'), 'media');
        if (extra) await fs.writeFile(path.join(directory, extra), 'preserve');
        if (expired) {
            for (const file of await fs.readdir(directory)) await fs.utimes(path.join(directory,file), old, old);
            await fs.utimes(directory,old,old);
        }
        return {key,directory};
    };
    const exists = filename => fs.lstat(filename).then(() => true, () => false);
    try {
        const nativeFormat = 'hevc-copy-fmp4-v1';
        const native = await make('3',{marker:nativeFormat});
        await fs.rename(path.join(native.directory,'seg1234567890.ts'),path.join(native.directory,'seg1234567890.m4s'));
        await fs.writeFile(path.join(native.directory,'init.mp4'),'init');
        for (const file of await fs.readdir(native.directory)) await fs.utimes(path.join(native.directory,file),old,old);
        await fs.utimes(native.directory,old,old);
        const abandoned = await make('a');
        const active = await make('b');
        const recent = await make('c', {expired:false});
        const unknown = await make('d', {extra:'recording.mp4'});
        const wrongFormat = await make('e', {marker:'unknown-format'});
        const pending = await make('f');
        const linked = await make('1');
        const external = path.join(root, 'permanent.mp4');
        await fs.writeFile(external,'permanent');
        await fs.link(external, path.join(linked.directory,'seg1234567891.ts'));
        await fs.utimes(linked.directory,old,old);
        const symlinkKey = path.join(rootDirectory,'2'.repeat(64));
        await fs.symlink(root,symlinkKey,'junction');
        const opts = { rootDirectory, format, nativeFormat, now, maxBytes:10000,
            isProtected:key => [active.key,pending.key].includes(key),
            readCapacity:async () => capacity };
        const result = await sweepTimeshiftStorage(opts);
        assert.equal(result.removedGenerations,2);
        assert.equal(await exists(native.directory),false);
        assert.equal(await exists(abandoned.directory),false);
        for (const item of [active,recent,unknown,wrongFormat,pending,linked]) {
            assert.equal(await exists(path.join(item.directory,'seg1234567890.ts')),true);
        }
        assert.equal(await exists(symlinkKey),true);
        assert.equal(await fs.readFile(external,'utf8'),'permanent');
        assert.equal(await fs.readFile(path.join(unknown.directory,'recording.mp4'),'utf8'),'preserve');
        assert.ok(result.usedBytes > 0);
        assert.equal(result.canWrite,true);
        assert.equal((await sweepTimeshiftStorage({...opts,maxBytes:result.usedBytes})).canWrite,false);
        assert.equal((await sweepTimeshiftStorage({...opts,readCapacity:async()=>({availableBytes:1000,reserveBytes:1000})})).canWrite,false);
        await assert.rejects(sweepTimeshiftStorage({...opts,readCapacity:async()=>{throw Error('unavailable');}}));
        assert.equal(await exists(active.directory),true);
        const rerun = await sweepTimeshiftStorage(opts);
        assert.equal(rerun.removedGenerations,0);
        console.log('Timeshift storage tests passed.');
    } finally { await fs.rm(root,{recursive:true,force:true}); }
}

main().catch(error => { console.error(error); process.exitCode=1; });
