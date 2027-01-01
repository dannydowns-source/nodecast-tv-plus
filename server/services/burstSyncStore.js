'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const MAX_WINDOW_MS = 7200000;
const MAX_SEGMENT_BYTES = 32 * 1024 * 1024;
const validKey = k => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k);
const time = n => Number.isSafeInteger(n) && n >= 0;

function failure(code) { return Object.assign(new Error(code), {code}); }

/**
 * Probe LOCAL media only. The app must inject a verified FFprobe executable
 * from its existing binary policy. This proves container/duration and an
 * independently decodable video start, NOT the absolute programme timestamp.
 */
function createTsProbe(executable) {
    if (typeof executable !== 'string' || !path.isAbsolute(executable))
        throw failure('ffprobe_path_required');
    return async (file, expectedMs) => {
        const args=['-v','error','-protocol_whitelist','file,pipe','-i',file,
            '-show_format','-show_streams','-of','json'];
        const {stdout}=await exec(executable,args,{timeout:15000,maxBuffer:1024*1024,windowsHide:true});
        const info=JSON.parse(stdout);
        const video=info.streams?.find(s=>s.codec_type==='video');
        const durationMs=Number(info.format?.duration)*1000;
        if (!video || !String(info.format?.format_name).split(',').includes('mpegts') ||
            !Number.isFinite(durationMs) || Math.abs(durationMs-expectedMs)>50)
            return false;
        const packetResult=await exec(executable,['-v','error','-protocol_whitelist','file,pipe',
            '-select_streams','v:0','-read_intervals','%+#1','-show_packets',
            '-show_entries','packet=flags','-of','json','-i',file],
            {timeout:15000,maxBuffer:1024*1024,windowsHide:true});
        const packet=JSON.parse(packetResult.stdout).packets?.[0];
        return typeof packet?.flags==='string' && packet.flags.includes('K');
    };
}

/**
 * Private per-session storage. The adapter supplies independently established
 * absolute timestamps for each complete media segment. Local FFprobe checks
 * cannot manufacture that evidence. No public routes or provider URL handling.
 * All mutations are serialized; a quota failure never silently evicts footage.
 */
class BurstSyncStore {
    #directory;
    #probe;
    #channels;
    #segments=new Map();
    #readers=new Map();
    #readCounts=new Map();
    #readTasks=new Set();
    #evicting=new Set();
    #closing=false;
    #queue=Promise.resolve();
    #bytes=0;
    #writePending=false;
    #closed=false;
    #limit;
    #window;
    #segmentLimit;
    static async create({ root, channelKeys, probe, maxBytes = 1024 ** 3,
        windowMs = MAX_WINDOW_MS, maxSegments = 4096 }) {
        if (!path.isAbsolute(root || '') || !Array.isArray(channelKeys) ||
            channelKeys.length!==2 || new Set(channelKeys).size!==2 || channelKeys.some(k=>!validKey(k)) ||
            typeof probe!=='function' || !time(maxBytes) || maxBytes<1024 ||
            !time(windowMs) || windowMs<1000 || windowMs>MAX_WINDOW_MS ||
            !time(maxSegments) || maxSegments<2 || maxSegments>8192)
            throw failure('invalid_store_config');
        // root must be a trusted application-owned location, never user input.
        await fs.mkdir(root,{recursive:true,mode:0o700});
        const directory=await fs.mkdtemp(path.join(root,'burstsync-'));
        const store=new BurstSyncStore();
        store.#directory=directory;store.#probe=probe;store.#channels=new Set(channelKeys);
        store.#limit=maxBytes;store.#window=windowMs;store.#segmentLimit=maxSegments;
        return store;
    }

