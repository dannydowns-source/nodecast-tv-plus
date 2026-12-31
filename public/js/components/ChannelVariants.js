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
    static qualityModes = ['automatic', 'highest', 'hd', 'efficient', 'sd'];
    static qualityPreference(storage = window.localStorage) {
        try {
            const value = storage.getItem('nodecast.channelQuality');
            return this.qualityModes.includes(value) ? value : 'automatic';
        } catch { return 'automatic'; }
    }
    static setQualityPreference(value, storage = window.localStorage) {
        if (!this.qualityModes.includes(value)) return false;
        try { storage.setItem('nodecast.channelQuality', value); return true; } catch { return false; }
    }
    static qualityRank(channel, mode) {
        const tags = this.identity(channel.name).tags;
        const has = re => tags.some(t=>re.test(t));
        const resolution = has(/^(4K|UHD|2160P)$/) ? 4 : has(/^(FHD|1080[PI])$/) ? 3 : has(/^(HD|720P)$/) ? 2 : has(/^(SD|480[PI]|576[PI])$/) ? 1 : 0;
        const efficient = has(/^(HEVC|H\.?265)$/);
        if (mode === 'highest') return resolution;
        if (mode === 'hd') return ({2:4,3:3,1:2,4:1,0:0})[resolution];
        if (mode === 'sd') return ({1:4,2:3,3:2,4:1,0:0})[resolution];
        if (mode === 'efficient') return (efficient ? 10 : 0) + ({2:4,3:3,1:2,4:1,0:0})[resolution];
        return tags.length ? 0 : 1;
    }
    static remember(channel, storage = window.localStorage) {
        const prefs = this.preferences(storage);
        prefs[this.key(channel, this.rules(storage))] = String(channel.id);
        try { storage.setItem('nodecast.channelVariants', JSON.stringify(prefs)); } catch {}
    }
    static forgetPreference(channel, storage = window.localStorage) {
        const prefs = this.preferences(storage);
        delete prefs[this.key(channel, this.rules(storage))];
        try { storage.setItem('nodecast.channelVariants', JSON.stringify(prefs)); return true; } catch { return false; }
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
        const quality = document.createElement('select');
        quality.setAttribute('aria-label', 'Default channel quality');
        const labels = ['Automatic (existing default)', 'Highest resolution', 'Prefer HD', 'Prefer HEVC / efficient', 'Prefer SD'];
        this.qualityModes.forEach((mode,i)=>quality.add(new Option(labels[i],mode)));
        quality.value = this.qualityPreference();
        const qualityLabel = document.createElement('label');
        qualityLabel.textContent = 'Default channel quality (manual choices take priority)';
        qualityLabel.append(quality);
        dialog.append(qualityLabel,button('Save default quality',()=>{if(this.setQualityPreference(quality.value)) finish();}));
        dialog.append(heading, select, button('Merge',()=>{if(select.value!=='' && this.setRule(channel,candidates[Number(select.value)])) finish();}), button('Keep separate',()=>{if(this.setRule(channel,null)) finish();}), button('Restore automatic grouping',()=>{this.clearRule(channel);finish();}), button('Use default quality for this channel',()=>{if(this.forgetPreference(channel)) finish();}), button('Cancel',()=>dialog.close()));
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
    static group(rows, preferences = this.preferences(), rules = this.rules(), quality = this.qualityPreference()) {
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
            const ranked = [...items].sort((a,b)=>this.qualityRank(b.row.sourceChannel,quality)-this.qualityRank(a.row.sourceChannel,quality));
            const primary = items.find(x=>String(x.row.sourceChannel.id) === preferred) || ranked[0];
            const epgChannel = primary.row.epgChannel || items.find(x=>x.row.epgChannel)?.row.epgChannel;
            representatives.set(primary.row, {...primary.row, epgChannel, variants: ranked.map(x=>x.row.sourceChannel)});
            for (const x of items) if (x !== primary) omitted.add(x.row);
        }
        return rows.filter(row=>!omitted.has(row)).map(row=>representatives.get(row)||row);
    }
}
window.ChannelVariants = ChannelVariants;
