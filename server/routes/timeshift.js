'use strict';

const express = require('express');
const router = express.Router();
const auth = require('../auth');
const timeshift = require('../services/timeshiftService');
const {rewriteNativePlaylist} = require('../services/timeshiftNative');
const { requestBasePath, withBasePath } = require('../config/basePath');

router.use(auth.requireAuth);

function sendError(res, error) {
    const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    res.set('Cache-Control', 'no-store').status(status).json({
        error: status >= 500 ? 'Timeshift request failed' : error.message,
        ...(error?.dvrCaptureNotStarted === true ? { dvrCaptureNotStarted: true } : {})
    });
}

router.post('/sources/:sourceId/attach', async (req, res) => {
    try {
        const status = await timeshift.attachChannel({
            sourceId: req.params.sourceId,
            itemId: req.body?.itemId,
            profile: req.body?.profile,
            viewerId: req.user.id,
            sessionId:req.authSession?.sid,authEpoch:req.authSession?.authEpoch
        });
        const base = '/api/timeshift/' + encodeURIComponent(status.captureId);
        const leaseQuery = '?leaseId=' + encodeURIComponent(status.viewerLeaseId);
        res.set('Cache-Control', 'no-store').json({
            ...status,
            playlistUrl: withBasePath(base + '/playlist' + leaseQuery, requestBasePath(req)),
            statusUrl: withBasePath(base + '/status' + leaseQuery, requestBasePath(req)),
            detachUrl: withBasePath(base + '/detach', requestBasePath(req))
        });
    } catch (error) {
        sendError(res, error);
    }
});

router.post('/:captureId/detach', async (req, res) => {
    try {
        const status = await timeshift.detachViewer({
            captureId: req.params.captureId,
            viewerId: req.user.id,
            viewerLeaseId: req.body?.viewerLeaseId,
            releaseImmediately: req.body?.releaseImmediately === true
        });
        res.set('Cache-Control', 'no-store').json(status);
    } catch (error) {
        sendError(res, error);
    }
});

router.get('/storage', async (req, res) => {
    try {
        const disk = await timeshift.getStorageStatus();
        if (!disk) return res.set('Cache-Control', 'no-store').status(503).json({ error: 'Disk statistics unavailable' });
        // Filesystem capacity only; never expose its absolute path.
        res.set('Cache-Control', 'no-store').json(disk);
    } catch (error) {
        sendError(res, error);
    }
});

router.get('/:captureId/status', async (req, res) => {
    try {
        const status = await timeshift.getStatus({
            captureId: req.params.captureId,
            viewerId: req.user.id,
            viewerLeaseId: req.query.leaseId
        });
        res.set('Cache-Control', 'no-store').json(status);
    } catch (error) {
        sendError(res, error);
    }
});

router.get('/:captureId/playlist', async (req, res) => {
    try {
        const playlist = await timeshift.getPlaylist({
            captureId: req.params.captureId,
            viewerId: req.user.id,
            viewerLeaseId: req.query.leaseId
        });
        if (!playlist) {
            return res.set('Retry-After', '2').set('Cache-Control', 'no-store')
                .status(503).json({ error: 'Timeshift buffer is warming up' });
        }

        const base = '/api/timeshift/' + encodeURIComponent(req.params.captureId) + '/segments/';
        const leaseQuery = '?leaseId=' + encodeURIComponent(String(req.query.leaseId || ''));
        const mediaUrl = name => withBasePath(base + encodeURIComponent(name) + leaseQuery, requestBasePath(req));
        const rewritten = playlist.includes('#EXT-X-MAP:')
            ? rewriteNativePlaylist(playlist, mediaUrl)
            : playlist.split(/\r?\n/).map(line => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) return line;
            const segmentName = trimmed.split(/[\\/]/).pop();
            if (!/^seg\d{6,12}\.ts$/.test(segmentName)) return '';
            return mediaUrl(segmentName);
        }).join('\n');

        if (!rewritten) return res.status(503).set('Cache-Control', 'no-store').end();
        res.set('Cache-Control', 'no-store')
            .type('application/vnd.apple.mpegurl')
            .send(rewritten);
    } catch (error) {
        sendError(res, error);
    }
});

router.get('/:captureId/segments/:segmentName', async (req, res) => {
    try {
        const file = await timeshift.getSegmentPath({
            captureId: req.params.captureId,
            viewerId: req.user.id,
            viewerLeaseId: req.query.leaseId,
            segmentName: req.params.segmentName
        });
        if (!file) return res.status(404).end();
        res.set('Cache-Control', 'no-store')
            .type(req.params.segmentName === 'init.mp4' || req.params.segmentName.endsWith('.m4s') ? 'video/mp4' : 'video/mp2t')
            .sendFile(file);
    } catch (error) {
        sendError(res, error);
    }
});

module.exports = router;

