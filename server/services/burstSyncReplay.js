'use strict';

const http=require('node:http');
const https=require('node:https');
const {randomUUID,createHash}=require('node:crypto');
const MAX_MANIFEST_BYTES=256*1024;
const MAX_SEGMENT_BYTES=32*1024*1024;
const MAX_SEGMENTS=256;
const time=n=>Number.isSafeInteger(n)&&n>=0;
function failure(code){return Object.assign(new Error(code),{code});}

/**
 * Conservative replay HLS subset: finite MPEG-TS media manifests with an
 * explicit timezone-qualified programme time on EACH segment. Do not derive
 * absolute timing from media-sequence numbers, inferred dates or duration sums.
 * No cross-origin URL, encryption, byte ranges, init maps, master playlists,
 * or alternate renditions. Provider PDT is a claim, not independent evidence.
 */
function parseReplayManifest(text,manifestUrl,{startMs,endMs}={}){
    if(typeof text!=='string'||Buffer.byteLength(text)>MAX_MANIFEST_BYTES||
        !time(startMs)||!time(endMs)||endMs<=startMs||endMs-startMs>30000)
        throw failure('invalid_replay_manifest');
    const base=new URL(manifestUrl);
    if(!['http:','https:'].includes(base.protocol)||base.hash)throw failure('invalid_manifest_origin');
    const lines=text.replace(/\r\n/g,'\n').split('\n').map(s=>s.trim()).filter(Boolean);
    if(lines[0]!=='#EXTM3U'||lines.at(-1)!=='#EXT-X-ENDLIST')
        throw failure('finite_replay_required');
    let pdt=null,duration=null;
    const segments=[];
    for(const line of lines.slice(1,-1)){
        if(line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')){
            if(pdt!==null)throw failure('duplicate_segment_timestamp');
            const raw=line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length);
            if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(raw))
                throw failure('ambiguous_segment_timestamp');
            const Y=Number(raw.slice(0,4)),M=Number(raw.slice(5,7)),D=Number(raw.slice(8,10));
            const H=Number(raw.slice(11,13)),m=Number(raw.slice(14,16)),s=Number(raw.slice(17,19));
            if(M<1||M>12||D<1||D>new Date(Date.UTC(Y,M,0)).getUTCDate()||H>23||m>59||s>59)
                throw failure('invalid_segment_timestamp');
            pdt=Date.parse(raw);
            if(!time(pdt))throw failure('invalid_segment_timestamp');
        }else if(line.startsWith('#EXTINF:')){
            if(duration!==null)throw failure('duplicate_segment_duration');
            const m=/^#EXTINF:(\d+(?:\.\d{1,3})?),.*$/.exec(line);
            if(!m)throw failure('invalid_segment_duration');
            duration=Math.round(Number(m[1])*1000);
            if(!time(duration)||duration<1||duration>30000)throw failure('invalid_segment_duration');
        }else if(line.startsWith('#')){
            // Only inert metadata and independent TS boundaries are supported.
            if(!/^#EXT-X-(?:VERSION:\d+|TARGETDURATION:\d+|MEDIA-SEQUENCE:\d+|PLAYLIST-TYPE:(?:VOD|EVENT)|INDEPENDENT-SEGMENTS|DISCONTINUITY)$/.test(line))
                throw failure('unsupported_replay_tag');
        }else{
            if(pdt===null||duration===null||segments.length>=MAX_SEGMENTS)
                throw failure('segment_timing_missing');
            const url=new URL(line,base);
            if(url.origin!==base.origin||url.username!==base.username||url.password!==base.password||
                url.hash||!['http:','https:'].includes(url.protocol)||!/\.ts$/i.test(url.pathname))
                throw failure('unexpected_segment_url');
            const end=pdt+duration;
            if(!time(end)||segments.at(-1)?.endMs>pdt)throw failure('overlapping_replay_timestamps');
            segments.push({url:url.href,startMs:pdt,endMs:end});
            pdt=null;duration=null;
        }
    }
    if(pdt!==null||duration!==null||!segments.length)throw failure('incomplete_replay_manifest');
    const selected=[];
    let cursor=startMs;
    for(const segment of segments){
        if(segment.endMs<=cursor)continue;
        if(segment.startMs!==cursor||segment.endMs>endMs)break;
        selected.push(segment);cursor=segment.endMs;
        if(cursor===endMs)break;
    }
    if(!selected.length)throw failure('replay_boundary_unavailable');
    return selected;
}

/**
 * Fetch one bounded object over a pinned, non-pooled connection. The resolver
 * MUST be the existing outbound-security resolver applied to an authorized
 * source URL. No redirects. A response body's EOF is not socket close proof.
 * This only establishes TCP/TLS closure, not provider account accounting.
 */
