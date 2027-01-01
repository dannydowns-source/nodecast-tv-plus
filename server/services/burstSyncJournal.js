'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const key=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const time=v=>Number.isSafeInteger(v)&&v>=0;
const fail=code=>Object.assign(new Error(code),{code});
function valid(record){
    return record?.version===1&&key(record.accountKey)&&uuid(record.journalId)&&time(record.createdAt)&&
        Object.keys(record).length===4;
}
function same(a,b){return valid(a)&&valid(b)&&a.accountKey===b.accountKey&&a.journalId===b.journalId&&a.createdAt===b.createdAt;}

/**
 * Application-owned crash marker. Exclusive creation precedes provider media,
 * and clearing follows verified release. Contains only opaque account digest
 * and journal ID, never provider credentials, URLs, or session secrets.
 * Directory sync is required on POSIX; Windows lacks portable directory fsync,
 * so Windows power-loss durability remains an explicit physical test gate.
 */
class BurstSyncJournal {
    #directory;
    #file;
    constructor(directory){
        if(!path.isAbsolute(directory||''))throw fail('invalid_journal_path');
        this.#directory=directory;this.#file=path.join(directory,'burstsync-active.json');
    }
    async #syncDirectory(){
        if(process.platform==='win32')return;
        const handle=await fs.open(this.#directory,'r');
        try{await handle.sync();}finally{await handle.close();}
    }
    async read(){
        let stat;
        try{stat=await fs.lstat(this.#file);}catch(error){if(error.code==='ENOENT')return null;throw error;}
        if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size<1||stat.size>4096)
            throw fail('invalid_crash_marker');
        let record;
        try{record=JSON.parse(await fs.readFile(this.#file,'utf8'));}catch{throw fail('invalid_crash_marker');}
        if(!valid(record))throw fail('invalid_crash_marker');
        return record;
    }
    async create(accountKey,now=Date.now()){
        if(!key(accountKey)||!time(now))throw fail('invalid_crash_marker');
        await fs.mkdir(this.#directory,{recursive:true,mode:0o700});
        const record={version:1,accountKey,journalId:randomUUID(),createdAt:now};
        const handle=await fs.open(this.#file,'wx',0o600);
        try{await handle.writeFile(JSON.stringify(record));await handle.sync();}
        finally{await handle.close();}
        await this.#syncDirectory();
        return record;
    }
    async clear(record){
        const current=await this.read();
        if(!same(current,record))throw fail('crash_marker_mismatch');
        await fs.unlink(this.#file);
        await this.#syncDirectory();
    }
}
module.exports={BurstSyncJournal};
