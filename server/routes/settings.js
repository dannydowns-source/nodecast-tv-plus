const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { settings, getDefaultSettings } = require('../db');
const syncService = require('../services/syncService');
const releaseUpdates = require('../services/releaseUpdates');
const auth = require('../auth');

function createRouter({ authService = auth, releaseUpdateService = releaseUpdates } = {}) {
    const router = express.Router();
    router.use(authService.requireAuth);

    const limitManualUpdateChecks = rateLimit({
        limit: 6,
        windowMs: 10 * 60 * 1000,
        keyGenerator: req => String(req.user.id),
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: { error: 'Too many update checks. Try again shortly.' }
    });

/**
 * Get all settings
 * GET /api/settings
 */
router.get('/', async (req, res) => {
    try {
        const currentSettings = await settings.get();
        res.json(currentSettings);
    } catch (err) {
        console.error('Error getting settings:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Update settings (partial update)
 * PUT /api/settings
 */
router.put('/', authService.requireAdmin, async (req, res) => {
    try {
        const updates = req.body;
        if (
            Object.prototype.hasOwnProperty.call(updates, 'automaticUpdateChecks')
            && typeof updates.automaticUpdateChecks !== 'boolean'
        ) {
            return res.status(400).json({ error: 'automaticUpdateChecks must be true or false' });
        }
        if (
            Object.prototype.hasOwnProperty.call(updates, 'liveBufferSeconds')
            && ![10, 15, 20, 30].includes(updates.liveBufferSeconds)
        ) {
            return res.status(400).json({ error: 'liveBufferSeconds must be 10, 15, 20 or 30' });
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'instantDvrStartupSeconds') &&
            (!Number.isInteger(updates.instantDvrStartupSeconds) || updates.instantDvrStartupSeconds < 0 || updates.instantDvrStartupSeconds > 30)) {
            return res.status(400).json({ error: 'instantDvrStartupSeconds must be an integer from 0 to 30' });
        }
        const updatedSettings = await settings.update(updates);

        // If sync interval changed, restart the server-side sync timer
        if (updates.epgRefreshInterval !== undefined) {
            syncService.restartSyncTimer().catch(console.error);
        }

        // Apply a shorter sign-in log retention immediately.
        if (updates.authLogRetentionDays !== undefined || updates.authLogMaxEntries !== undefined) {
            require('../services/authAudit').prune();
        }

        res.json(updatedSettings);
    } catch (err) {
        console.error('Error updating settings:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Reset settings to defaults
 * DELETE /api/settings
 */
router.delete('/', authService.requireAdmin, async (req, res) => {
    try {
        const defaultSettings = await settings.reset();
        res.json(defaultSettings);
    } catch (err) {
        console.error('Error resetting settings:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Get default settings (for reference)
 * GET /api/settings/defaults
 */
router.get('/defaults', (req, res) => {
    res.json(getDefaultSettings());
});

/**
 * Get sync status (last sync time)
 * GET /api/settings/sync-status
 */
router.get('/sync-status', (req, res) => {
    const lastSyncTime = syncService.getLastSyncTime();
    res.json({
        lastSyncTime: lastSyncTime ? lastSyncTime.toISOString() : null
    });
});

/**
 * Get the current version and cached stable-release status.
 * GET /api/settings/about
 */
router.get('/about', authService.requireAdmin, async (req, res) => {
    try {
        res.json(await releaseUpdateService.getStatus({ refreshIfDue: true }));
    } catch {
        res.status(503).json({ error: 'Release information is temporarily unavailable.' });
    }
});

/**
 * Check the fixed official GitHub Releases endpoint immediately.
 * POST /api/settings/about/check
 */
router.post('/about/check', authService.requireAdmin, limitManualUpdateChecks, async (req, res) => {
    try {
        res.json(await releaseUpdateService.checkNow({ force: true }));
    } catch {
        res.status(503).json({ error: 'Release information is temporarily unavailable.' });
    }
});

/**
 * Get hardware capabilities (GPU acceleration support)
 * GET /api/settings/hw-info
 */
router.get('/hw-info', authService.requireAdmin, async (req, res) => {
    try {
        const hwDetect = require('../services/hwDetect');
        let capabilities = hwDetect.getCapabilities();

        // If not yet detected, run detection now
        if (!capabilities) {
            capabilities = await hwDetect.detect();
        }

        res.json(capabilities);
    } catch (err) {
        console.error('Error getting hardware info:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Refresh hardware detection (re-probe GPUs)
 * POST /api/settings/hw-info/refresh
 */
router.post('/hw-info/refresh', authService.requireAdmin, async (req, res) => {
    try {
        const hwDetect = require('../services/hwDetect');
        const capabilities = await hwDetect.refresh();
        res.json(capabilities);
    } catch (err) {
        console.error('Error refreshing hardware info:', err);
        res.status(500).json({ error: err.message });
    }
});

    const tmdb=require('../services/tmdbSettings');
    router.get('/tmdb',authService.requireAdmin,(req,res)=>{try{res.json(tmdb.status());}catch{res.status(500).json({error:'Metadata settings unavailable'});}});
    router.put('/tmdb',authService.requireAdmin,(req,res)=>{try{res.json(tmdb.save(req.body||{}));}catch{res.status(400).json({error:'Unable to save metadata settings'});}});
    router.post('/tmdb/test',authService.requireAdmin,limitManualUpdateChecks,async(req,res)=>{try{res.json({connected:await tmdb.test(req.body?.token)});}catch{res.json({connected:false});}});
    const staging=require('../services/enhancedUpdateStaging').createStaging({
        discover:async()=> (await releaseUpdateService.checkNow({force:true})).enhanced,
        directory:require('node:path').join(process.env.NODECAST_DATA_DIR||require('node:path').join(__dirname,'../../data'),'update-staging')
    });
    const stageHandler=fn=>async(req,res)=>{try{res.json(await fn(req.body||{}));}catch(e){res.status([400,409].includes(e.status)?e.status:503).json({error:[400,409].includes(e.status)?e.message:'Update staging unavailable'});}};
    router.get('/about/staging',authService.requireAdmin,(req,res)=>res.json(staging.status()));
    router.post('/about/staging',authService.requireAdmin,limitManualUpdateChecks,stageHandler(staging.start));
    router.post('/about/staging/cancel',authService.requireAdmin,limitManualUpdateChecks,stageHandler(staging.cancel));
    router.post('/about/staging/confirm',authService.requireAdmin,limitManualUpdateChecks,stageHandler(staging.confirmUpgrade));
    return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;

