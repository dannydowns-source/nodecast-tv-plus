'use strict';
// A candidate inventory is not an approval. Only reviewed, checked-in records
// can authorize an exact executable. Never infer licensing from npm metadata.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const useful = value => typeof value === 'string' && value.trim().length > 0;

function inspect(kind, source, filename, platform = process.platform + '-' + process.arch, approvals = null) {
    const file = fs.realpathSync(filename);
    const digest = sha256(file);
    if (approvals && !approvals.some(a => a.kind === kind && a.source === source && a.platform === platform && a.sha256 === digest)) {
        throw new Error('Unapproved binary before execution: ' + kind + ' (' + source + ')');
    }
    const result = spawnSync(file, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (result.status !== 0) throw new Error(`${kind} (${source}) version probe failed`);
    const output = result.stdout || '';
    const version = output.split(/\r?\n/)[0];
    const configuration = output.split(/\r?\n/).find(line => line.startsWith('configuration:'));
    if (!version.startsWith(kind + ' version ') || !configuration) throw new Error(`${kind} (${source}) missing build information`);
    return { kind, source, platform, filename: path.basename(file), sha256: digest, version, configuration };
}

function verify(records, approvals, evidenceRoot = root) {
    if (!Array.isArray(records) || !records.some(r => r.kind === 'ffmpeg' && r.source === 'npm') || !records.some(r => r.kind === 'ffprobe' && r.source === 'npm')) throw new Error('Both npm binary candidates are required');
    if (!Array.isArray(approvals)) throw new Error('Invalid approval manifest');
    for (const record of records) {
        if (!hex.test(record.sha256) || !useful(record.version) || !useful(record.configuration)) throw new Error('Invalid binary inventory');
        if (/(?:^|\s)--enable-nonfree(?:\s|$)/.test(record.configuration)) throw new Error(`Nonfree build rejected: ${record.kind}`);
        const matches = approvals.filter(entry => ['kind','source','platform','sha256','version','configuration'].every(key => entry[key] === record[key]));
        if (matches.length !== 1) throw new Error(`Unapproved exact binary: ${record.kind} (${record.source}, ${record.platform}, ${record.sha256})`);
        const approval = matches[0];
        if (!['GPL-2.0-or-later','GPL-3.0-or-later','LGPL-2.1-or-later','LGPL-3.0-or-later'].includes(approval.license) || !useful(approval.origin) || !useful(approval.correspondingSource) || !useful(approval.buildInstructions) || !useful(approval.reviewedBy)) throw new Error(`Incomplete compliance approval: ${record.kind}`);
        if (!Array.isArray(approval.evidence) || !approval.evidence.length) throw new Error(`Missing compliance evidence: ${record.kind}`);
        for (const evidence of approval.evidence) {
            if (!useful(evidence.path) || !hex.test(evidence.sha256)) throw new Error('Invalid evidence entry');
            const file = fs.realpathSync(path.resolve(evidenceRoot, evidence.path));
            const rel = path.relative(fs.realpathSync(evidenceRoot), file);
            if (rel.startsWith('..') || path.isAbsolute(rel) || sha256(file) !== evidence.sha256) throw new Error('Compliance evidence missing or mismatched');
        }
    }
    return true;
}

function windowsInventory(approvals = null) {
    if (process.platform !== 'win32') throw new Error('Windows audit must run on Windows');
    const platform = process.platform + '-' + process.arch;
    const records = [inspect('ffmpeg','npm',require('ffmpeg-static'),platform,approvals), inspect('ffprobe','npm',require('@ffprobe-installer/ffprobe').path,platform,approvals)];
    // Check the first system executable too, because the application currently
    // prefers system binaries over npm binaries when they are available.
    for (const kind of ['ffmpeg', 'ffprobe']) {
        const found = spawnSync('where.exe', [kind + '.exe'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
        if (found.status === 1) continue;
        if (found.status !== 0) throw new Error(`Unable to resolve system ${kind}`);
        const file = found.stdout.split(/\r?\n/).find(Boolean);
        if (!file) throw new Error(`Missing resolved system ${kind}`);
        records.push(inspect(kind,'system',file,platform,approvals));
    }
    return records;
}

if (require.main === module) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname,'media-release-approvals.json'),'utf8'));
        if (manifest.schema !== 1 || !Array.isArray(manifest.approvals)) throw new Error('Unsupported approval schema');
        const installed = process.argv[2] === '--installed';
        const records = windowsInventory(installed ? manifest.approvals : null);
        const report = installed ? null : process.argv[2];
        if (report) fs.writeFileSync(report, JSON.stringify({ schema: 1, records }, null, 2) + '\n');
        verify(records, manifest.approvals);
        console.log('Exact Windows media binary approval gate passed.');
    } catch (error) {
        console.error('Media release gate blocked: ' + error.message);
        process.exitCode = 1;
    }
}
module.exports = { verify, inspect, sha256 };
