'use strict';
class RecordingLibrary {
    constructor(player, button) {
        this.player = player;
        this.dialog = document.createElement('dialog');
        this.dialog.style.cssText = 'width:min(680px,90vw);max-height:85vh;overflow:auto;background:#17202c;color:#fff;border:1px solid #667;padding:24px;border-radius:12px';
        document.body.append(this.dialog);
        button.addEventListener('click', e => { e.stopPropagation(); this.open(); });
        this.dialog.addEventListener('close', () => clearInterval(this.timer));
    }
    async api(suffix = '', method = 'GET', body) {
        const response = await fetch(NodeCastUrl.resolve('/api/recordings' + suffix), {
            method, credentials:'same-origin', cache:'no-store',
            ...(body === undefined ? {} : {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
        });
        if (!response.ok) throw new Error('Recording request failed (' + response.status + ')');
        return response.json();
    }
    button(label, action) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label;
        b.style.cssText = 'margin:4px;padding:8px;cursor:pointer';
        b.addEventListener('click', async () => {
            b.disabled = true;
            try { await action(); } catch (error) { this.status.textContent = error.message; }
            finally { b.disabled = false; }
        });
        return b;
    }
    open() {
        if (this.dialog.open) return;
        this.dialog.replaceChildren();
        const heading = document.createElement('h2'); heading.textContent = 'Recordings';
        this.status = document.createElement('p'); this.status.setAttribute('role','status');
        this.disk = document.createElement('meter'); this.disk.min=0; this.disk.max=100; this.disk.low=5;
        this.disk.style.width='100%'; this.disk.setAttribute('aria-label','Recording disk space free');
        this.diskLabel = document.createElement('p');
        this.list = document.createElement('div');
        const duration = document.createElement('select');
        duration.setAttribute('aria-label','Recording duration');
        for (const minutes of [15,30,60,120,180,240]) {
            const o=document.createElement('option'); o.value=minutes; o.textContent=minutes+' minutes'; duration.append(o);
        }
        duration.value='60';
        this.dialog.append(heading,this.button('Close',()=>this.dialog.close()),this.disk,this.diskLabel,
            duration,this.button('Record current channel',async()=>{
                const c=this.player.currentChannel;
                if (!c || c.sourceId == null || c.streamId == null) throw new Error('Tune to a live channel first');
                await this.api('/start','POST',{sourceId:c.sourceId,itemId:c.streamId,title:c.name || c.title || 'Live TV',durationSeconds:Number(duration.value)*60});
                await this.refresh();
            }),this.button('Refresh',()=>this.refresh()),this.status,this.list);
        this.dialog.showModal();
        this.refresh().catch(e=>{this.status.textContent=e.message;});
        this.timer=setInterval(()=>{
            if (!this.list.contains(document.activeElement)) this.refresh().catch(()=>{});
        },5000);
    }
    async refresh() {
        const [rows,disk]=await Promise.all([this.api(),this.api('/storage')]);
        if (!this.dialog.open) return;
        this.disk.value=disk.availablePercent;
        this.diskLabel.textContent=disk.availablePercent.toFixed(1)+'% free · '+(disk.availableBytes/1073741824).toFixed(1)+' GiB available';
        this.list.replaceChildren();
        if (!rows.length) this.list.textContent='No saved recordings';
        for (const row of rows.sort((a,b)=>b.createdAt-a.createdAt)) {
            const item=document.createElement('section');
            item.style.cssText='border-top:1px solid #667;padding:12px 0';
            const title=document.createElement('strong');
            title.textContent=row.title+' — '+row.state+(row.protected?' · Protected':'');
            item.append(title);
            const base='/'+encodeURIComponent(row.id);
            if (row.state==='scheduled') item.append(this.button('Cancel schedule',async()=>{await this.api('/schedule'+base,'DELETE');await this.refresh();}));
            if (row.state==='recording') item.append(this.button('Stop',async()=>{await this.api(base+'/stop','POST');await this.refresh();}));
            if (row.state==='completed') {
                item.append(this.button(row.protected?'Unprotect':'Protect',async()=>{
                    await this.api(base+'/protection','PATCH',{protected:!row.protected});await this.refresh();
                }));
                const link=document.createElement('a');
                link.href=NodeCastUrl.resolve('/api/recordings'+base+'/media');
                link.textContent=' Open recording'; link.target='_blank'; link.rel='noopener';
                item.append(link);
            }
            this.list.append(item);
        }
    }
}
window.RecordingLibrary=RecordingLibrary;
