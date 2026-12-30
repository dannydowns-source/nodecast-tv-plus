'use strict';
const express = require('express');
const path = require('node:path');
const { dataDir } = require('../db');
const auth = require('../auth');
const { PermanentRecorder } = require('../services/permanentRecorder');
const { resolveChannel } = require('../services/timeshiftService');
const { readRecordingStorage } = require('../services/recordingStoragePolicy');
const fs = require('node:fs/promises');
const router = express.Router();
const { RecordingScheduler } = require('../services/recordingScheduler');
let scheduler;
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
router.get('/storage', handle(async (req,res) => {
    const s = service();
    await fs.mkdir(s.catalogue.directory, { recursive:true });
    const recordings = (await s.catalogue.read()).map(row => ({...row, inUse:s.catalogue.playback.has(row.id)}));
    const disk = await readRecordingStorage(s.catalogue.directory, {...s.storage, recordings});
    res.json({availablePercent:disk.availablePercent,totalBytes:disk.totalBytes,
        availableBytes:disk.availableBytes, reserveBytes:disk.reserveBytes});
}));
function schedules() {
    if (!scheduler) scheduler = new RecordingScheduler(service().catalogue, async (row,durationSeconds)=>{
        const resolved=await resolveChannel(row.sourceId,row.itemId);
        return service().start({title:row.title,ownerId:row.ownerId,mediaUrl:resolved.mediaUrl,durationSeconds});
    });
    return scheduler;
}
router.post('/schedule',handle(async(req,res)=>{
    await resolveChannel(req.body?.sourceId,req.body?.itemId);
    res.status(201).json(await schedules().schedule(req.user.id,req.body));
}));
router.delete('/schedule/:id',handle(async(req,res)=>{
    res.json(await schedules().cancel(req.user.id,req.params.id));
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
router.startScheduler = () => schedules().start();
router.shutdown = () => { scheduler?.stop(); recorder?.shutdown(); };
module.exports = router;
