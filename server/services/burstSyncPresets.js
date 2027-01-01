'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHmac,randomUUID}=require('node:crypto');
const invalid=()=>Object.assign(new Error('Invalid preset'),{statusCode:400});
function normalizePreset(p){
    if(!p||!['pip','side-by-side'].includes(p.layout)||![0,1].includes(p.mainTile)||![0,1].includes(p.audioTile))throw invalid();
    return {layout:p.layout,mainTile:p.mainTile,audioTile:p.audioTile};
}
// One layout preference per authenticated account, independent of login session.
// Never persist channels, credentials, playback IDs, timestamps or provider URLs.
class BurstSyncPresets{
    #dir;#secret;#tail=Promise.resolve();
    constructor(root,secret){
        if(!path.isAbsolute(root)||Buffer.byteLength(secret)<32)throw invalid();
        this.#dir=path.join(root,'burstsync-presets');this.#secret=secret;
    }
    #file(owner){
        if(!['string','number'].includes(typeof owner)||!String(owner).length||String(owner).length>128)throw invalid();
        const key=createHmac('sha256',this.#secret).update(JSON.stringify(['burstsync-preset-v1',String(owner)])).digest('hex');
        return path.join(this.#dir,key+'.json');
    }
    async read(owner){
        const file=this.#file(owner);
        try{
            const stat=await fs.lstat(file);
            if(!stat.isFile()||stat.size>1024||stat.nlink!==1)throw invalid();
            return normalizePreset(JSON.parse(await fs.readFile(file,'utf8')));
        }catch(error){if(error.code==='ENOENT')return null;throw error;}
    }
    save(owner,value){
        const file=this.#file(owner),preset=normalizePreset(value);
        const work=this.#tail.then(async()=>{
            await fs.mkdir(this.#dir,{recursive:true,mode:0o700});
            const tmp=file+'.'+randomUUID()+'.tmp';
            try{
                const h=await fs.open(tmp,'wx',0o600);
                try{await h.writeFile(JSON.stringify(preset));await h.sync();}finally{await h.close();}
                await fs.rename(tmp,file);
            }finally{await fs.unlink(tmp).catch(()=>{});}
            return preset;
        });
        this.#tail=work.catch(()=>{});
        return work;
    }
}
module.exports={BurstSyncPresets,normalizePreset};
