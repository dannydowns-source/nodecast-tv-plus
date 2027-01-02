'use strict';
const {createPublicKey,verify,randomUUID}=require('node:crypto');
const {requestClosedObject}=require('./burstSyncReplay');
const isKey=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const isTime=v=>Number.isSafeInteger(v)&&v>=0;
const MAX_AGE=5000;

// Protocol reference for a reviewed provider integration. The provider signs
// account/ownership/locator receipts; a separate independent time authority
// signs the actual segment digest and programme bounds. No Xtream metadata,
// local timers or manifest PDT are substituted for either proof.
// The exchange functions MUST be non-media control-plane calls authenticated
// by the reviewed provider integration. They are never constructed from HTTP
// requests, source settings, or an untrusted URL. No default provider is enabled.
function publicEd25519(value){
    const key=value?.type==='public'?value:createPublicKey(value);
    if(key.asymmetricKeyType!=='ed25519')throw new Error('Ed25519 verification key required');
    return key;
}
function signedBytes(kind,challenge,claims){
    // Fixed positional data; no object key ordering or ambiguous coercion.
    return Buffer.from(JSON.stringify(['nodecast-burstsync-proof-v1',kind,challenge,claims]));
}
function createVerifiedProvider({pair,providerKey,timeKey,exchange,exchangeTime,clock=Date.now}={}){
    if(!isKey(pair?.accountKey)||!Array.isArray(pair?.channelKeys)||pair.channelKeys.length!==2||
        new Set(pair.channelKeys).size!==2||!pair.channelKeys.every(isKey)||
        !Array.isArray(pair.resolved)||pair.resolved.length!==2||
        typeof exchange!=='function'||typeof exchangeTime!=='function')throw new Error('Trusted provider bridge required');
    const provider=publicEd25519(providerKey),witness=publicEd25519(timeKey);
    if(provider.export({type:'spki',format:'der'}).equals(witness.export({type:'spki',format:'der'})))
        throw new Error('Independent timestamp authority required');
    const accountKey=pair.accountKey,channelKeys=Object.freeze([...pair.channelKeys]);
    const origins=new Map(pair.resolved.map(r=>[r.key,new URL(r.source.url).origin]));
    if(channelKeys.some(k=>!origins.get(k)?.startsWith('https://')))throw new Error('HTTPS provider origins required');
    const samePair=r=>r?.accountKey===accountKey&&Array.isArray(r.channelKeys)&&r.channelKeys.length===2&&
        new Set(r.channelKeys).size===2&&channelKeys.every(k=>r.channelKeys.includes(k));
    async function receipt(kind,fields,useTime=false){
        const challenge=randomUUID(),sent=clock(),controller=new AbortController();
        let timer;
        try{
            const deadline=new Promise(resolve=>{timer=setTimeout(()=>{controller.abort();resolve(null);},MAX_AGE);});
            const envelope=await Promise.race([Promise.resolve().then(()=>(useTime?exchangeTime:exchange)(kind,
                Object.freeze({challenge,fields:Object.freeze([...fields]),signal:controller.signal}))),deadline]);
            const claims=envelope?.claims;
            if(!Array.isArray(claims)||claims.length>32||typeof envelope.signature!=='string'||
                !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature))return null;
            const bytes=signedBytes(kind,challenge,claims);
            if(bytes.length>8192||!verify(null,bytes,useTime?witness:provider,Buffer.from(envelope.signature,'base64url')))return null;
            const at=claims[0],now=clock();
            if(!isTime(at)||!isTime(sent)||!isTime(now)||at<sent||at>now||now-at>MAX_AGE||now-sent>MAX_AGE)return null;
            if(fields.some((v,i)=>claims[i+1]!==v))return null;
            return claims.slice(1+fields.length);
        }catch{return null;}finally{clearTimeout(timer);}
    }
    const pairFields=[accountKey,...channelKeys];
    return Object.freeze({
        async authorizeHandoff(r){
            if(!samePair(r))return false;
            const a=await receipt('handoff-authorized',pairFields);
            // Explicit permission, exact replay, server-side one-connection enforcement.
            return a?.length===3&&a[0]===true&&a[1]===true&&a[2]===1;
        },
        async stillAuthorized(r){
            if(r?.accountKey!==undefined&&r.accountKey!==accountKey)return false;
            if(r?.channelKey!==undefined&&!channelKeys.includes(r.channelKey))return false;
            if(r?.channelKeys!==undefined&&(!Array.isArray(r.channelKeys)||!r.channelKeys.length||
                r.channelKeys.some(k=>!channelKeys.includes(k))))return false;
            const a=await receipt('authorized',pairFields);
            return a?.length===1&&a[0]===true;
        },
        async inspectAccount(r){
            if(!samePair(r))return null;
            const a=await receipt('account-contract',pairFields);
            // Signed contract explicitly commits the provider to zero external
            // connections, authorization, timestamped exact independent ranges,
            // and exclusive-account enforcement. Throughput is measured separately.
            if(a?.length!==12||a[0]!==1||a[1]!==0||a.slice(2,9).some(x=>x!==true)||
                !a.slice(9).every(isTime))return null;
            const [retentionMs,availableDelayMs,sampleStartMs]=a.slice(9);
            return {accountKey,channelKeys:[...channelKeys],accountLimit:1,externalConnections:0,
                authorized:true,replayAuthorized:true,globalExclusivityVerified:true,existingInputClosed:true,
                timestamped:true,exactRange:true,independentRanges:true,retentionMs,availableDelayMs,sampleStartMs};
        },
        async verifyHandoffRelease(r){
            if(r?.accountKey!==accountKey||typeof r.journalId!=='string')return null;
            const a=await receipt('handoff-released',[accountKey,r.journalId]);
            if(a?.length!==4||a[0]!==true||a[1]!==true||a[2]!==true||a[3]!==0)return null;
            return {accountKey,journalId:r.journalId,released:true,globalExclusivityVerified:true,
                allOwnedTransportsClosed:true,activeConnections:0,checkedAtMs:clock()};
        },
        async resolveReplay(r){
            if(r?.accountKey!==accountKey||!channelKeys.includes(r.channelKey)||!isTime(r.startMs)||
                !isTime(r.endMs)||r.endMs<=r.startMs||r.endMs-r.startMs>30000||typeof r.operationId!=='string')
                throw new Error('Invalid replay range');
            const a=await receipt('replay-locator',[accountKey,r.channelKey,r.operationId,r.startMs,r.endMs]);
            if(!a||!(a.length===1||a.length===2&&['mpegts','mp4'].includes(a[1]))||
                typeof a[0]!=='string'||a[0].length>4096)throw new Error('Replay locator unverified');
            const url=new URL(a[0]);
            if(url.origin!==origins.get(r.channelKey)||url.protocol!=='https:'||url.username||url.password||url.hash)
                throw new Error('Replay locator origin rejected');
            return a.length===2?Object.freeze({url:url.href,format:a[1]}):url.href;
        },
        // Use the existing pinned outbound resolver and closed non-pooled
        // transport; only a reviewed signed protocol opts in to correlation.
        requestObject(target,options){return requestClosedObject(target,options);},
        async verifyProviderRelease(r){
            if(r?.accountKey!==accountKey||!channelKeys.includes(r.channelKey)||
                typeof r.operationId!=='string'||typeof r.objectId!=='string'||
                !['manifest','segment'].includes(r.objectKind))return null;
            const a=await receipt('object-released',[accountKey,r.channelKey,r.operationId,r.objectId,r.objectKind]);
            if(a?.length!==2||a[0]!==true||a[1]!==0)return null;
            return {accountKey,operationId:r.operationId,objectId:r.objectId,released:true,activeConnections:0,checkedAtMs:clock()};
        },
        async verifyAbsoluteTime({request:r,segment,objectId,sha256}={}){
            if(r?.accountKey!==accountKey||!channelKeys.includes(r.channelKey)||!isKey(sha256)||
                typeof r.operationId!=='string'||typeof objectId!=='string'||!isTime(segment?.startMs)||!isTime(segment?.endMs)||
                !isTime(r.startMs)||!isTime(r.endMs)||segment.startMs<r.startMs||segment.endMs>r.endMs||
                segment.endMs<=segment.startMs)return null;
            const fields=[accountKey,r.channelKey,r.operationId,objectId,sha256,segment.startMs,segment.endMs];
            const a=await receipt('programme-time',fields,true);
            if(a?.length!==1||a[0]!==true)return null;
            return {verified:true,independent:true,channelKey:r.channelKey,operationId:r.operationId,
                objectId,sha256,startMs:segment.startMs,endMs:segment.endMs};
        }
    });
}
module.exports={createVerifiedProvider,signedBytes};
