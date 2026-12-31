const express = require('express');
const { rateLimit } = require('express-rate-limit');
const router = express.Router();
const { getDb } = require('../db/sqlite');
const { requireAuth } = require('../auth');
const { parseBoundedInteger } = require('../services/requestControls');
const {
    buildHistoryRecordId,
    normalizeHistoryIdentity,
    normalizeHistoryPayload,
    pruneHistory
} = require('../services/historyPolicy');

// Middleware to ensure authentication
router.use(requireAuth);

const limitHistoryWrites = rateLimit({
    limit: 120,
    windowMs: 60 * 1000,
    keyGenerator: req => String(req.user.id),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many watch-history updates. Try again shortly.' }
});
const limitHistoryReads = rateLimit({
    limit: 120,
    windowMs: 60 * 1000,
    keyGenerator: req => String(req.user.id),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many watch-history requests. Try again shortly.' }
});

/**
 * GET /api/history
 * Returns the watch history for the authenticated user
 */
router.get('/', limitHistoryReads, (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const limit = parseBoundedInteger(req.query.limit, {
            name: 'limit',
            defaultValue: 20,
            min: 1,
            max: 100
        });

        const offset = parseBoundedInteger(req.query.offset, {name:'offset',defaultValue:0,min:0,max:400});
        const rows = db.prepare(`
            SELECT * FROM watch_history 
            WHERE user_id = ? 
            ORDER BY updated_at DESC, id DESC
            LIMIT ? OFFSET ?
        `).all(userId, limit, offset);

        const history = rows.map(row => ({
            ...row,
            data: JSON.parse(row.data || '{}')
        }));

        res.json(history);
    } catch (err) {
        if (err.statusCode === 400) {
            return res.status(400).json({ error: err.message });
        }
        console.error('[History] Error fetching history:', err);
        res.status(500).json({ error: 'Failed to fetch history' });
    }
});

/**
 * POST /api/history
 * Saves/updates watch progress for an item
 */
router.post('/', limitHistoryWrites, (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const {
            itemId,
            itemType,
            parentId,
            progress,
            duration,
            serializedData,
            sourceId
        } = normalizeHistoryPayload(req.body);

        const compositeId = buildHistoryRecordId(userId, { sourceId, itemType, itemId });
        const timestamp = Date.now();

        const saveHistory = db.transaction(() => {
            db.prepare(`
                INSERT INTO watch_history (id, user_id, source_id, item_type, item_id, parent_id, progress, duration, updated_at, data)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    source_id = excluded.source_id,
                    progress = excluded.progress,
                    duration = excluded.duration,
                    updated_at = excluded.updated_at,
                    data = excluded.data
            `).run(
                compositeId,
                userId,
                sourceId,
                itemType,
                itemId,
                parentId,
                progress,
                duration,
                timestamp,
                serializedData
            );

            pruneHistory(db, userId);
        });
        saveHistory();

        res.json({ success: true, timestamp });
    } catch (err) {
        if (err.statusCode === 400) {
            return res.status(400).json({ error: err.message });
        }
        console.error('[History] Error saving progress:', err);
        res.status(500).json({ error: 'Failed to save progress' });
    }
});

/**
 * DELETE /api/history/:itemId?type=movie|episode&sourceId=<id>
 * Removes an item from the user's watch history. Omitting sourceId removes
 * the record saved without a source.
 */
router.delete('/:itemId', limitHistoryWrites, (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const identity = normalizeHistoryIdentity({
            id: req.params.itemId,
            type: req.query.type,
            sourceId: req.query.sourceId
        });

        const compositeId = buildHistoryRecordId(userId, identity);

        const stmt = db.prepare('DELETE FROM watch_history WHERE id = ? AND user_id = ?');
        const result = stmt.run(compositeId, userId);

        if (result.changes === 0) {
            return res.status(404).json({ error: 'Item not found in history' });
        }

        res.json({ success: true });
    } catch (err) {
        if (err.statusCode === 400) {
            return res.status(400).json({ error: err.message });
        }
        console.error('[History] Error deleting history item:', err);
        res.status(500).json({ error: 'Failed to delete history item' });
    }
});

const recommend=require('../services/homeRecommendations').recommend;
const recommendationBusy=new Set();
router.post('/recommendations',rateLimit({limit:4,windowMs:60000,keyGenerator:req=>String(req.user.id)}),async(req,res)=>{
 const user=req.user.id,type=req.body?.type;if(!['movie','series'].includes(type))return res.status(400).json({error:'Invalid type'});
 const key=JSON.stringify([user,type]);if(recommendationBusy.has(key)||recommendationBusy.size>=4)return res.status(429).json({error:'Recommendations busy'});
 recommendationBusy.add(key);
 try{
 const db=getDb();
 const history=db.prepare('SELECT * FROM watch_history WHERE user_id=? ORDER BY updated_at DESC LIMIT 500').all(user).map(r=>{const d=JSON.parse(r.data||'{}');return {type:r.item_type==='movie'?'movie':'series',title:d.title,year:d.year,completed:d.manualWatched||r.duration>0&&r.progress/r.duration>=0.9};});
 const rows=db.prepare(`SELECT * FROM playlist_items p WHERE p.type=? AND p.is_hidden=0 AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.source_id=p.source_id AND c.category_id=p.category_id AND c.type=p.type AND c.is_hidden=1) ORDER BY p.added_at DESC LIMIT 60`).all(type).map(r=>({...r,data:JSON.parse(r.data||'{}')}));
 const ranked=await recommend(history,rows.map(r=>({type,title:r.name||r.data.name||r.data.title,year:r.data.year})));
 res.json(ranked.map(r=>({...rows[r.index],recommendationReason:r.reason})));
 }catch{res.status(502).json({error:'Recommendations unavailable'});}finally{recommendationBusy.delete(key);}
});
module.exports = router;
