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
    const managed = Array.isArray(records) && records.some(r => r?.source === 'managed');
    if (managed) {
        if (records.length !== 2 || !['ffmpeg','ffprobe'].every(kind => records.some(r =>
            r?.kind === kind && r.source === 'managed' && r.platform === 'win32-x64')) ||
            !useful(records[0]?.pairId) || records[0].pairId !== records[1]?.pairId) throw new Error('Both matching managed media binaries are required');
    } else if (!Array.isArray(records) || !records.some(r => r?.kind === 'ffmpeg' && r.source === 'npm') || !records.some(r => r?.kind === 'ffprobe' && r.source === 'npm')) throw new Error('Both npm binary candidates are required');
    if (!Array.isArray(approvals)) throw new Error('Invalid approval manifest');
    for (const record of records) {
        if (!hex.test(record.sha256) || !useful(record.version) || !useful(record.configuration)) throw new Error('Invalid binary inventory');
        if (/(?:^|\s)--enable-nonfree(?:\s|$)/.test(record.configuration)) throw new Error(`Nonfree build rejected: ${record.kind}`);
        const matches = approvals.filter(entry => ['kind','source','platform','sha256','version','configuration',...(managed ? ['pairId'] : [])].every(key => entry[key] === record[key]));
        if (matches.length !== 1) throw new Error(`Unapproved exact binary: ${record.kind} (${record.source}, ${record.platform}, ${record.sha256})`);
        const approval = matches[0];
        if (managed && (!/(?:^|\s)--enable-gpl(?:\s|$)/.test(record.configuration) || !approval.license?.startsWith('GPL-'))) throw new Error('Managed GPL configuration required');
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
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Managed Windows audit requires Windows x64');
    const pin = require('./media-distribution.json');
    const directory = path.join(root,'media');
    if (approvals) {
        // Confirm the pinned pair and its evidence before running either binary.
        const pair = require('../server/services/ffmpegBinary').resolveManagedMediaPair(directory, approvals);
        if (pair.ffmpeg.pairId !== pin.pairId) throw new Error('Managed pair differs from distribution pin');
        const approvedRecords = ['ffmpeg','ffprobe'].map(kind => approvals.find(a =>
            a.kind === kind && a.source === 'managed' && a.platform === pin.platform &&
            a.pairId === pin.pairId && a.sha256 === sha256(pair[kind].path)));
        verify(approvedRecords, approvals);
    }
    return ['ffmpeg','ffprobe'].map(kind => ({
        ...inspect(kind,'managed',path.join(directory,kind+'.exe'),pin.platform,approvals),
        pairId:pin.pairId
    }));
}

if (require.main === module) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname,'media-release-approvals.json'),'utf8'));
        if (manifest.schema !== 1 || !Array.isArray(manifest.approvals)) throw new Error('Unsupported approval schema');
        const installed = process.argv[2] === '--installed';
        const candidate = process.argv[2] === '--candidate';
        const records = windowsInventory(installed ? manifest.approvals : null);
        const report = installed ? null : candidate ? process.argv[3] : process.argv[2];
        if (report) fs.writeFileSync(report, JSON.stringify({ schema: 1, records }, null, 2) + '\n');
        if (candidate) {
            if (!report) throw new Error('Candidate inventory requires an output path');
            console.log('Candidate inventory only; not approved for release.');
        } else {
            verify(records, manifest.approvals);
            console.log('Exact Windows media binary approval gate passed.');
        }
    } catch (error) {
        console.error('Media release gate blocked: ' + error.message);
        process.exitCode = 1;
    }
}
module.exports = { verify, inspect, sha256 };