    #serial(fn) {
        const result=this.#queue.then(fn);
        this.#queue=result.catch(()=>{});
        return result;
    }
    #check() { if(this.#closed||this.#closing) throw failure('store_closed'); }
    #file(id) { return path.join(this.#directory,id+'.ts'); }
    #public(segment) {
        return {id:segment.id,channelKey:segment.channelKey,startMs:segment.startMs,
            endMs:segment.endMs,sizeBytes:segment.sizeBytes};
    }
    #ordered(channelKey) {
        return [...this.#segments.values()].filter(s=>s.channelKey===channelKey)
            .sort((a,b)=>a.startMs-b.startMs);
    }

    stats() { return {segments:this.#segments.size,bytes:this.#bytes,maxBytes:this.#limit}; }

    commitSegment({channelKey,startMs,endMs,absoluteTimeVerified,media}) {
        // Copy before queueing so the caller cannot mutate bytes after validation.
        if (!this.#channels.has(channelKey) || !time(startMs) || !time(endMs) ||
            endMs<=startMs || endMs-startMs>30000 || absoluteTimeVerified!==true ||
            !Buffer.isBuffer(media) || !media.length || media.length>MAX_SEGMENT_BYTES)
            return Promise.reject(failure('invalid_media_segment'));
        // The caller must not call concurrently with arbitrary input. Reject
        // over-quota data before copying as an additional memory bound.
        if (media.length>this.#limit) return Promise.reject(failure('store_quota'));
        if(this.#writePending)return Promise.reject(failure('store_write_busy'));
        const bytes=Buffer.from(media);
        this.#writePending=true;
        return this.#serial(async()=>{
            this.#check();
            const existing=this.#ordered(channelKey);
            if(existing.some(s=>s.startMs<endMs && startMs<s.endMs))
                throw failure('overlapping_segment');
            if(this.#bytes+bytes.length>this.#limit || this.#segments.size>=this.#segmentLimit)
                throw failure('store_quota');
            const earliest=Math.min(startMs,...existing.map(s=>s.startMs));
            const latest=Math.max(endMs,...existing.map(s=>s.endMs));
            if(latest-earliest>this.#window) throw failure('retention_requires_eviction');
            const id=randomUUID(), file=this.#file(id), temp=file+'.part';
            try {
                await fs.writeFile(temp,bytes,{flag:'wx',mode:0o600});
                if(await this.#probe(temp,endMs-startMs)!==true) throw failure('media_validation_failed');
                await fs.rename(temp,file);
            } catch(error) {
                await fs.rm(temp,{force:true}).catch(()=>{});
                throw error;
            }
            const s={id,channelKey,startMs,endMs,sizeBytes:bytes.length,sha256:digest(bytes)};
            this.#segments.set(id,s);this.#bytes+=bytes.length;
            return this.#public(s);
        }).finally(()=>{this.#writePending=false;});
    }

    async #verifiedBytes(s) {
        const file=this.#file(s.id), stat=await fs.lstat(file);
        if(!stat.isFile()||stat.nlink!==1||stat.size!==s.sizeBytes)throw failure('segment_unavailable');
        const bytes=await fs.readFile(file);
        if(digest(bytes)!==s.sha256)throw failure('segment_integrity_failed');
        return bytes;
    }

    // Reads of immutable committed media must not queue behind a new segment's
    // potentially slow FFprobe. Pin synchronously before asynchronous I/O;
    // eviction and close honor these pins. Never read an evicting receipt.
    #startRead(s) {
        if(!s||this.#evicting.has(s.id)||this.#segments.get(s.id)!==s)
            return Promise.reject(failure('segment_not_found'));
        this.#readCounts.set(s.id,(this.#readCounts.get(s.id)||0)+1);
        const task=this.#verifiedBytes(s).finally(()=>{
            const remaining=this.#readCounts.get(s.id)-1;
            if(remaining)this.#readCounts.set(s.id,remaining);
            else this.#readCounts.delete(s.id);
            this.#readTasks.delete(task);
        });
        this.#readTasks.add(task);
        return task;
    }

    async readSegment(channelKey,id) {
        this.#check();
        const s=this.#segments.get(id);
        if(!s||s.channelKey!==channelKey)throw failure('segment_not_found');
        return this.#startRead(s);
    }

    // Verify the receipts correspond to a contiguous, current, committed prefix
    // of the requested interval. Only this prefix may enter TimestampInventory.
    validateStoredRange(delivery,request) {
        return this.#serial(async()=>{
            this.#check();
            if(!request||!this.#channels.has(request.channelKey)||!time(request.startMs)||
                !time(request.endMs)||request.endMs<=request.startMs||
                !Array.isArray(delivery)||!delivery.length||delivery.length>this.#segmentLimit)
                return null;
            let cursor=request.startMs;
            for(const receipt of delivery) {
                const s=this.#segments.get(receipt?.id);
                if(!s||s.channelKey!==request.channelKey||s.startMs!==cursor||s.endMs>request.endMs)
                    return null;
                try {
                    await this.#verifiedBytes(s);
                } catch {return null;}
                cursor=s.endMs;
            }
            return {channelKey:request.channelKey,startMs:request.startMs,endMs:cursor,verified:true};
        });
    }

    // Eviction is explicitly requested below a safe viewer cutoff. Return exact
    // removed intervals so the session's buffer inventory can be updated.
    evictBefore(channelKey,cutoffMs) {
        return this.#serial(async()=>{
            this.#check();
            if(!this.#channels.has(channelKey)||!time(cutoffMs))throw failure('invalid_eviction');
            const removed=[];
            const reader=[...this.#readers.values()].find(r=>r.channelKey===channelKey);
            // Protect both advertised media and not-yet-advertised future
            // segments until the direct reader advances or explicitly closes.
            if(reader)cutoffMs=Math.min(cutoffMs,reader.floorMs);
            for(const s of this.#ordered(channelKey)){
                if(s.endMs>cutoffMs||this.#readCounts.has(s.id))break;
                this.#evicting.add(s.id);
                try {
                    try {await fs.unlink(this.#file(s.id));}
                    catch(error){if(error.code!=='ENOENT')break;}
                    this.#segments.delete(s.id);this.#bytes-=s.sizeBytes;
                    removed.push(this.#public(s));
                }finally{this.#evicting.delete(s.id);}
            }
            return removed;
        });
    }

    // Internal, one reader per tile/channel. A trusted playback controller
    // must own these IDs and acknowledge actually consumed local media.
    // No automatic timeout or skip: a paused viewer pins its retained range.
    openLiveReader(channelKey,startMs,{targetDurationSeconds=30,maxEntries=128}={}) {
        return this.#serial(async()=>{
            this.#check();
            if(!this.#channels.has(channelKey)||!time(startMs)||
                !Number.isSafeInteger(targetDurationSeconds)||targetDurationSeconds<1||targetDurationSeconds>30||
                !Number.isSafeInteger(maxEntries)||maxEntries<8||maxEntries>256)
                throw failure('invalid_live_reader');
            if([...this.#readers.values()].some(r=>r.channelKey===channelKey))
                throw failure('live_reader_exists');
            const id=randomUUID();
            this.#readers.set(id,{channelKey,floorMs:startMs,nextMs:startMs,
                sequence:0,entries:[],lastAcknowledged:-1,targetDurationSeconds,maxEntries});
            return id;
        });
    }

    #reader(id) {
        const r=this.#readers.get(id);
        if(!r)throw failure('live_reader_not_found');
        return r;
    }

    // Publish a contiguous append-only prefix. No ENDLIST or EXT-X-PLAYLIST-TYPE:
    // a live manifest can grow and slide. Sequence numbers are never recycled.
    liveManifest(readerId) {
        return this.#serial(async()=>{
            this.#check();
            const r=this.#reader(readerId);
            const added=[];
            let cursor=r.nextMs;
            for(const s of this.#ordered(r.channelKey)){
                if(s.endMs<=cursor)continue;
                if(s.startMs!==cursor||r.entries.length+added.length>=r.maxEntries)break;
                if(s.endMs-s.startMs>r.targetDurationSeconds*1000)
                    throw failure('live_target_duration_exceeded');
                await this.#verifiedBytes(s);
                added.push(s);
                cursor=s.endMs;
            }
            r.entries.push(...added);
            r.nextMs=cursor;
            if(!r.entries.length)return {manifest:null,sequence:r.sequence,
                waitingForMs:r.nextMs,bufferedThroughMs:r.nextMs,segments:[]};
            const manifest=['#EXTM3U','#EXT-X-VERSION:3',
                '#EXT-X-TARGETDURATION:'+r.targetDurationSeconds,
                '#EXT-X-MEDIA-SEQUENCE:'+r.sequence,
                '#EXT-X-DISCONTINUITY-SEQUENCE:'+r.sequence,
                ...r.entries.flatMap((s,i)=>[...(i?['#EXT-X-DISCONTINUITY']:[]),
                    '#EXT-X-PROGRAM-DATE-TIME:'+new Date(s.startMs).toISOString(),
                    '#EXTINF:'+((s.endMs-s.startMs)/1000).toFixed(3)+',',s.id+'.ts']),
                ''].join('\n');
            return {manifest,sequence:r.sequence,waitingForMs:r.nextMs,
                bufferedThroughMs:r.nextMs,segments:r.entries.map(s=>this.#public(s))};
        });
    }

    // A caller may acknowledge only a segment already advertised to this
    // reader, never a raw timestamp. Retain at least two target durations of
    // consumed history and three target durations of total playlist coverage.
    acknowledgeLiveSegment(readerId,segmentId) {
        return this.#serial(async()=>{
            this.#check();
            const r=this.#reader(readerId), index=r.entries.findIndex(s=>s.id===segmentId);
            if(index<0||r.sequence+index<r.lastAcknowledged)throw failure('invalid_live_ack');
            r.lastAcknowledged=r.sequence+index;
            const targetMs=r.targetDurationSeconds*1000;
            const cutoff=Math.min(r.entries[index].endMs-2*targetMs,r.nextMs-3*targetMs);
            let count=0;
            while(count<index&&r.entries[count].endMs<=cutoff)count++;
            if(count){
                r.entries.splice(0,count);
                r.sequence+=count;
                r.floorMs=r.entries[0].startMs;
            }
            return {sequence:r.sequence,protectedFromMs:r.floorMs};
        });
    }

    async readLiveSegment(readerId,segmentId) {
        this.#check();
        const r=this.#reader(readerId);
        return this.#startRead(r.entries.find(e=>e.id===segmentId));
    }

    closeLiveReader(readerId) {
        return this.#serial(async()=>{
            this.#check();
            return this.#readers.delete(readerId);
        });
    }

    // Select complete, contiguous segments already consumed by this tile.
    // The last partial segment is excluded; never save unplayed future footage.
    recentRecordingRange(channelKey,positionMs,maxDurationMs) {
        return this.#serial(()=>{
            this.#check();
            if(!this.#channels.has(channelKey)||!time(positionMs)||!time(maxDurationMs)||
                maxDurationMs<1000||maxDurationMs>120000)throw failure('invalid_recording_range');
            const eligible=this.#ordered(channelKey).filter(s=>s.endMs<=positionMs&&s.startMs>=positionMs-maxDurationMs);
            const last=eligible.at(-1);
            if(!last||positionMs-last.endMs>10000)throw failure('recording_gap');
            let start=last.startMs;
            for(let i=eligible.length-2;i>=0;i--){
                if(eligible[i].endMs!==start)break;
                start=eligible[i].startMs;
            }
            return {startMs:start,endMs:last.endMs};
        });
    }

    // Trusted local clip planner. A subsequent read can still fail if its
    // receipt was evicted; the exporter must abort rather than skip media.
    recordingRange(channelKey,startMs,endMs) {
        return this.#serial(()=>{
            this.#check();
            if(!this.#channels.has(channelKey)||!time(startMs)||!time(endMs)||endMs<=startMs)
                throw failure('invalid_recording_range');
            const segments=this.#ordered(channelKey).filter(s=>s.startMs>=startMs&&s.endMs<=endMs);
            let cursor=startMs;
            for(const s of segments){if(s.startMs!==cursor)throw failure('recording_gap');cursor=s.endMs;}
            if(cursor!==endMs)throw failure('recording_gap');
            return segments.map(s=>this.#public(s));
        });
    }

    // Diagnostic finite HLS snapshot for an already committed contiguous range.
    // This is NOT the production sliding live playlist (stable sequence and
    // reader/eviction coordination are a separate integration requirement).
    snapshot(channelKey,startMs,endMs) {
        return this.#serial(async()=>{
            this.#check();
            if(!this.#channels.has(channelKey)||!time(startMs)||!time(endMs)||endMs<=startMs)
                throw failure('invalid_snapshot');
            const ordered=this.#ordered(channelKey).filter(s=>s.startMs>=startMs&&s.endMs<=endMs);
            let cursor=startMs;
            for(const s of ordered){if(s.startMs!==cursor)throw failure('snapshot_gap');await this.#verifiedBytes(s);cursor=s.endMs;}
            if(!ordered.length||cursor!==endMs)throw failure('snapshot_gap');
            const target=Math.ceil(Math.max(...ordered.map(s=>(s.endMs-s.startMs)/1000)));
            return ['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-PLAYLIST-TYPE:VOD',
                '#EXT-X-MEDIA-SEQUENCE:0','#EXT-X-TARGETDURATION:'+target,
                ...ordered.flatMap((s,i)=>[...(i?['#EXT-X-DISCONTINUITY']:[]),
                    '#EXT-X-PROGRAM-DATE-TIME:'+new Date(s.startMs).toISOString(),
                    '#EXTINF:'+((s.endMs-s.startMs)/1000).toFixed(3)+',',
                    s.id+'.ts']),
                '#EXT-X-ENDLIST',''].join('\n');
        });
    }

    close() {
        return this.#serial(async()=>{
            if(this.#closed)return;
            // Mark closed only after successful cleanup; permit cleanup retry.
            this.#closing=true;
            try{
                await Promise.allSettled([...this.#readTasks]);
                await fs.rm(this.#directory,{recursive:true,force:true,maxRetries:3,retryDelay:100});
                this.#closed=true;this.#segments.clear();this.#readers.clear();this.#bytes=0;
            }finally{this.#closing=false;}
        });
    }
}

module.exports={BurstSyncStore,createTsProbe};
