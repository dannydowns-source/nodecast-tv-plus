'use strict';
const express = require('express');
const path = require('node:path');
const { dataDir } = require('../db');
const auth = require('../auth');
const { PermanentRecorder } = require('../services/permanentRecorder');
const { resolveChannel } = require('../services/timeshiftService');
const router = express.Router();
let recorder;
function service() {
    if (!recorder) recorder = new PermanentRecorder(path.join(dataDir, 'recordings'));
    return recorder;
}
router.use(auth.requireAuth);
router.use((req,res,next) => { res.set('Cache-Control','no-store'); next(); });
const actor = req => ({ id: req.user.id }); // Owner-only until admin role mapping is verified.
function handle(fn) {
    return async (req,res) => {
        try { await fn(req,res); }
        catch { if (!res.headersSent) res.status(400).json({error:'Recording request failed'}); }
    };
}
router.get('/', handle(async (req,res) => {
    res.json(await service().catalogue.listFor(actor(req)));
}));
router.post('/start', handle(async (req,res) => {
    const { sourceId, itemId, title, durationSeconds } = req.body || {};
    const resolved = await resolveChannel(sourceId, itemId);
    const result = await service().start({ title, ownerId:req.user.id,
        mediaUrl:resolved.mediaUrl, durationSeconds });
    res.status(201).json(result);
}));
router.post('/:id/stop', handle(async (req,res) => {
    const s = service();
    const row = (await s.catalogue.listFor(actor(req))).find(r => r.id === req.params.id);
    if (!row) return res.status(404).end();
    res.json({ stopped:s.stop(row.id) });
}));
router.patch('/:id/protection', handle(async (req,res) => {
    res.json(await service().catalogue.setProtected(req.params.id, req.body?.protected, actor(req)));
}));
router.get('/:id/media', handle(async (req,res) => {
    const lease = await service().catalogue.acquirePlayback(req.params.id, actor(req));
    res.once('close', lease.release);
    res.once('finish', lease.release);
    res.type('video/mp2t').sendFile(lease.filename, error => {
        lease.release();
        if (error && !res.headersSent) res.status(404).end();
        else if (error) res.destroy();
    });
}));
router.shutdown = () => recorder?.shutdown();
module.exports = router;
