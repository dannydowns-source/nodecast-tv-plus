const express = require('express');
const compression = require('compression');
require('dotenv').config({ quiet: true });
require('./config/windowsSecrets').provisionWindowsSecrets();
const path = require('path');
const passport = require('passport');
const syncService = require('./services/syncService');
const startupReadiness = require('./services/startupReadiness');
const { rateLimit } = require('express-rate-limit');
const releaseUpdateService = require('./services/releaseUpdates');
const securityConfig = require('./config/security');
const basePathConfig = require('./config/basePath');
const { configuredProxyTrust } = require('./config/proxyTrust');
const auth = require('./auth');

// Initialize database
const database = require('./db');
const { getDb: getContentDb } = require('./db/sqlite');

const app = express();
const PORT = process.env.PORT || 3000;
const packageVersion = require('../package.json').version;
let applicationReady = false;
let shuttingDown = false;
let server;
let burstSyncRuntime;

// Trust proxy headers (X-Forwarded-Proto, X-Forwarded-For, etc.)
// Required for correct protocol detection behind reverse proxies (nginx, Caddy, etc.)
app.set('trust proxy', configuredProxyTrust());

// Allow either the app or a path-stripping reverse proxy to handle the
// configured public prefix. Routes below continue to operate at / internally.
basePathConfig.installBasePathMiddleware(app);

// Middleware
const uncompressedMediaPaths = [
    '/api/proxy/stream',
    '/api/remux',
    '/api/subtitle',
    '/api/transcode',
    '/api/recordings',
    '/api/timeshift',
    '/api/archive',
    '/api/burstsync/local'
];
app.use(compression({
    threshold: 1024,
    filter: (req, res) => {
        if (uncompressedMediaPaths.some(prefix => (
            req.path === prefix || req.path.startsWith(`${prefix}/`)
        ))) {
            return false;
        }
        return compression.filter(req, res);
    }
}));
app.use(express.json({ limit: '50mb' }));

// Initialize Passport
const session = require('express-session');
app.use((req, _res, next) => {
    const cookieHeader = req.headers.cookie;
    if (
        cookieHeader
        && !cookieHeader.split(';').some(cookie => cookie.trim().startsWith(`${securityConfig.sessionCookieName}=`))
    ) {
        const legacyCookie = cookieHeader
            .split(';')
            .map(cookie => cookie.trim())
            .find(cookie => cookie.startsWith(`${securityConfig.legacySessionCookieName}=`));
        if (legacyCookie) {
            req.headers.cookie = `${securityConfig.sessionCookieName}=${legacyCookie.slice(legacyCookie.indexOf('=') + 1)}; ${cookieHeader}`;
        }
    }
    next();
});
app.use(session({
    name: securityConfig.sessionCookieName,
    secret: securityConfig.sessionSecret,
    proxy: true,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: 'auto',
        maxAge: 10 * 60 * 1000
    }
}));
app.use(auth.migrateLegacyAuthCookie);
app.use(passport.initialize());
app.use(passport.session());

app.use(express.static(path.join(__dirname, '..', 'public')));

// Managed Windows installs resolve the exact approved pair; development and
// non-Windows deployments retain the existing system/npm compatibility paths.
const { resolveFFmpegPath, resolveFFprobePath } = require('./services/ffmpegBinary');
for (const [kind, resolved] of [['ffmpeg', resolveFFmpegPath()], ['ffprobe', resolveFFprobePath()]]) {
    app.locals[kind + 'Path'] = resolved.path;
    if (resolved.path) console.log(kind + ' binary configured (' + resolved.source + ')');
    else console.warn(kind + ' unavailable; media functions may be limited');
}

// Dynamic services loader - collects exports from files in ./services
const fs = require('fs');
const services = {};
try {
    const servicesDir = path.join(__dirname, 'services');
    const serviceFiles = fs.readdirSync(servicesDir).filter(f => f.endsWith('.js'));
    for (const file of serviceFiles) {
        const name = file.replace(/\.js$/, '');
        try {
            services[name] = require(path.join(servicesDir, file));
        } catch (e) {
            console.warn(`Failed to load service ${file}:`, e.message);
        }
    }
} catch (e) {
    console.warn('No services directory found or failed to read services:', e.message);
}

// Freeze services object to prevent plugins from mutating shared state
Object.freeze(services);

// Plugin loader: loads any .js file inside server/plugins and calls the
// exported function with (app, services).
// Supports both function exports and object exports with lifecycle hooks.
const loadedPlugins = [];

