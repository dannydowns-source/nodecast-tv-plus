'use strict';
const express = require('express');
const path = require('node:path');
const { dataDir } = require('../db');
const auth = require('../auth');
const { PermanentRecorder } = require('../services/permanentRecorder');
const timeshift = require('../services/timeshiftService');
const { resolveChannel } = timeshift;
const { saveRecentDvr } = require('../services/smartRecordBuffer');
const { SharedDvrRecorder } = require('../services/sharedDvrRecorder');
const { RecordingPlayback } = require('../services/recordingPlayback');
const { readRecordingStorage } = require('../services/recordingStoragePolicy');
const { resolveFFmpegPath, resolveFFprobePath } = require('../services/ffmpegBinary');
const fs = require('node:fs/promises');
const router = express.Router();
const { RecordingScheduler } = require('../services/recordingScheduler');
let scheduler;
let recorder;
let sharedRecorder;
let playback;
let closing=false;
function service() {
    if (!recorder) recorder = new PermanentRecorder(path.join(dataDir, 'recordings'));
    return recorder;
}
function player(){if(!playback)playback=new RecordingPlayback({catalogue:service().catalogue});return playback;}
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
async function startShared({lease,title,ownerId,durationSeconds,deadlineAt=null}){
    const s=service();
    if(closing||s.starting||s.active.size)throw new Error('Recorder busy');
    const release=s.acquireWriterReservation();
    try{
        if(!sharedRecorder)sharedRecorder=new SharedDvrRecorder({catalogue:s.catalogue,timeshift,storage:s.storage});
        return await sharedRecorder.start({lease,title,ownerId,durationSeconds,deadlineAt,onFinish:release});
    }catch(error){release();throw error;}
}
async function launchScheduled(row,durationSeconds){
    const s=service();
    if(closing)throw new Error('Server stopping');
    if(s.starting||s.active.size)return {retry:'recorder-busy'};
    const lease=await timeshift.getExistingRecordingLease({
        sourceId:row.sourceId,itemId:row.itemId,viewerId:row.ownerId});
    if(!lease)return {retry:'waiting-for-channel'};
    if(s.starting||s.active.size)return {retry:'recorder-busy'};
    if(row.endAt<=Date.now())return {retry:'window-ended'};
    try{
        return await startShared({lease,title:row.title,ownerId:row.ownerId,
            durationSeconds:Math.min(durationSeconds,Math.max(1,Math.floor((row.endAt-Date.now())/1000))),
            deadlineAt:row.endAt});
    }catch(error){
        // A failed initialization may have created a catalogue row. Do not
        // retry repeatedly or fall back to a new provider input.
        return null;
    }
}
function schedules() {
    if (!scheduler) scheduler = new RecordingScheduler(service().catalogue,launchScheduled);
    return scheduler;
}
router.post('/schedule',handle(async(req,res)=>{
    await resolveChannel(req.body?.sourceId,req.body?.itemId);
    res.status(201).json(await schedules().schedule(req.user.id,req.body));
}));
router.delete('/schedule/:id',handle(async(req,res)=>{
    res.json(await schedules().cancel(req.user.id,req.params.id));
}));
router.post('/start-shared', handle(async (req,res)=>{
    const {captureId,viewerLeaseId,title,durationSeconds}=req.body||{};
    if(typeof captureId!=='string'||typeof viewerLeaseId!=='string'||
        typeof title!=='string'||!title.trim()||title.length>512||
        !Number.isSafeInteger(durationSeconds)||durationSeconds<1||durationSeconds>14400)
        return res.status(400).json({error:'Invalid shared recording request'});
    const s=service();
    if(closing||s.starting||s.active.size)return res.status(409).json({error:'Recorder busy'});
    const result=await startShared({lease:{captureId,viewerLeaseId,viewerId:req.user.id},title,
        ownerId:req.user.id,durationSeconds});
    res.status(201).json(result);
}));
router.post('/save-buffer', handle(async (req,res) => {
    const {captureId, viewerLeaseId, seconds, title} = req.body || {};
    if (typeof captureId !== 'string' || typeof viewerLeaseId !== 'string' ||
        typeof title !== 'string' || !title.trim() || title.length > 512)
        return res.status(400).json({error:'Invalid DVR clip request'});
    const s = service();
    if (closing || s.starting || s.active.size) return res.status(409).json({error:'Recorder busy'});
    const result = await s.withWriterReservation(()=>saveRecentDvr({catalogue:s.catalogue, timeshift,
        lease:{captureId, viewerLeaseId, viewerId:req.user.id}, seconds,
        title, ownerId:req.user.id, storage:s.storage}));
    res.status(201).json(result);
}));
router.delete('/:id', handle(async(req,res) => {
    // Schedule cancellation has a separate route and remains unchanged.
    res.json(await service().catalogue.deleteCompleted(req.params.id, actor(req)));
}));
router.post('/start', handle(async (req,res) => {
    const { sourceId, itemId, title, durationSeconds, allowSeparateConnection } = req.body || {};
    if(closing||allowSeparateConnection!==true)return res.status(409).json({error:'Separate recording requires explicit additional provider capacity'});
    const resolved = await resolveChannel(sourceId, itemId);
    if(closing)return res.status(503).json({error:'Server stopping'});
    const result = await service().start({ title, ownerId:req.user.id,
        mediaUrl:resolved.mediaUrl, durationSeconds });
    res.status(201).json(result);
}));
router.post('/:id/stop', handle(async (req,res) => {
    const s = service();
    const row = (await s.catalogue.listFor(actor(req))).find(r => r.id === req.params.id);
    if (!row) return res.status(404).end();
    res.json({ stopped:sharedRecorder?.active?.row.id===row.id ? await sharedRecorder.stop(row.id) : s.stop(row.id) });
}));
router.patch('/:id/protection', handle(async (req,res) => {
    res.json(await service().catalogue.setProtected(req.params.id, req.body?.protected, actor(req)));
}));
router.post('/:id/playback',handle(async(req,res)=>{
    if(closing)return res.status(503).json({error:'Server stopping'});
    res.status(202).json(await player().start(req.params.id,actor(req)));
}));
router.get('/playback/:sessionId/status',handle(async(req,res)=>{
    res.json(player().status(req.params.sessionId,actor(req)));
}));
router.delete('/playback/:sessionId',handle(async(req,res)=>{
    res.json(await player().close(req.params.sessionId,actor(req)));
}));
router.get('/playback/:sessionId/media',handle(async(req,res)=>{
    const media=player().acquireMedia(req.params.sessionId,actor(req));
    res.once('close',media.release);res.once('finish',media.release);
    res.type('video/mp4').sendFile(media.filename,error=>{
        media.release();
        if(error&&!res.headersSent)res.status(error.statusCode===416?416:404).end();
        else if(error)res.destroy();
    });
}));
router.get('/:id/media', handle(async (req,res) => {
    const lease = await service().catalogue.acquirePlayback(req.params.id, actor(req));
    res.once('close', lease.release);
    res.once('finish', lease.release);
    res.type(lease.mediaFormat==='fmp4'?'video/mp4':'video/mp2t').sendFile(lease.filename, error => {
        lease.release();
        if (error && !res.headersSent) res.status(404).end();
        else if (error) res.destroy();
    });
}));
router.startScheduler = () => { void player().initialize().catch(()=>{}); schedules().start(); };
// Internal composition seam only. Production BurstSync admission remains
// fail-closed until trusted provider ownership and replay are established.
// No HTTP endpoint exposes this service or binary configuration.
// Trusted admission composition: reserve the same writer gate used by all
// permanent/shared recorders before allowing the DVR handoff barrier.
router.prepareBurstSyncHandoff = request => {
    if(closing)return null;
    return timeshift.prepareBurstSyncHandoff({...request,acquireWriter:()=>{
        if(closing)throw new Error('Server stopping');
        return service().acquireWriterReservation();
    }});
};
router.burstSyncRecordingDependencies = () => {
    if(closing)return null;
    const ffmpeg=resolveFFmpegPath(),ffprobe=resolveFFprobePath();
    if(ffmpeg.source!=='managed'||ffprobe.source!=='managed'||
        !path.isAbsolute(ffmpeg.path||'')||!path.isAbsolute(ffprobe.path||''))return null;
    const s=service();
    return {catalogue:s.catalogue,storage:s.storage,ffmpeg:ffmpeg.path,ffprobe:ffprobe.path,
        withReservation:work=>{
            if(closing)throw new Error('Server stopping');
            return s.withWriterReservation(work);
        }};
};
router.shutdown = async () => {
    closing=true; scheduler?.stop();
    const drained=recorder?.shutdown();
    await playback?.shutdown().catch(()=>{});
    await sharedRecorder?.shutdown();
    await drained;
};
module.exports = router;





