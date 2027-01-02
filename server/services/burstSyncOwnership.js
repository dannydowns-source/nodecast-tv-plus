'use strict';

const { ConnectionGuard } = require('./burstSyncCore');

// One process-wide barrier. Local transport closure is necessary, but does
// not prove provider-side account release or external client exclusivity.
// No production BurstSync admission endpoint is connected to this guard.
const guard = new ConnectionGuard();

// Private server-owned resource scopes; browser input cannot create or
// enumerate one. A scope retains the exact leases until real closure.
const scopes = new WeakMap();
function createOrdinaryScope() {
    const state={open:true,tokens:new Set()};
    const scope=Object.freeze({
        tokens:()=>[...state.tokens],
        close:()=>{state.open=false;},
        isOpen:()=>state.open
    });
    scopes.set(scope,state);
    return scope;
}

function startOrdinary(scope) {
    const state=scope===undefined?null:scopes.get(scope);
    if(scope!==undefined&&!state?.open)
        throw Object.assign(new Error('Media scope closed'),{statusCode:503,code:'connection_busy'});
    let token;
    try { token = guard.beginOrdinary(); }
    catch (error) { error.statusCode = 503; throw error; }
    state?.tokens.add(token);
    let completed = false;
    return () => {
        if (completed) return;
        completed = true;
        // Only call after the owned transport or child actually closes, or
        // when a synchronous constructor failure proves no object was created.
        void guard.finishOrdinary(token, () => true).then(closed=>{if(closed)state?.tokens.delete(token);});
    };
}

function ownUntilClose(create, scope) {
    const finish = startOrdinary(scope);
    let resource;
    try { resource = create(); }
    catch (error) { finish(); throw error; }
    resource.once('close', finish);
    return resource;
}

// Dedicated (agent:false) requests only. Request completion is not socket
// closure. An assigned socket retains its lease through errors/aborts/EOF.
function ownHttpRequest(create, scope) {
    const finish = startOrdinary(scope);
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

module.exports = { guard, createOrdinaryScope, ownUntilClose, ownHttpRequest, sendOrdinaryMediaDescriptor };