async function loadPlugins() {
    try {
        const pluginsDir = path.join(__dirname, 'plugins');
        if (fs.existsSync(pluginsDir)) {
            // Sort plugin files alphabetically for deterministic load order
            const pluginFiles = fs.readdirSync(pluginsDir)
                .filter(f => f.endsWith('.js'))
                .sort();

            for (const file of pluginFiles) {
                const pluginPath = path.join(pluginsDir, file);
                try {
                    const plugin = require(pluginPath);

                    // Support both function exports and object exports with lifecycle hooks
                    if (typeof plugin === 'function') {
                        // Direct function export (sync or async)
                        await plugin(app, services);
                        loadedPlugins.push({ name: file, plugin: null });
                        console.log(`✓ Loaded plugin: ${file}`);
                    } else if (plugin && typeof plugin.init === 'function') {
                        // Object export with init/shutdown lifecycle
                        await plugin.init(app, services);
                        loadedPlugins.push({ name: file, plugin });
                        console.log(`✓ Loaded plugin: ${file} (with lifecycle hooks)`);
                    } else {
                        console.warn(`⚠ Plugin ${file} does not export a function or object with init(), skipping.`);
                    }
                } catch (err) {
                    console.error(`✗ Failed to load plugin ${file}:`, err);
                }
            }
        }
    } catch (err) {
        console.warn('Plugin loader failed:', err.message);
    }
}

async function shutdown(signal) {
    if (shuttingDown) return;
    const shutdownStartedAt = Date.now();
    shuttingDown = true;
    applicationReady = false;
    const authAudit = require('./services/authAudit');
    const forceExitTimer = setTimeout(() => {
        console.error('Graceful shutdown timed out.');
        authAudit.shutdown();
        process.exit(1);
    }, Math.max(0, 8000 - (Date.now() - shutdownStartedAt)));
    forceExitTimer.unref();
    startupReadiness.stop();
    releaseUpdateService.stop();
    syncService.stopSyncTimer();
    // Stop exclusive playback before the shared recording and DVR services.
    if(burstSyncRuntime){
        const released=await burstSyncRuntime.shutdown().catch(()=>false);
        if(!released)console.error('[BurstSync] Shutdown did not confirm provider release.');
    }
    await require('./routes/recordings').shutdown().catch(error => {
        console.error('[Recordings] Shutdown failed:', error.message);
    });
    await require('./services/timeshiftService').shutdown().catch(error => {
        console.error('[Timeshift] Shutdown failed:', error.message);
    });
    await require('./services/archiveHls').archiveHls.shutdown().catch(() => {});
    require('./services/mediaToolNetwork').stop().catch(() => {});
    authAudit.stopMaintenance();
    authAudit.flushPending();
    console.log(`${signal} received, shutting down...`);

    for (const { name, plugin } of loadedPlugins) {
        if (plugin && typeof plugin.shutdown === 'function') {
            try {
                await plugin.shutdown();
                console.log(`✓ Shutdown plugin: ${name}`);
            } catch (err) {
                console.error(`✗ Error shutting down plugin ${name}:`, err);
            }
        }
    }

    if (!server) return process.exit(0);

    server.close(error => {
        const flushed = authAudit.shutdown();
        clearTimeout(forceExitTimer);
        process.exit(error || !flushed ? 1 : 0);
    });
}

process.on('SIGTERM', () => shutdown('SIGTERM').catch(error => {
    console.error('Shutdown failed:', error);
    process.exit(1);
}));
process.on('SIGINT', () => shutdown('SIGINT').catch(error => {
    console.error('Shutdown failed:', error);
    process.exit(1);
}));

// A minimal unauthenticated endpoint for container and reverse-proxy readiness checks.
app.get('/api/health', async (req, res) => {
    const unavailable = () => res.status(503).json({ status: 'unavailable', version: packageVersion });
    if (!applicationReady || shuttingDown || startupReadiness.snapshot().state === 'failed') return unavailable();

    try {
        await database.checkHealth();
        getContentDb().prepare('SELECT 1').get();
        return res.json({ status: 'ok', version: packageVersion });
    } catch {
        return unavailable();
    }
});

