'use strict';

const { ConnectionGuard } = require('./burstSyncCore');

// One process-wide barrier. Local transport closure is necessary, but does
// not prove provider-side account release or external client exclusivity.
// No production BurstSync admission endpoint is connected to this guard.
const guard = new ConnectionGuard();

function startOrdinary() {
    let token;
    try { token = guard.beginOrdinary(); }
    catch (error) { error.statusCode = 503; throw error; }
    let completed = false;
    return () => {
        if (completed) return;
        completed = true;
        // Only call after the owned transport or child actually closes, or
        // when a synchronous constructor failure proves no object was created.
        void guard.finishOrdinary(token, () => true);
    };
}

function ownUntilClose(create) {
    const finish = startOrdinary();
    let resource;
    try { resource = create(); }
    catch (error) { finish(); throw error; }
    resource.once('close', finish);
    return resource;
}

// Dedicated (agent:false) requests only. Request completion is not socket
// closure. An assigned socket retains its lease through errors/aborts/EOF.
function ownHttpRequest(create) {
    const finish = startOrdinary();
    let request;
    try { request = create(); }
    catch (error) { finish(); throw error; }
    let assigned = false;
    function observe(socket) {
        if (assigned) return;
        assigned = true;
        socket.once('close', finish);
    }
    request.once('socket', observe);
    if (request.socket) observe(request.socket);
    request.once('close', () => { if (!assigned) finish(); });
    return request;
}

// Check at response time, including after all database/cache awaits. Never
// claim this revokes a direct URL already received by a browser or other app.
function sendOrdinaryMediaDescriptor(res, payload) {
    res.set('Cache-Control', 'no-store');
    if (guard.blocksOrdinaryMedia()) {
        return res.status(503).json({ code: 'connection_busy', error: 'Exclusive playback owns the provider connection.' });
    }
    return res.json(payload);
}

module.exports = { guard, ownUntilClose, ownHttpRequest, sendOrdinaryMediaDescriptor };
