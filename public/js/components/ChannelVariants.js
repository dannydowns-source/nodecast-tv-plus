class ChannelVariants {
    static identity(name) {
        let base = String(name || '').trim();
        const tags = [];
        const prefix = /^(4K|UHD|FHD|HD|SD|RAW|HEVC|H\.?265|H\.?264|1080[PI]|720P|2160P|480[PI]|576[PI])\s*[-|:]\s*/i;
        let leading;
        while ((leading = base.match(prefix))) { tags.push(leading[1].toUpperCase()); base = base.slice(leading[0].length).trim(); }
        const suffix = /(?:\s+|\s*[-|]\s*|\s*\[|\s*\()(4K|UHD|FHD|HD|SD|RAW|HEVC|H\.?265|H\.?264|1080[PI]|720P|2160P|480[PI]|576[PI])(?:\]|\))?$/i;
        let match;
        while ((match = base.match(suffix))) {
            tags.push(match[1].toUpperCase());
            base = base.slice(0, match.index).trim();
        }
        return { base: base.toLowerCase().replace(/\s+/g,' '), tags: [...new Set(tags)].sort() };
    }
    static rules(storage = window.localStorage) {
        try { return JSON.parse(storage.getItem('nodecast.variantRules') || '{}') || {}; } catch { return {}; }
    }
    static recordId(c) { return JSON.stringify([String(c.sourceId), String(c.id)]); }
    static setRule(channel, target, storage = window.localStorage) {
        if (target && (String(channel.sourceId) !== String(target.sourceId) || String(channel.id) === String(target.id) || (channel.tvgId && target.tvgId && String(channel.tvgId) !== String(target.tvgId)))) return false;
        const rules = this.rules(storage);
        rules[this.recordId(channel)] = target ? {merge: this.baseKey(target)} : {separate:true};
        try { storage.setItem('nodecast.variantRules', JSON.stringify(rules)); return true; } catch { return false; }
    }
    static clearRule(channel, storage = window.localStorage) {
        const rules = this.rules(storage); delete rules[this.recordId(channel)];
        try { storage.setItem('nodecast.variantRules', JSON.stringify(rules)); } catch {}
    }
    static key(c, rules = this.rules()) {
        const rule = rules[this.recordId(c)];
        return rule?.separate ? this.recordId(c) : rule?.merge || this.baseKey(c);
    }
    static baseKey(c) {
        return JSON.stringify([String(c.sourceId), c.groupId || c.groupTitle || '', this.identity(c.name).base]);
    }
    static preferences(storage = window.localStorage) {
        try { return JSON.parse(storage.getItem('nodecast.channelVariants') || '{}') || {}; }
        catch { return {}; }
    }
    static remember(channel, storage = window.localStorage) {
        const prefs = this.preferences(storage);
        prefs[this.key(channel, this.rules(storage))] = String(channel.id);
        try { storage.setItem('nodecast.channelVariants', JSON.stringify(prefs)); } catch {}
    }
    static manage(channel, catalogue, onSave) {
        const dialog = document.createElement('dialog');
        dialog.className = 'vod-versions-dialog';
        const heading = document.createElement('h3'); heading.textContent = 'Manage channel grouping: ' + channel.name;
        const select = document.createElement('select');
        select.add(new Option('Choose channel to merge with', ''));
        const candidates = catalogue.filter(c => String(c.sourceId) === String(channel.sourceId) && String(c.id) !== String(channel.id) && (!c.tvgId || !channel.tvgId || c.tvgId === channel.tvgId));
        candidates.forEach((c,i)=>select.add(new Option(c.name, String(i))));
        const button = (label, action) => { const b=document.createElement('button'); b.textContent=label; b.onclick=action; return b; };
        const finish = () => { dialog.close(); onSave(); };
        dialog.append(heading, select, button('Merge',()=>{if(select.value!=='' && this.setRule(channel,candidates[Number(select.value)])) finish();}), button('Keep separate',()=>{if(this.setRule(channel,null)) finish();}), button('Restore automatic grouping',()=>{this.clearRule(channel);finish();}), button('Cancel',()=>dialog.close()));
        dialog.addEventListener('close',()=>dialog.remove(),{once:true});
        document.body.append(dialog); dialog.showModal();
    }
    static alternatives(channel, catalogue, attempted = new Set()) {
        const group = this.group(catalogue.map(sourceChannel => ({sourceChannel})), {})
            .find(row => row.variants?.some(c => String(c.id) === String(channel.id) && String(c.sourceId) === String(channel.sourceId)));
        return (group?.variants || []).filter(c => String(c.id) !== String(channel.id) && !attempted.has(String(c.id)));
    }
    static sharedEpg(channel, catalogue, lookup) {
        const own = lookup(channel);
        if (own && String(own.description || '').trim()) return own;
        for (const variant of this.alternatives(channel, catalogue)) {
            const candidate = lookup(variant);
            if (candidate && !own) return candidate;
            if (candidate && (String(candidate.title) === String(own.title) && +new Date(candidate.start) === +new Date(own.start) && +new Date(candidate.stop) === +new Date(own.stop)) && String(candidate.description || '').trim()) return candidate;
        }
        return own;
    }
    static group(rows, preferences = this.preferences(), rules = this.rules()) {
        const buckets = new Map();
        for (const row of rows) {
            const c = row.sourceChannel;
            const identity = this.identity(c.name);
            const key = this.key(c, rules);
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push({ row, identity });
        }
        const representatives = new Map();
        const omitted = new Set();
        for (const items of buckets.values()) {
            const manual = items.some(x=>rules[this.recordId(x.row.sourceChannel)]?.merge);
            if (items.length < 2 || !items[0].identity.base || (!manual && !items.some(x=>x.identity.tags.length))) continue;
            const signatures = new Set(items.map(x=>x.identity.tags.join('|')));
            if (!manual && signatures.size !== items.length) continue;
            const providerIds = new Set(items.map(x=>x.row.sourceChannel.tvgId).filter(Boolean).map(String));
            const matchedIds = new Set(items.map(x=>x.row.epgChannel?.id).filter(Boolean).map(String));
            if (providerIds.size > 1 || matchedIds.size > 1) continue;
            const preferred = preferences[this.key(items[0].row.sourceChannel, rules)];
            const primary = items.find(x=>String(x.row.sourceChannel.id) === preferred) || items.find(x=>!x.identity.tags.length) || items[0];
            representatives.set(primary.row, {...primary.row, variants: items.map(x=>x.row.sourceChannel)});
            for (const x of items) if (x !== primary) omitted.add(x.row);
        }
        return rows.filter(row=>!omitted.has(row)).map(row=>representatives.get(row)||row);
    }
}
window.ChannelVariants = ChannelVariants;