// API Routes
const limitStartupChecks = rateLimit({
    windowMs: 60000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (_req, res) => res.set('Cache-Control', 'no-store').status(429).json({ error: 'Too many startup checks. Try again shortly.' })
});
app.get('/api/startup', limitStartupChecks, (_req, res) => {
    res.set('Cache-Control', 'no-store').json(startupReadiness.snapshot());
});
app.use('/api', (req, res, next) => {
    if (['/health', '/version', '/auth/logout'].includes(req.path) || startupReadiness.canUseApplication()) return next();
    res.set('Cache-Control', 'no-store').set('Retry-After', '2').set('Referrer-Policy', 'no-referrer');
    if (req.path === '/auth/oidc/callback') {
        // An authorization response is not replayed after the startup wait.
        const login = basePathConfig.withBasePath('/login.html', basePathConfig.requestBasePath(req));
        return res.status(503).type('html').send(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Server is starting</title><p>Server is starting. Please wait, then return to sign-in to start a new sign-in request.</p><a href="${login}">Return to sign-in</a></html>`);
    }
    res.status(503).json({ code: 'APPLICATION_STARTING', error: 'Server is starting. Please wait.' });
});
app.use('/api', auth.requireSameOrigin);
app.use('/api/auth', require('./routes/auth'));
app.use('/api/auth-log', require('./routes/authLog'));
app.use('/api/sources', require('./routes/sources'));
app.use('/api/proxy', require('./routes/proxy'));
app.use('/api/channels', require('./routes/channels'));
app.use('/api/favorites', require('./routes/favorites'));
app.use('/api/transcode', require('./routes/transcode'));
app.use('/api/timeshift', require('./routes/timeshift'));
app.use('/api/archive', require('./routes/archive'));
// Authenticated local admission uses the same production recording/DVR
// services, and is fail-closed with an empty trusted provider registry.
const recordingRoutes=require('./routes/recordings');
burstSyncRuntime=require('./services/burstSyncRuntime').createBurstSyncRuntime({
    database,getContentDb,secret:securityConfig.jwtSecret,recordings:recordingRoutes,requireAuth:auth.requireAuth
});
app.locals.burstSyncStatus=()=>burstSyncRuntime.status();
app.locals.burstSyncPreflight=request=>burstSyncRuntime.preflight(request);
app.use('/api/burstsync/local', burstSyncRuntime.router);
app.use('/api/burstsync', require('./routes/burstSyncStatus'));
app.use('/api/recordings', recordingRoutes);
app.use('/api/diagnostics', require('./routes/diagnostics'));
app.use('/api/remux', require('./routes/remux'));
app.use('/api/probe', require('./routes/probe'));
app.use('/api/subtitle', require('./routes/subtitle'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/history', require('./routes/history'));
app.use('/api/trakt', require('./routes/trakt'));
app.use('/api/opensubtitles', require('./routes/openSubtitles'));

// Version endpoint
app.get('/api/version', (req, res) => {
    let build;
    try { build = require('../public/enhanced-build.json').build; } catch { /* source build without a marker */ }
    res.set('Cache-Control', 'no-store').json(build ? { version: packageVersion, build } : { version: packageVersion });
});

// SPA fallback - serve index.html for all non-API routes
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Error handling
app.use((err, req, res, next) => {
    console.error('Server error:', err);
    res.status(500).json({ error: 'Internal server error' });
});

const tlsCert = process.env.NODECAST_TLS_CERT;
const tlsKey = process.env.NODECAST_TLS_KEY;
if (Boolean(tlsCert) !== Boolean(tlsKey)) throw new Error('Both NODECAST_TLS_CERT and NODECAST_TLS_KEY are required');
const listener = tlsCert
    ? require('node:https').createServer({ cert: require('node:fs').readFileSync(tlsCert), key: require('node:fs').readFileSync(tlsKey), minVersion: 'TLSv1.2' }, app)
    : require('node:http').createServer(app);
server = listener.listen(PORT, process.env.NODECAST_BIND_HOST || undefined, async () => {
    console.log(`NodeCast TV Plus server running on  ${tlsCert ? 'https' : 'http'}://localhost:${PORT}`);

    // Recover the durable admission marker before plugins, media tools,
    // synchronization or authenticated application requests can open media.
    try{await burstSyncRuntime.initialize();}
    catch{
        console.error('[BurstSync] Could not initialize exclusive provider ownership.');
        process.exit(1);
    }
    if(shuttingDown)return;
    // Load plugins
    await loadPlugins().catch(err => {
        console.error('Plugin initialization failed:', err);
    });
    // Runs before sign-in is available. If it fails, accounts with an
    // authenticator app from NodeCast TV still require a second step.
    await require('./services/upstreamTwoFactor').carryOverUpstreamTwoFactor().catch(error => {
        console.error('[Security] Carrying over two-factor authentication from NodeCast TV failed:', error.code || error.message);
    });
    // Media tools reach the network only through this checkpoint. Without it
    // they are not started, so playback that needs them fails instead of
    // bypassing the outbound network policy.
    await require('./services/mediaToolNetwork').start().catch(error => {
        console.error('[Security] The media tool network checkpoint could not start:', error.code || error.message);
    });
    applicationReady = true;
    await startupReadiness.initialize(syncService, {
        disableBackgroundJobs: process.env.NODECAST_DISABLE_BACKGROUND_JOBS === 'true'
    });

    // Apply the sign-in log retention at startup and hourly afterwards.
    require('./services/authAudit').startMaintenance();

    // Test environments run explicit syncs and should not start persistent background work.
    if (process.env.NODECAST_DISABLE_BACKGROUND_JOBS === 'true') {
        console.log('[Test] Background sync and hardware detection disabled');
        return;
    }

    require('./services/timeshiftService').startStorageMaintenance();
    require('./routes/recordings').startScheduler();
    releaseUpdateService.start();

    // Catalogue readiness is tracked independently of optional background work.
    Promise.resolve(startupReadiness.backgroundSync).then(async () => {
        // Start the server-side sync timer after initial sync
        await syncService.startSyncTimer().catch(console.error);

        // Detect hardware acceleration capabilities
        try {
            const hwDetect = require('./services/hwDetect');
            await hwDetect.detect();
        } catch (err) {
            console.warn('Hardware detection failed:', err.message);
        }
    }).catch(err => console.warn('[Startup] Background initialization failed:', err.code || 'background_error'));
});