function requestClosedObject(target,{maxBytes=MAX_SEGMENT_BYTES,timeoutMs=15000,correlation}={}){
    // Opt-in only for a reviewed protocol adapter; never user-controlled.
    const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    if(correlation&&(!uuid(correlation.operationId)||!uuid(correlation.objectId)))
        return Promise.reject(failure('invalid_replay_correlation'));
    if(!target?.parsed||!['http:','https:'].includes(target.parsed.protocol)||
        ![4,6].includes(target.family)||typeof target.address!=='string'||
        !time(maxBytes)||maxBytes<1||maxBytes>MAX_SEGMENT_BYTES||
        !time(timeoutMs)||timeoutMs<1||timeoutMs>60000)
        return Promise.reject(failure('invalid_pinned_target'));
    return new Promise(resolve=>{
        let req,socket,response,requestClosed=false,socketClosed=false,done=false,
            completed=false, result=null, problem=null, received=0, chunks=[];
        const finish=closed=>{
            if(done)return;done=true;clearTimeout(deadline);clearTimeout(closeDeadline);
            resolve({closed,body:closed&&completed&&!problem?result:null,error:problem||
                (!closed?'socket_release_unconfirmed':!completed?'incomplete_response':null)});
        };
        const check=()=>{if(requestClosed&&(!socket||socketClosed))finish(true);};
        const abort=code=>{
            problem=problem||code;chunks=[];result=null;
            response?.destroy();req?.destroy();socket?.destroy();
        };
        let closeDeadline;
        const deadline=setTimeout(()=>{
            abort('replay_request_timeout');
            if(!done)closeDeadline=setTimeout(()=>finish(false),1000);
        },timeoutMs);
        try{
            const transport=target.parsed.protocol==='https:'?https:http;
            req=transport.request(target.parsed,{
                method:'GET',agent:false,family:target.family,
                headers:{Connection:'close','Accept-Encoding':'identity',
                    ...(correlation?{'X-NodeCast-Operation':correlation.operationId,'X-NodeCast-Object':correlation.objectId}:{})},
                lookup(_host,options,cb){
                    if(options?.all)cb(null,[{address:target.address,family:target.family}]);
                    else cb(null,target.address,target.family);
                }
            },res=>{
                response=res;
                const contentLength=Number(res.headers['content-length']);
                if(res.statusCode!==200||
                    (res.headers['content-encoding']&&res.headers['content-encoding']!=='identity')||
                    (Number.isFinite(contentLength)&&contentLength>maxBytes)){
                    abort('replay_response_rejected');return;
                }
                res.on('data',chunk=>{
                    received+=chunk.length;
                    if(received>maxBytes){abort('replay_response_too_large');return;}
                    chunks.push(Buffer.from(chunk));
                });
                res.once('end',()=>{
                    if(!res.complete||problem){abort('incomplete_response');return;}
                    completed=true;result=Buffer.concat(chunks);chunks=[];
                });
                res.once('error',()=>abort('replay_response_failed'));
                res.once('aborted',()=>abort('incomplete_response'));
            });
            req.once('socket',s=>{
                socket=s;s.once('close',()=>{socketClosed=true;check();});
            });
            req.once('error',()=>{problem=problem||'replay_request_failed';});
            req.once('close',()=>{requestClosed=true;check();});
            req.end();
        }catch{
            problem='replay_request_failed';
            if(req){abort(problem);}else finish(true);
        }
    });
}

module.exports={parseReplayManifest,requestClosedObject,MAX_MANIFEST_BYTES,MAX_SEGMENT_BYTES};

/**
 * Internal adapter for verified timestamped HLS or exact finite MPEG-TS/MP4 replay.
 *
 * resolveReplay: authorized existing source/channel resolution, no media open.
 * stillAuthorized: server-side authorization & account exclusivity.
 * verifyProviderRelease: positive provider-protocol/account closure evidence.
 * verifyAbsoluteTime: independent proof of the actual media programme time,
 * not simply acknowledgement of a manifest PDT. All are trusted server hooks.
 * The default resolver applies current media authorization and outbound security.
 */
