'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {confirmChildRelease} = require('../server/services/timeshiftHandoff');

class Child extends EventEmitter {
    constructor() { super(); this.exitCode = null; this.signalCode = null; this.signals = []; }
    kill(signal) { this.signals.push(signal); return true; }
}

async function main() {
    const child = new Child();
    const timers = [];
    const schedule = fn => { const timer = {fn,unref(){}}; timers.push(timer); return timer; };
    const cancel = timer => { timer.canceled = true; };
    let released = false;
    const pending = confirmChildRelease(child,{schedule,cancel}).then(()=>{released=true;});
    assert.deepEqual(child.signals,['SIGTERM']);
    await Promise.resolve();
    assert.equal(released,false,'Sending SIGTERM is not a release acknowledgement.');
    timers[0].fn();
    assert.deepEqual(child.signals,['SIGTERM','SIGKILL']);
    await Promise.resolve();
    assert.equal(released,false,'Sending SIGKILL is not a release acknowledgement.');
    child.signalCode = 'SIGKILL';
    child.emit('exit',null,'SIGKILL');
    await pending;
    assert.equal(released,true);
    assert.equal(timers[1].canceled,true);

    const unresponsive = new Child();
    const failed = confirmChildRelease(unresponsive,{schedule,cancel});
    const assertion = assert.rejects(failed, error => error.statusCode === 503);
    timers[2].fn();
    timers[3].fn();
    await assertion;
    assert.deepEqual(unresponsive.signals,['SIGTERM','SIGKILL']);
    assert.equal(unresponsive.listenerCount('exit'),0);
    assert.equal(unresponsive.listenerCount('close'),0);
    unresponsive.exitCode = 0;
    await confirmChildRelease(unresponsive,{schedule,cancel});
    assert.deepEqual(unresponsive.signals,['SIGTERM','SIGKILL']);
    console.log('Timeshift handoff process tests passed.');
}
main().catch(error => {console.error(error);process.exitCode=1;});
