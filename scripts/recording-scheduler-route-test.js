'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
async function main(){
    let launch,lookup=null,separate=0,shared=0,leaseRequest,sharedRequest;
    const routeHandlers=new Map();
    const router={use(){},get(p,fn){routeHandlers.set('GET '+p,fn);},
        post(p,fn){routeHandlers.set('POST '+p,fn);},delete(p,fn){routeHandlers.set('DELETE '+p,fn);},
        patch(p,fn){routeHandlers.set('PATCH '+p,fn);}};
    const recorder={catalogue:{},storage:{},starting:false,active:new Map(),
        async start(){separate++;return {id:'extra'};},shutdown(){}};
    const timeshift={
        async resolveChannel(){return {mediaUrl:'https://example.invalid/never-open'};},
        async getExistingRecordingLease(query){leaseRequest=query;return lookup;}
    };
    const mocks={
        express:{Router:()=>router},'node:path':path,'node:fs/promises':require('node:fs/promises'),
        '../db':{dataDir:'/test'},'../auth':{requireAuth(){}},
        '../services/permanentRecorder':{PermanentRecorder:class{constructor(){return recorder;}}},
        '../services/timeshiftService':timeshift,'../services/smartRecordBuffer':{},
        '../services/sharedDvrRecorder':{SharedDvrRecorder:class{async start(input){shared++;sharedRequest=input;return {id:'shared'};}}},
        '../services/recordingPlayback':{RecordingPlayback:class{async initialize(){}}},
        '../services/recordingStoragePolicy':{},
        '../services/recordingScheduler':{RecordingScheduler:class{constructor(_catalogue,fn){launch=fn;}start(){}}}
    };
    const sandbox={module:{exports:{}},require:n=>{if(!(n in mocks))throw Error('Unexpected import '+n);return mocks[n];},Date};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../server/routes/recordings.js'),'utf8'),sandbox);
    sandbox.module.exports.startScheduler();
    const row={sourceId:44,itemId:'channel',ownerId:9,title:'Programme',endAt:Date.now()+60000};
    assert.equal((await launch(row,60)).retry,'waiting-for-channel');
    assert.deepEqual(JSON.parse(JSON.stringify(leaseRequest)),{sourceId:44,itemId:'channel',viewerId:9});
    assert.equal(shared,0);assert.equal(separate,0);
    recorder.starting=true;
    assert.equal((await launch(row,60)).retry,'recorder-busy');recorder.starting=false;
    lookup={captureId:'capture',viewerLeaseId:'lease',viewerId:9};
    assert.equal((await launch(row,60)).id,'shared');
    assert.equal(shared,1);assert.equal(separate,0);
    assert.equal(sharedRequest.lease,lookup);assert.equal(sharedRequest.deadlineAt,row.endAt);
    sharedRequest.onFinish();
    const req={user:{id:9},body:{sourceId:44,itemId:'channel',title:'Manual',durationSeconds:60}};
    const res={statusCode:200,status(n){this.statusCode=n;return this;},json(v){this.value=v;return this;}};
    await routeHandlers.get('POST /start')(req,res);
    assert.equal(res.statusCode,409);assert.equal(separate,0);
    req.body.allowSeparateConnection=true;
    await routeHandlers.get('POST /start')(req,res);
    assert.equal(separate,1);
    console.log('Recording route: absent or busy DVR cannot launch separate recording; explicit manual opt-in passed');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