function createReplayAdapter({store,resolveReplay,stillAuthorized,verifyProviderRelease,
    verifyAbsoluteTime,resolveTarget,remux=null,requestObject=(target,{maxBytes})=>requestClosedObject(target,{maxBytes})}={}){
    if(!store||typeof store.commitSegment!=='function'||typeof store.validateStoredRange!=='function'||
        [resolveReplay,stillAuthorized,verifyProviderRelease,verifyAbsoluteTime,requestObject].some(f=>typeof f!=='function')||
        (remux!==null&&typeof remux!=='function'))
        throw failure('replay_adapter_unverified');
    const pin=resolveTarget|| (async url=>{
        const {authorizeMediaUrl,configuredSourceUrls}=require('./mediaAccess');
        const {resolveSafeOutboundTarget}=require('./outboundSecurity');
        const authorized=await authorizeMediaUrl(url);
        return resolveSafeOutboundTarget(authorized,{allowPrivateHosts:await configuredSourceUrls()});
    });
    const operations=new Map();
    async function releaseProof(state){
        // The trusted inspector must positively attest release of this exact
        // transport object, not return a generic boolean or stale account status.
        if(!state.object||!state.closed)return false;
        const proof=await verifyProviderRelease({...state.request,...state.object});
        const now=Date.now();
        return proof?.released===true&&proof.activeConnections===0&&
            proof.accountKey===state.request.accountKey&&proof.operationId===state.request.operationId&&
            proof.objectId===state.object.objectId&&time(proof.checkedAtMs)&&
            proof.checkedAtMs<=now&&now-proof.checkedAtMs<=5000;
    }
    async function fetchObject(state,url,maxBytes,objectKind){
        if(!state.closed||!state.providerReleased)throw failure('release_unconfirmed');
        const target=await pin(url); // no media connection yet
        state.closed=false;state.providerReleased=false;
        state.object={objectId:randomUUID(),objectKind};
        const result=await requestObject(target,{maxBytes,correlation:Object.freeze({
            operationId:state.request.operationId,objectId:state.object.objectId,objectKind})});
        state.closed=result?.closed===true;
        if(!state.closed)throw failure('release_unconfirmed');
        state.providerReleased=await releaseProof(state);
        if(!state.providerReleased)throw failure('release_unconfirmed');
        if(!Buffer.isBuffer(result.body)||result.body.length>maxBytes||result.error)
            throw failure('replay_object_failed');
        return result.body;
    }
    async function capture(request){
        if(!request?.operationId||operations.has(request.operationId)||operations.size>0||
            !time(request.startMs)||!time(request.endMs)||request.endMs<=request.startMs||
            request.endMs-request.startMs>30000)
            throw failure('invalid_replay_operation');
        const state={request,closed:true,providerReleased:true};
        operations.set(request.operationId,state);
        if(await stillAuthorized({accountKey:request.accountKey,channelKeys:[request.channelKey]})!==true)
            throw failure('authorization_changed');
        const locator=await resolveReplay(request);
        // Legacy reviewed HLS locators are strings. Direct finite-object
        // delivery must be explicitly authorized by the trusted resolver.
        // Never infer it from file extensions, MIME, catalogue or client input.
        const direct=['mpegts','mp4'].includes(locator?.format)&&typeof locator.url==='string';
        if(direct&&locator.format==='mp4'&&!remux)throw failure('remux_unavailable');
        if(!direct&&typeof locator!=='string')throw failure('replay_format_unverified');
        const url=direct?locator.url:locator;
        const commitVerified=async(segment,media,format)=>{
            const sha256=createHash('sha256').update(media).digest('hex');
            const proof=await verifyAbsoluteTime({request,segment,media,objectId:state.object.objectId,sha256});
            if(proof?.verified!==true||proof.independent!==true||proof.sha256!==sha256||
                proof.channelKey!==request.channelKey||proof.operationId!==request.operationId||
                proof.objectId!==state.object.objectId||proof.startMs!==segment.startMs||proof.endMs!==segment.endMs||
                createHash('sha256').update(media).digest('hex')!==sha256)
                throw failure('absolute_time_unconfirmed');
            // A transformed object is never accepted until the original
            // byte-bound proof and provider release have been established.
            const playable=format==='mp4'?await remux(media,segment.endMs-segment.startMs):media;
            return store.commitSegment({channelKey:request.channelKey,
                startMs:segment.startMs,endMs:segment.endMs,absoluteTimeVerified:true,media:playable});
        };
        if(direct){
            // One bounded object for the exact requested interval. The same
            // independent byte/time witness and local TS duration/keyframe
            // probe are mandatory. No slicing or inferred timestamps.
            const segment={url,startMs:request.startMs,endMs:request.endMs};
            const media=await fetchObject(state,url,MAX_SEGMENT_BYTES,'segment');
            return [await commitVerified(segment,media,locator.format)];
        }
        const bytes=await fetchObject(state,url,MAX_MANIFEST_BYTES,'manifest');
        const segments=parseReplayManifest(bytes.toString('utf8'),url,request);
        const receipts=[];
        for(const segment of segments){
            if(await stillAuthorized({accountKey:request.accountKey,channelKeys:[request.channelKey]})!==true)
                throw failure('authorization_changed');
            const media=await fetchObject(state,segment.url,MAX_SEGMENT_BYTES,'segment');
            receipts.push(await commitVerified(segment,media));
        }
        return receipts;
    }
    async function confirmClosed({accountKey,operationId}){
        const state=operations.get(operationId);
        if(!state||state.request.accountKey!==accountKey||!state.closed)return false;
        if(!state.providerReleased){
            try{state.providerReleased=await releaseProof(state);}
            catch{return false;}
        }
        if(!state.providerReleased)return false;
        operations.delete(operationId);
        return true;
    }
    return {stillAuthorized,capture,confirmClosed,
        validateStoredRange:(delivery,request)=>store.validateStoredRange(delivery,request)};
}
module.exports.createReplayAdapter=createReplayAdapter;
