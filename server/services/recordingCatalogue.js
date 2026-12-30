'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class RecordingCatalogue {
    constructor(directory) {
        this.directory = path.resolve(directory);
        this.filename = path.join(this.directory, 'recordings.json');
        this.tail = Promise.resolve();
    }
    async read() {
        let raw;
        try { raw = await fs.readFile(this.filename, 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') return []; throw error; }
        const rows = JSON.parse(raw);
        if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string') ||
            new Set(rows.map(row => row.id)).size !== rows.length) {
            throw new Error('Invalid recording catalogue');
        }
        return rows;
    }
    transaction(change) {
        const run = this.tail.then(async () => {
            await fs.mkdir(this.directory, { recursive: true });
            const rows = await this.read();
            const result = await change(rows);
            const temporary = this.filename + '.' + randomUUID() + '.tmp';
            try {
                await fs.writeFile(temporary, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
                await fs.rename(temporary, this.filename);
            } finally {
                await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
            }
            return result;
        });
        this.tail = run.catch(() => {});
        return run;
    }
    create({ title, ownerId }) {
        if (typeof title !== 'string' || !title.trim() || ownerId == null) throw new Error('Missing recording metadata');
        return this.transaction(rows => {
            const row = { id: randomUUID(), title: title.trim(), ownerId, createdAt: Date.now(),
                state: 'pending', protected: false, sizeBytes: 0 };
            rows.push(row);
            return { ...row };
        });
    }
    // Internal recorder lifecycle; never expose directly as a client mutation.
    transition(id, expected, next, sizeBytes = 0) {
        const allowed = { pending: ['recording', 'failed'], recording: ['completed', 'failed'] };
        if (!allowed[expected]?.includes(next) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
            throw new Error('Invalid recording transition');
        return this.transaction(async rows => {
            const row = rows.find(item => item.id === id);
            if (!row || row.state !== expected) throw new Error('Recording state changed');
            if (next === 'completed') {
                const filename = this.mediaPath(id);
                const stat = await fs.lstat(filename);
                if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0)
                    throw new Error('Invalid recording media');
                sizeBytes = stat.size;
            }
            row.state = next;
            row.sizeBytes = sizeBytes;
            row.updatedAt = Date.now();
            return { ...row };
        });
    }
    mediaPath(id) {
        if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
            throw new Error('Invalid recording ID');
        return path.join(this.directory, id + '.ts');
    }
    async listFor(actor) {
        if (!actor || actor.id == null) throw new Error('Authentication required');
        return (await this.read()).filter(row => actor.role === 'admin' || row.ownerId === actor.id);
    }
    setProtected(id, value, actor) {
        if (typeof value !== 'boolean' || !actor || actor.id == null) throw new Error('Invalid protection request');
        return this.transaction(rows => {
            const row = rows.find(item => item.id === id);
            if (!row || (actor.role !== 'admin' && row.ownerId !== actor.id)) throw new Error('Recording not found');
            row.protected = value;
            return { ...row };
        });
    }
}
module.exports = { RecordingCatalogue };
