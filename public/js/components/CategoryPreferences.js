class CategoryPreferences {
    constructor(kind, storage = localStorage) {
        this.storage = storage;
        this.key = 'nodecast.categoryPreferences.' + kind;
        this.kind = kind;
        this.read();
    }
    read() {
        try { this.entries = JSON.parse(this.storage.getItem(this.key) || '{}') || {}; }
        catch { this.entries = {}; }
    }
    id(c) { return String(c.sourceId) + ':' + String(c.category_id); }
    apply(categories, hidden) {
        this.read();
        return categories.map((c, index) => {
            const p = this.entries[this.id(c)] || {};
            if (p.hidden) hidden.add(this.id(c));
            return { ...c, category_name: p.name || c.category_name, order: Number.isFinite(p.order) ? p.order : 1000000 + index };
        }).sort((a,b) => a.order-b.order).filter(c => !hidden.has(this.id(c)));
    }
    open(categories, sources, onSave) {
        this.read();
        const draft = JSON.parse(JSON.stringify(this.entries));
        const rows = categories.map(c => ({ ...c, id: this.id(c) })).sort((a,b) => (draft[a.id]?.order ?? 1000000)-(draft[b.id]?.order ?? 1000000));
        const dialog = document.createElement('dialog');
        dialog.style.cssText = 'width:min(720px,90vw);max-height:85vh;overflow:auto;background:#1b1b29;color:#eee;border:1px solid #555;border-radius:12px;padding:20px';
        const heading = document.createElement('h2');
        heading.textContent = 'Manage ' + this.kind + ' categories';
        const hint = document.createElement('p');
        hint.textContent = 'Rename, hide or reorder categories on this browser. Provider categories and existing content restrictions are unchanged.';
        const list = document.createElement('div');
        const button = (label, fn) => { const b = document.createElement('button'); b.type='button'; b.className='btn btn-secondary'; b.textContent=label; b.onclick=fn; return b; };
        const render = () => {
            list.replaceChildren();
            rows.forEach((c,i) => {
                const p = draft[c.id] ||= {};
                const row = document.createElement('div');
                row.style.cssText='display:flex;gap:8px;align-items:center;margin:8px 0';
                const label = document.createElement('label');
                const check = document.createElement('input'); check.type='checkbox'; check.checked=!p.hidden;
                check.onchange=()=>{p.hidden=!check.checked;};
                label.append(check, ' Show');
                const name = document.createElement('input'); name.className='form-input'; name.style.flex='1'; name.value=p.name||c.category_name;
                name.setAttribute('aria-label','Rename '+c.category_name);
                name.oninput=()=>{p.name=name.value.trim();};
                const source = document.createElement('small'); source.textContent=sources.find(s=>String(s.id)===String(c.sourceId))?.name||String(c.sourceId);
                const move = delta => { const j=i+delta; if(j<0||j>=rows.length)return; [rows[i],rows[j]]=[rows[j],rows[i]]; render(); };
                const up=button('↑',()=>move(-1)), down=button('↓',()=>move(1)); up.disabled=i===0; down.disabled=i===rows.length-1;
                row.append(label,name,source,up,down); list.append(row);
            });
        };
        const save = button('Save', async () => {
            rows.forEach((c,i)=>{draft[c.id].order=i;});
            try { this.storage.setItem(this.key,JSON.stringify(draft)); }
            catch { hint.textContent='Unable to save preferences in this browser.'; return; }
            dialog.close(); await onSave();
        });
        dialog.append(heading,hint,list,save,button('Cancel',()=>dialog.close()));
        dialog.addEventListener('close',()=>dialog.remove(),{once:true});
        document.body.append(dialog); render(); dialog.showModal();
    }
}
window.CategoryPreferences = CategoryPreferences;
