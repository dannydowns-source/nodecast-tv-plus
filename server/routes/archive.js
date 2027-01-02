'use strict';

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const router = express.Router();
const auth = require('../auth');
const { requestBasePath, withBasePath } = require('../config/basePath');
const { resolveXtreamArchive } = require('../services/xtreamCatchup');
const { resolveChannel } = require('../services/timeshiftService');
const { getLiveChannel } = require('../services/catalogueService');
const { archiveHls } = require('../services/archiveHls');

router.use(auth.requireAuth);
router.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    next();
});

function sendError(res, error) {
    if (res.headersSent) return res.destroy();
    const status = error.statusCode || 500;
    res.status(status).json({ error: status >= 500 ? 'Replay conversion unavailable' : 'Replay request rejected' });
}

const limitStarts = rateLimit({
    limit: 12, windowMs: 60 * 1000, keyGenerator: req => String(req.user.id),
    standardHeaders: 'draft-7', legacyHeaders: false
});

router.post('/sources/:sourceId/start', limitStarts, async (req, res) => {
    try {
        const { itemId, startAt, endAt, offsetMinutes = 0, days, manualDays } = req.body || {};
        const resolved = await resolveChannel(req.params.sourceId, itemId);
        if (!getLiveChannel(resolved.sourceId, itemId)) return res.status(404).json({ error: 'Channel unavailable' });
        let url;
        try {
            url = await resolveXtreamArchive(resolved, { startAt, endAt, offsetMinutes, days, manualDays, format: 'ts' });
        } catch { return res.status(400).json({ error: 'Programme archive is unavailable or expired' }); }
        let onObservation=null;
        // Use existing authenticated catalogue/connection revision, never a
        // provider URL or measurement supplied by the browser.
        try{
            const database=require('../db');
            const {createBurstSyncApplicationBindings}=require('../services/burstSyncApplicationBindings');
            const bindings=createBurstSyncApplicationBindings({database,getContentDb:require('../db/sqlite').getDb,
                secret:require('../config/security').jwtSecret});
            onObservation=await bindings.archiveObservation({owner:req.user.id,sessionId:req.authSession?.sid,
                authEpoch:req.authSession?.authEpoch,sourceId:resolved.sourceId,itemId,
                expectedRevision:database.sourceConnectionRevision(resolved.source)});
        }catch{/* Discovery is optional and must not interrupt ordinary archive playback. */}
        if (res.destroyed) return;
        const session = archiveHls.start({
            owner: req.user.id, url, durationSeconds: (endAt - startAt) / 1000,
            skipSeconds: resolved.source.type === 'm3u' ? 0 : (startAt % 60000) / 1000, onObservation
        });
        const base = withBasePath('/api/archive/' + session.id, requestBasePath(req));
        res.status(201).json({ ...session, playlistUrl: base + '/index.m3u8', statusUrl: base + '/status', stopUrl: base + '/stop' });
    } catch (error) { sendError(res, error); }
});

router.get('/:id/status', (req, res) => {
    try { res.json(archiveHls.status(req.params.id, req.user.id)); }
    catch (error) { sendError(res, error); }
});

router.get('/:id/index.m3u8', (req, res) => {
    try {
        const playlist = archiveHls.playlist(req.params.id, req.user.id);
        if (!playlist) return res.set('Retry-After', '2').status(503).end();
        // Relative segment URLs retain the session path and reverse-proxy prefix.
        res.type('application/vnd.apple.mpegurl').send(playlist);
    } catch (error) { sendError(res, error); }
});

router.get('/:id/:segment', (req, res) => {
    try {
        const file = archiveHls.segment(req.params.id, req.user.id, req.params.segment);
        res.type('video/mp2t').sendFile(file, { cacheControl: false }, error => {
            if (error) sendError(res, error);
        });
    } catch (error) { sendError(res, error); }
});

router.post('/:id/stop', async (req, res) => {
    try {
        await archiveHls.stop(req.params.id, req.user.id);
        res.status(204).end();
    } catch (error) { sendError(res, error); }
});

module.exports = router;

