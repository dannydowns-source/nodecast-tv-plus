'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

function systemCommandAvailable(command, spawn = spawnSync) {
    const result = spawn(command, ['-version'], {
        stdio: 'ignore',
        windowsHide: true
    });
    return result.status === 0;
}

function normalizeBundledPath(binaryPath) {
    if (!binaryPath) return null;
    return binaryPath.includes('app.asar')
        ? binaryPath.replace('app.asar', 'app.asar.unpacked')
        : binaryPath;
}

// Managed mode is opt-in until a reviewed matched pair is provisioned.
function resolveManagedMediaPair(directory, approvals) {
    if (!path.isAbsolute(directory) || !Array.isArray(approvals)) throw new Error('Invalid managed media configuration');
    const platform = process.platform + '-' + process.arch;
    const pair = {};
    for (const kind of ['ffmpeg', 'ffprobe']) {
        const filename = fs.realpathSync(path.join(directory, kind + '.exe'));
        if (path.dirname(filename) !== fs.realpathSync(directory)) throw new Error('Managed media path escapes directory');
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
        const matches = approvals.filter(a => a.kind === kind && a.source === 'managed' && a.platform === platform && a.sha256 === sha256 && typeof a.pairId === 'string' && a.pairId.length);
        if (matches.length !== 1) throw new Error('Unapproved managed ' + kind);
        pair[kind] = { path: filename, source: 'managed', pairId: matches[0].pairId };
    }
    if (pair.ffmpeg.pairId !== pair.ffprobe.pairId) throw new Error('Managed media pair mismatch');
    return pair;
}

function configuredPair(options = {}) {
    const directory = options.managedDirectory ?? process.env.NODECAST_MANAGED_MEDIA_DIR;
    if (!directory) return null;
    const approvals = options.approvals ?? require('../../scripts/media-release-approvals.json').approvals;
    const pair = resolveManagedMediaPair(directory, approvals);
    if (!options.approvals) {
        const pin = require('../../scripts/media-distribution.json');
        if (pair.ffmpeg.pairId !== pin.pairId) throw new Error('Managed distribution does not match the pinned pair');
        // Enforce the same compliance evidence at runtime as at installation.
        const records = ['ffmpeg','ffprobe'].map(kind => approvals.find(a =>
            a.kind === kind && a.source === 'managed' && a.platform === process.platform + '-' + process.arch &&
            a.pairId === pin.pairId && a.sha256 === crypto.createHash('sha256').update(fs.readFileSync(pair[kind].path)).digest('hex')));
        require('../../scripts/media-release-gate').verify(records, approvals);
    }
    return pair;
}

function resolveFFmpegPath(options = {}) {
    const pair = configuredPair(options);
    if (pair) {
        const { path: filename, source } = pair.ffmpeg;
        return { path: filename, source };
    }
    const commandAvailable = options.commandAvailable || systemCommandAvailable;
    const loadBundled = options.loadBundled || (() => require('ffmpeg-static'));

    if (commandAvailable('ffmpeg')) {
        return { path: 'ffmpeg', source: 'system' };
    }

    try {
        const bundledPath = normalizeBundledPath(loadBundled());
        if (bundledPath) return { path: bundledPath, source: 'bundled' };
    } catch (error) {
        // ffmpeg-static is optional; installations with system FFmpeg remain supported.
    }

    return { path: null, source: 'unavailable' };
}

function resolveFFprobePath(options = {}) {
    const pair = configuredPair(options);
    if (pair) return { path: pair.ffprobe.path, source: pair.ffprobe.source };
    const commandAvailable = options.commandAvailable || systemCommandAvailable;
    const loadBundled = options.loadBundled || (() => require('@ffprobe-installer/ffprobe').path);
    if (commandAvailable('ffprobe')) return { path:'ffprobe', source:'system' };
    try {
        const bundledPath = normalizeBundledPath(loadBundled());
        if (bundledPath) return { path:bundledPath, source:'bundled' };
    } catch {}
    return { path:null, source:'unavailable' };
}

module.exports = {
    resolveFFprobePath,
    resolveManagedMediaPair,
    normalizeBundledPath,
    resolveFFmpegPath,
    systemCommandAvailable
};
