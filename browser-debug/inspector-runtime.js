// Loaded only through the extension's frame injection (inspector-frames.cjs wraps it as a CommonJS module).
(function (factory) { module.exports = factory; })(function createRuntimeInspector({ cc, scan, safeText, sessionId, document, window }) {
    const { UITransform, Canvas, Asset, Node, Component, Vec2, Vec3, js, isValid } = cc;
    let lastMove=0, pageHovered='';
    let selected = '', candidates = [], picking = false, linked = false, running = false, timer, overlay, outline, hoverOutline, hovered = "", picks = 0;
    const history = [];
    let reads = new WeakMap();
    // The host scan stays authoritative; the index only spares a rescan between
    // two snapshots and every hit is re-validated through isValid.
    let byId = new Map();
    const valid = node => node && isValid(node, true);
    function scanIndexed() { const result = scan(); byId = new Map(result.nodes.map(item => [item.node.uuid, item])); return result; }
    function peek(uuid) { const item = uuid ? byId.get(uuid) : undefined; return item && valid(item.node) ? item.node : null; }
    function lookup(uuid) { const node = peek(uuid); if (node) return node; scanIndexed(); return peek(uuid); }
    const componentIds = new WeakMap(); let nextComponentId = 0;
    const componentId = component => { if(!componentIds.has(component))componentIds.set(component, String(++nextComponentId));return componentIds.get(component); };
    let valueBudget = 2000;
    const path = node => { const names = []; for (let p = node; p; p = p.parent) names.unshift(p.name); return safeText(names.join('/')); };
    const check = session => { if (session !== sessionId) throw Error('The preview reloaded. Select the node again.'); };
    function source(asset) {
        return asset instanceof Asset && valid(asset) ? { uuid: asset.uuid || '', name: safeText(asset.name || ''), type: js.getClassName(asset) } : null;
    }
    const scriptId=/^(?:[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{2}[A-Za-z0-9+/]{20})$/i;
    const projectScripts=node=>node.components.filter(valid).map(component=>({type:js.getClassName(component),script:js.getClassId(component,false)||''})).filter(item=>scriptId.test(item.script)||!String(item.type).startsWith('cc.'));
    // The tree row icon follows the most specific built-in component, as Creator's hierarchy does.
    const kinds=[['cc.Canvas','canvas'],['cc.Camera','camera'],['cc.Button','button'],['cc.ScrollView','scroll'],['cc.EditBox','edit'],['cc.Toggle','toggle'],['cc.ProgressBar','progress'],['cc.Slider','slider'],['cc.Layout','layout'],['cc.Mask','mask'],['cc.Label','label'],['cc.RichText','label'],['cc.Sprite','sprite'],['cc.Widget','widget'],['cc.Animation','animation'],['cc.AudioSource','audio'],['cc.ParticleSystem2D','particle'],['cc.MeshRenderer','mesh'],['cc.Light','light']];
    function kindOf(node) {
        const names=new Set(node.components.filter(valid).map(component=>js.getClassName(component)));
        for(const [type,kind] of kinds)if(names.has(type))return kind;
        return 'node';
    }
    const hideFlag = cc.CCObject?.Flags?.HideInHierarchy || 0;
    const hiddenSelf = node => !!hideFlag && ((node._objFlags || 0) & hideFlag) !== 0;
    function info(node, depth) {
        return { uuid: node.uuid, parent: node.parent?.uuid || '', name: safeText(node.name), path: path(node), depth,
            active: node.active, activeInHierarchy: node.activeInHierarchy, isPrefab: !!node.prefab?.asset, childCount: node.children?.length || 0,
            kind: kindOf(node), scripts: projectScripts(node).length > 0 };
    }
    const is = (value, type) => !!type && value instanceof type;
    // Value types Creator's inspector edits as number groups; Quat and Mat4 are shown but not edited.
    const numberKeys = value => is(value,cc.Color)?['r','g','b','a']:is(value,cc.Rect)?['x','y','width','height']:is(value,cc.Size)?['width','height']:is(value,cc.Vec4)||is(value,cc.Quat)?['x','y','z','w']:is(value,Vec3)?['x','y','z']:is(value,Vec2)?['x','y']:null;
    function valueInfo(value, depth = 0) {
        if (--valueBudget < 0) return '[读取预算已用尽]';
        if (value == null || typeof value === 'boolean') return value;
        if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
        if (typeof value === 'string') return safeText(value);
        if (typeof value !== 'object') return '['+typeof value+']';
        if (value instanceof Asset) return { kind: 'asset', ...source(value) };
        if (value instanceof Node) return { kind: 'node', uuid: valid(value) ? value.uuid : '', name: safeText(value.name || '') };
        if (value instanceof Component) return { kind: 'component', uuid: valid(value.node) ? value.node.uuid : '', name: js.getClassName(value) };
        const keys=numberKeys(value);if(keys)return Object.fromEntries(keys.map(k=>[k,Number.isFinite(value[k])?value[k]:String(value[k])]));
        if (is(value,cc.Mat4)) return { kind:'mat4', m:Array.from({length:16},(_,i)=>{const v=value['m'+String(i).padStart(2,'0')];return Number.isFinite(v)?Math.round(v*1e4)/1e4:v;}) };
        if (depth >= 2) return '[对象]';
        if (Array.isArray(value)) return { kind: 'array', count: value.length, items: value.slice(0, 16).map(v => valueInfo(v, depth + 1)) };
        // Small records (an EventHandler, a plain config object) are shown one level deep from own data fields only.
        // A Proxy or exotic host object may throw from its traps; it then stays folded instead of failing the snapshot.
        try{const own=Object.keys(value).filter(k=>!k.startsWith('__')&&!sensitive(k));
        if(own.length && own.length<=8){const out={};for(const k of own){const d=Object.getOwnPropertyDescriptor(value,k);if(d&&Object.hasOwn(d,'value')&&typeof d.value!=='function')out[k]=valueInfo(d.value,depth+1);}return out;}}catch{}
        return '[对象：未展开]';
    }
    const sensitive = key => /password|token|authorization|cookie|secret|email|account|phone/i.test(key);
    // A password EditBox's text never leaves the page: string/_string of the box and of the Label it renders
    // into report only the length, as locate does. Field names alone cannot tell, so the box's flag decides.
    const masked = text => '[password hidden, length '+String(text??'').length+']';
    const passwordBox = edit => !!edit && !!cc.EditBox?.InputFlag && edit instanceof cc.EditBox && edit.inputFlag===cc.EditBox.InputFlag.PASSWORD;
    function secret(component,key,node=component?.node) {
        if(key!=='string' && key!=='_string' || !cc.EditBox || !component)return false;
        if(component instanceof cc.EditBox)return passwordBox(component);
        for(let p=node,depth=0;p && depth<16;p=p.parent,depth++)if((p.components||[]).some(edit=>passwordBox(edit) && edit.textLabel===component))return true;
        return false;
    }
    // Turning a password box into a plain one would let the next read return the plaintext.
    const flagLocked = (component,key) => /^_?inputFlag$/.test(key) && passwordBox(component);
    function descriptor(object, key) {
        for (let p=object, depth=0;p && depth<12;p=Object.getPrototypeOf(p),depth++) {
            const value=Object.getOwnPropertyDescriptor(p,key);if(value)return value;
        }
    }
    function fieldsOf(component, all=false) {
        const serialized = component.constructor.__props__ || [];
        const names = [...new Set([...serialized,...Object.keys(component)])];
        return names.filter(key => key!=='node' && key!=='__proto__' && key!=='constructor' && !key.startsWith('__') && !sensitive(key)
            && (all || !key.startsWith('_') || serialized.includes(key))).slice(0,all?200:80);
    }
    const attrOf = (component,key) => { try { return (cc.CCClass || cc.Class)?.Attr?.attr(component.constructor,key) || {}; } catch { return {}; } };
    // Shown in the component header or never in Creator's inspector; render material plumbing is noise at runtime.
    const quiet = new Set(['name','uuid','enabled','enabledInHierarchy','_name','_objFlags','_enabled','_id','sharedMaterials','sharedMaterial','materials','material','_materials','_customMaterial','_srcBlendFactor','_dstBlendFactor','srcBlendFactor','dstBlendFactor','_visFlags']);
    // What Creator's 属性检查器 lists, in __props__ order: visible decorated properties, a public accessor in place of
    // its serialized backing field, and public runtime fields of project scripts. fieldsOf(component,true) keeps everything.
    function inspectorFields(component) {
        const serialized = component.constructor.__props__ || [], out = [];
        const shown = (key,attrs) => { const v=attrs.visible; if(typeof v==='function'){try{return v.call(component)!==false;}catch{return true;}} return v===undefined ? !key.startsWith('_') : v!==false; };
        for (const key of [...new Set([...serialized,...Object.keys(component)])]) {
            if (key==='node' || key==='__proto__' || key==='constructor' || key.startsWith('__') || quiet.has(key) || sensitive(key)) continue;
            if (key.startsWith('_')) {
                if (!serialized.includes(key)) continue;
                const open=key.slice(1),d=open && !quiet.has(open) && !sensitive(open) ? descriptor(component,open) : null;
                // A backing field stands for its public accessor, which Creator lists instead.
                if (d && (d.get || Object.hasOwn(d,'value') && typeof d.value!=='function')) { if(!serialized.includes(open))out.push(open); continue; }
                if (attrOf(component,key).visible!==true) continue;
            } else if (serialized.includes(key) && !shown(key,attrOf(component,key))) continue;
            out.push(key);
        }
        return [...new Set(out)].slice(0,80);
    }
    // The nearest cc.ScrollView (PageView included) at or above a node, with its content offset, so a
    // scroll or drag can be checked by comparing the offset before and after.
    function scrollInfo(node) {
        if(!cc.ScrollView)return null;
        for(let p=node,depth=0;p&&depth<32;p=p.parent,depth++){
            const view=typeof p.getComponent==='function'?p.getComponent(cc.ScrollView):null;
            if(!view)continue;
            const read=name=>{try{const value=typeof view[name]==='function'?view[name]():null;return value?{x:Math.round(value.x*100)/100,y:Math.round(value.y*100)/100}:null;}catch{return null;}};
            let page=null;
            if(cc.PageView&&view instanceof cc.PageView)try{page=view.getCurrentPageIndex();}catch{page=null;}
            return {uuid:p.uuid,path:path(p),type:js.getClassName(view),offset:read('getScrollOffset'),maxOffset:read('getMaxScrollOffset'),
                horizontal:!!view.horizontal,vertical:!!view.vertical,enabled:view.enabledInHierarchy!==false,...(page===null?{}:{page})};
        }
        return null;
    }
    function editable(value) {
        return ['boolean','string'].includes(typeof value) || typeof value==='number' && Number.isFinite(value)
            || !!numberKeys(value) && !is(value,cc.Quat);
    }
    // Engine getters over serialized data are side-effect free, so the panel reads them like Creator does;
    // project script accessors still wait for an explicit read.
    const liveAccessor = (component,key) => { if(!String(js.getClassName(component)).startsWith('cc.'))return false; const serialized=component.constructor.__props__||[]; return serialized.includes(key)||serialized.includes('_'+key); };
    const label = text => typeof text==='string' && text && !text.startsWith('i18n:') ? safeText(text) : undefined;
    function fieldInfo(component,key,node,live=false) {
        const d=descriptor(component,key);if(!d || typeof d.value==='function')return null;
        const attrs=attrOf(component,key),hidden=secret(component,key,node),locked=hidden || flagLocked(component,key);
        const extra=live?{...(label(attrs.displayName)?{label:label(attrs.displayName)}:{}),...(label(attrs.tooltip)?{tooltip:label(attrs.tooltip)}:{})}:{};
        if(!Object.hasOwn(d,'value') && live && liveAccessor(component,key)){
            let raw,ok=true;try{raw=component[key];}catch{ok=false;}
            if(ok && typeof raw!=='function')return {name:key,accessor:true,live:true,...extra,editable:!locked && !!d.set && editable(raw) && attrs.readonly!==true,value:hidden?masked(raw):valueInfo(raw),enumList:attrs.enumList};
        }
        // A read cached before the box became a password box is masked too.
        if(!Object.hasOwn(d,'value')){const cached=reads.get(component)?.get(key);return cached?{name:key,accessor:true,...extra,editable:!locked && !!d.set && editable(cached.raw) && attrs.readonly!==true,value:hidden?masked(cached.raw):cached.value,enumList:attrs.enumList}:{name:key,getter:true,...extra,editable:false,value:'[访问器：点击读取]',enumList:attrs.enumList};}
        return {name:key,...extra,value:hidden?masked(d.value):valueInfo(d.value),editable:!locked && !key.startsWith('_') && !!d.writable && editable(d.value) && attrs.readonly!==true,enumList:attrs.enumList};
    }
    // Direct asset references of a node's components, read from plain data fields only (no accessors).
    function assetsOf(components) {
        const seen=new Map();
        for(const component of components){
            for(const key of fieldsOf(component,false)){
                const d=descriptor(component,key);if(!d||!Object.hasOwn(d,'value'))continue;
                for(const value of Array.isArray(d.value)?d.value.slice(0,16):[d.value]){
                    const asset=source(value);if(!asset||!asset.uuid||seen.has(asset.uuid))continue;
                    seen.set(asset.uuid,asset);if(seen.size>=40)return [...seen.values()];
                }
            }
        }
        return [...seen.values()];
    }
    // The nearest ancestor carrying project scripts is the view that owns a plain child node.
    function ownerOf(node) {
        for(let parent=node.parent,depth=0;parent&&depth<64;parent=parent.parent,depth++){
            const scripts=projectScripts(parent);
            if(scripts.length)return {uuid:parent.uuid,name:safeText(parent.name),path:path(parent),components:scripts.slice(0,8)};
        }
        return null;
    }
    // panel: the docked 运行时属性 view, which lists Creator's fields unless all is on and reads engine accessors.
    function details(node,all=false,expanded=null,panel=false) {
        valueBudget = 2000;
        const live=node.components.filter(valid).slice(0,40);
        const components = live.map(component => {
            const names=expanded && !expanded.has(componentId(component)) ? [] : panel && !all ? inspectorFields(component) : fieldsOf(component,all);
            return { id:componentId(component), type:js.getClassName(component), script:js.getClassId(component,false)||'',
                enabled:component.enabled,enabledInHierarchy:component.enabledInHierarchy,
                fields:names.map(key=>fieldInfo(component,key,node,panel)).filter(Boolean),fieldsLimited:names.length>=(all?200:80) };
        });
        const prefab=source(node.prefab?.asset);
        return {...info(node),position:valueInfo(node.position),scale:valueInfo(node.scale),rotation:valueInfo(node.eulerAngles),
            prefab,prefabFileId:node.prefab?.fileId||'',assets:assetsOf(live),owner:ownerOf(node),components,componentsLimited:node.components.length>40};
    }
    function target(uuid,id) {
        const node=lookup(uuid);
        if(!node)throw Error('The node was destroyed. Select it again.');
        if(!id)return node;
        const component=node.components.find(c=>valid(c) && componentId(c)===id);
        if(!component)throw Error('The component was removed. Select it again.');return component;
    }
    function readField(object,key,id) {
        if(!id){if(!['name','active','position','scale','rotation'].includes(key))throw Error('Unsupported node property');return key==='rotation'?object.eulerAngles:object[key];}
        if(key!=='enabled' && !fieldsOf(object,true).includes(key))throw Error('The field is not accessible');
        const d=descriptor(object,key);if(!d)throw Error('The property was removed');
        return object[key];
    }
    function assign(object,key,value,id) {
        const old=readField(object,key,id);
        if(typeof old==='number'){if(typeof value!=='number'||!Number.isFinite(value))throw Error('Enter a finite number');}
        else if(typeof old==='string'){if(typeof value!=='string'||value.length>4096)throw Error('The text is invalid or too long');}
        else if(typeof old==='boolean'){if(typeof value!=='boolean')throw Error('Enter a boolean');}
        else if(numberKeys(old) && !is(old,cc.Quat)){
            const keys=numberKeys(old);
            if(!value || keys.some(k=>typeof value[k]!=='number'||!Number.isFinite(value[k])))throw Error('Invalid vector or color values');
            if(keys[0]==='r' && keys.some(k=>value[k]<0||value[k]>255))throw Error('颜色范围为 0–255');
            if(keys.includes('width') && (value.width<0||value.height<0))throw Error('宽高不能为负数');
            const copy=old.clone();for(const k of keys)copy[k]=value[k];value=copy;
        } else throw Error('此类型暂不能直接编辑，请在 DevTools 中操作');
        if(!id && ['position','rotation','scale'].includes(key))object[{position:'setPosition',rotation:'setRotationFromEuler',scale:'setScale'}[key]](value);
        else {
            if(id && key.startsWith('_'))throw Error('内部字段仅供查看，请修改对应公开属性');
            const d=descriptor(object,key);if(d && !d.writable && !d.set)throw Error('只读属性');
            if(id && (cc.CCClass || cc.Class)?.Attr?.attr(object.constructor,key)?.readonly)throw Error('只读属性');
            object[key]=value;
        }
    }
    function edit(request,session) {
        check(session);valueBudget=2000;const {uuid,id='',field,value,expected}=request;
        // The conflict check and undo would need the plaintext, so masked text is not editable here.
        const object=target(uuid,id);if(secret(object,field,lookup(uuid)))throw Error('A password box cannot be edited in the inspector');
        if(flagLocked(object,field))throw Error('The input type of a password box cannot be changed in the inspector');
        const before=valueInfo(readField(object,field,id));
        if(JSON.stringify(before)!==JSON.stringify(expected))throw Error('The game changed the property. Refresh and try again.');
        assign(object,field,value,id);
        const after=valueInfo(readField(object,field,id));if(reads.has(object))reads.get(object).delete(field);history.push({uuid,id,field,before,after});if(history.length>50)history.shift();return true;
    }
    function canvasInfo() {
        const element = document.querySelector('#GameCanvas');
        if (!element || !element.width || !element.height) return null;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 ? { element, rect } : null;
    }
    function bounds(node) {
        const transform = node.getComponent(UITransform), c = canvasInfo();
        if (!transform || !c || !node.activeInHierarchy) return null;
        const camera = cc.director?.root?.batcher2D?.getFirstRenderCamera(node);
        if (!camera || !(camera.visibility & node.layer)) return null;
        const x = -transform.anchorX * transform.width, y = -transform.anchorY * transform.height;
        const corners = [[x,y],[x+transform.width,y],[x+transform.width,y+transform.height],[x,y+transform.height]].map(([px,py]) => {
            const world = transform.convertToWorldSpaceAR(new Vec3(px,py,0));
            const point = camera.worldToScreen(new Vec3(), world);
            return { x: c.rect.left + point.x / c.element.width * c.rect.width, y: c.rect.top + (1 - point.y / c.element.height) * c.rect.height };
        });
        return { left: Math.min(...corners.map(p=>p.x)), top: Math.min(...corners.map(p=>p.y)),
            right: Math.max(...corners.map(p=>p.x)), bottom: Math.max(...corners.map(p=>p.y)) };
    }
    // locate uses this frame's CSS viewport. Screenshots use the whole webview, including any frame borders.
    function screenshotSpace(rect) {
        if (!rect) return null;
        let win = window, {left, top, right, bottom} = rect;
        let visible = {left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight};
        try {
            while (win !== win.top) {
                const frame = win.frameElement;
                if (!frame || !frame.offsetWidth || !frame.offsetHeight) return null;
                if (typeof frame.getBoxQuads === 'function') {
                    const quad = frame.getBoxQuads()[0];
                    if (quad && (Math.abs(quad.p2.y - quad.p1.y) > .01 || Math.abs(quad.p4.x - quad.p1.x) > .01 || quad.p2.x <= quad.p1.x || quad.p4.y <= quad.p1.y)) return null;
                }
                const box = frame.getBoundingClientRect(), sx = box.width / frame.offsetWidth, sy = box.height / frame.offsetHeight;
                const x = box.left + frame.clientLeft * sx, y = box.top + frame.clientTop * sy;
                left = x + left * sx; right = x + right * sx; top = y + top * sy; bottom = y + bottom * sy;
                win = win.parent;
                visible = {left: Math.max(0, x + visible.left * sx), top: Math.max(0, y + visible.top * sy),
                    right: Math.min(win.innerWidth, x + visible.right * sx), bottom: Math.min(win.innerHeight, y + visible.bottom * sy)};
            }
            return {left, top, right, bottom, visible, width: win.innerWidth, height: win.innerHeight};
        } catch { return null; }
    }
    function draw() {
        if (!running) return;
        const c = canvasInfo();
        if (overlay) {
            overlay.style.display = picking && c ? 'block' : 'none';
            if (c) Object.assign(overlay.style,{ left:c.rect.left+'px',top:c.rect.top+'px',width:c.rect.width+'px',height:c.rect.height+'px' });
        }
        for (const [id, marker, prefix] of [[selected,outline,'Selected'],[hovered!==selected?hovered:'',hoverOutline,'Hover']]) {
            // Outside pick mode the game stays clean: tree selection only refreshes the panels.
            const node = picking ? peek(id) : null;
            const rect = node ? bounds(node) : null;
            marker.style.display = rect ? 'block' : 'none';
            if (rect) {
                Object.assign(marker.style,{left:rect.left+'px',top:rect.top+'px',width:Math.max(2,rect.right-rect.left)+'px',height:Math.max(2,rect.bottom-rect.top)+'px'});
                marker.children[0].textContent = `${prefix}: ${safeText(node.name)} · ${Math.round(rect.right-rect.left)} × ${Math.round(rect.bottom-rect.top)}`;
                Object.assign(marker.children[0].style,{position:'fixed',left:Math.max(0,c.rect.left,Math.min(rect.left,Math.min(c.rect.right,window.innerWidth)-220))+'px',top:Math.max(0,c.rect.top,Math.min(rect.top-24,Math.min(c.rect.bottom,window.innerHeight)-24))+'px'});
            }
        }
    }
    function hitAt(x,y,nodes) {
        const c = canvasInfo(); if (!c) return [];
        const point = new Vec2((x-c.rect.left)*c.element.width/c.rect.width,(c.rect.bottom-y)*c.element.height/c.rect.height);
        const hits = nodes.filter(({node}) => node.activeInHierarchy && node.getComponent(UITransform)?.hitTest(point)).reverse();
        // Canvas and empty layout layers have hit rectangles too, but do not cover
        // the UI visually. Keep them available as fallback candidates only.
        const rendered = [], containers = [];
        for (const item of hits) {
            const renderer = cc.UIRenderer && item.node.getComponent(cc.UIRenderer);
            (renderer?.enabledInHierarchy ? rendered : containers).push(item);
        }
        // Among pure containers prefer the more specific descendant. Rendered
        // siblings retain reverse traversal order (the later UI draws on top).
        containers.sort((a,b) => b.depth-a.depth);
        return [...rendered,...containers].map(({node})=>node.uuid);
    }
    // picks lets the host tell a canvas click apart from a selection made in the tree.
    function pickAt(x,y) { const nodes=scanIndexed().nodes;candidates=hitAt(x,y,nodes);selected=candidates[0]||'';hovered='';if(selected)picks++;draw(); }
    const suppress = event => { event.preventDefault(); event.stopImmediatePropagation(); };
    const trackHover = event => {
        // Passive hover only runs in pick mode so a parked cursor never keeps a highlight on the game.
        if(!picking){leavePage();return;}
        const c=canvasInfo();
        if(!c || event.target!==c.element && event.target!==overlay){leavePage();return;}
        if(Date.now()-lastMove<60)return;lastMove=Date.now();
        const nodes=scanIndexed().nodes;pageHovered=hovered=hitAt(event.clientX,event.clientY,nodes)[0]||'';draw();
    };
    const leavePage = () => {if(pageHovered){pageHovered='';hovered='';draw();}};
    const pointerOut = event => {if(!event.relatedTarget)leavePage();};
    const move = event => {suppress(event);};
    const pointer = event => { suppress(event); if(event.button===0)pickAt(event.clientX,event.clientY); };
    // Outside pick mode a plain click still reports the node under the cursor while the game keeps the input.
    const passivePick = event => { if(!linked||picking||event.button!==0)return;const c=canvasInfo();if(!c||event.target!==c.element)return;pickAt(event.clientX,event.clientY); };
    const escape = event => { if(picking && event.key==='Escape'){ suppress(event);picking=false;draw(); } };
    function start() {
        if (running) return; running = true;
        overlay = document.createElement('div');outline = document.createElement('div');hoverOutline = document.createElement('div');
        overlay.setAttribute('aria-label','运行时节点选取');overlay.title='点击选择节点；Esc 退出选取';
        Object.assign(overlay.style,{position:'fixed',zIndex:'2147483646',cursor:'crosshair',background:'transparent',touchAction:'none'});
        for (const [marker,color] of [[outline,'#54b9ff'],[hoverOutline,'#ffcc66']]) {
            Object.assign(marker.style,{position:'fixed',zIndex:'2147483647',pointerEvents:'none',border:'2px solid '+color,background:color+'22',boxSizing:'border-box'});
            const label=document.createElement('span');Object.assign(label.style,{background:'#18212d',color,padding:'3px 6px',font:'12px sans-serif',whiteSpace:'nowrap',maxWidth:'320px',overflow:'hidden',textOverflow:'ellipsis',pointerEvents:'none'});marker.append(label);
        }
        for (const type of ['pointerdown','pointermove','pointerup','mousedown','mouseup','click','dblclick','contextmenu','touchstart','touchmove','touchend','wheel']) overlay.addEventListener(type,type==='pointerup'?pointer:type==='pointermove'?move:suppress,{passive:false});
        window.addEventListener('keydown',escape,true);window.addEventListener('pointermove',trackHover,{capture:true,passive:true});window.addEventListener('pointerout',pointerOut,true);window.addEventListener('blur',leavePage);window.addEventListener('pointerdown',passivePick,{capture:true,passive:true});document.body.append(overlay,outline,hoverOutline);
        timer = window.setInterval(draw,150);draw();
    }
    function close() {
        reads=new WeakMap();byId=new Map();pageHovered='';running=false;picking=false;selected='';hovered='';candidates=[];history.length=0;window.clearInterval(timer);
        window.removeEventListener('keydown',escape,true);window.removeEventListener('pointermove',trackHover,{capture:true});window.removeEventListener('pointerout',pointerOut,true);window.removeEventListener('blur',leavePage);window.removeEventListener('pointerdown',passivePick,{capture:true});if(window.$gd0)delete window.$gd0;overlay?.remove();outline?.remove();hoverOutline?.remove();overlay=null;outline=null;hoverOutline=null;
    }
    return Object.freeze({
        fieldPathsVersion: 1,
        snapshot(options={}) {
            start();linked=options.link===true;options={...options,reveal:options.reveal||!!selected&&options.selected!==undefined&&options.selected!==selected};const result=scanIndexed();
            if(pageHovered&&!result.nodes.some(item=>item.node.uuid===pageHovered)){pageHovered='';hovered='';}
            const revealHover=!!pageHovered&&options.hovered!==pageHovered&&!options.reveal;
            const revealTarget=revealHover?pageHovered:options.reveal?selected:'';
            const query=revealHover?'':String(options.contains||'').slice(0,200).toLowerCase();
            const ancestors=[];let chosen=result.nodes.find(item=>item.node.uuid===(revealTarget||selected))?.node;for(let p=chosen?.parent;p;p=p.parent)ancestors.push(p.uuid);
            const collapsed=new Set(Array.isArray(options.collapsed)?options.collapsed:[]);if(revealTarget)for(const uuid of ancestors)collapsed.delete(uuid);
            // With an expanded list (the hub always sends one) the tree starts folded like Creator's 层级管理器: the
            // scene and its top-level nodes are open, everything else only when opened or on the selected or hovered path.
            const opened=Array.isArray(options.expanded)?new Set(options.expanded):null,through=new Set(revealTarget?ancestors:[]);
            if(picking&&pageHovered)for(let p=result.nodes.find(item=>item.node.uuid===pageHovered)?.node.parent;p;p=p.parent)through.add(p.uuid);
            const depthOf=new Map(result.nodes.map(item=>[item.node.uuid,item.depth]));
            const isOpen=node=>through.has(node.uuid)||!collapsed.has(node.uuid)&&(!opened||(depthOf.get(node.uuid)??0)<=1||opened.has(node.uuid));
            const shown=new Set(),hidden=new Set();
            const matches=result.nodes.filter(({node})=>{
                if(node.parent&&hidden.has(node.parent.uuid)||hiddenSelf(node)){hidden.add(node.uuid);if(!query)return false;}
                if(query)return true;
                if(node.parent&&depthOf.has(node.parent.uuid)&&!(shown.has(node.parent.uuid)&&isOpen(node.parent)))return false;
                shown.add(node.uuid);return true;
            }).filter(({node})=>{if(!query)return true;const text=path(node).toLowerCase();if(text.includes(query))return true;let at=0;for(const c of text)if(c===query[at])at++;return at===query.length;});
            let offset=Math.max(0,Math.min(Number.isSafeInteger(options.offset)?options.offset:0,matches.length));
            if(revealTarget){const index=matches.findIndex(item=>item.node.uuid===revealTarget);if(index>=0)offset=Math.floor(index/200)*200;}
            const byId=new Map(result.nodes.map(item=>[item.node.uuid,item]));
            const node=selected && byId.get(selected)?.node;
            if(selected&&!node){selected='';candidates=[];}
            const state = { sessionId, picking, selected, hovered:pageHovered, revealHover, ancestors:revealTarget?ancestors:[], nodes:matches.slice(offset,offset+200).map(({node,depth})=>{const row=info(node,depth);if(row.childCount)row.expanded=isOpen(node);return row;}),
                offset,total:matches.length,scanLimitReached:result.scanLimitReached,
                candidates:candidates.map(uuid=>byId.get(uuid)).filter(Boolean).slice(0,100).map(({node,depth})=>info(node,depth)),
                highlightMessage:picking&&node&&!bounds(node)?(!node.activeInHierarchy?'The selected node is inactive':!node.getComponent(UITransform)?'此节点没有 UITransform，无法标记画面范围':'没有可用的渲染相机或画布，无法标记画面范围'):'',
                candidateCount:candidates.length, picks, undoCount:history.length, version:cc.VERSION || '3.8.8', detail:node?details(node,options.all===true,Array.isArray(options.components)?new Set(options.components):null,true):null };
            // Identical snapshots only travel as a digest; the panel keeps its last full copy.
            const text=JSON.stringify(state);let hash=0x811c9dc5;for(let i=0;i<text.length;i++){hash^=text.charCodeAt(i);hash=Math.imul(hash,0x01000193)>>>0;}
            const digest=hash.toString(16)+':'+text.length;
            if(options.digest===digest)return {sessionId,digest,unchanged:true};
            state.digest=digest;return state;
        },
        // Overlap candidates belong to the last canvas pick; a tree selection elsewhere retires them.
        select(uuid, session) { check(session);if(!lookup(uuid))throw Error('The node was destroyed. Select it again.');if(!candidates.includes(uuid))candidates=[];selected=uuid;pageHovered='';hovered='';draw();return true; },
        pick(value,session) {check(session);start();picking=value===true;if(!picking){pageHovered='';hovered='';}draw();return picking;},
        hover(uuid,session){check(session);pageHovered='';hovered=uuid?target(uuid).uuid:'';draw();return true;},
        edit,
        undo(session){check(session);valueBudget=2000;const last=history[history.length-1];if(!last)throw Error('Nothing to undo');const object=target(last.uuid,last.id);
            // An undo must not do what edit refuses: write a password box's text or turn it back into a plain box.
            if(secret(object,last.field,lookup(last.uuid)))throw Error('A password box does not reveal its content and cannot be edited in the inspector');if(flagLocked(object,last.field))throw Error('The input type of a password box cannot be changed in the inspector');if(JSON.stringify(valueInfo(readField(object,last.field,last.id)))!==JSON.stringify(last.after))throw Error('The game changed the property; it cannot be undone');assign(object,last.field,last.before,last.id);history.pop();return true;},
        read(uuid,id,key,session){check(session);valueBudget=2000;const object=target(uuid,id),raw=readField(object,key,id),value=secret(object,key,lookup(uuid))?masked(raw):valueInfo(raw);if(!reads.has(object))reads.set(object,new Map());reads.get(object).set(key,{raw,value});return value;},
        print(uuid,id,session,options){
            check(session);const object=target(uuid,id),node=target(uuid);window.$gd0=object;
            // Creator's console receives this line as plain text; the object itself stays reachable as $gd0.
            window.console.log('[Git Desk] $gd0 = '+(id?js.getClassName(object):'节点 '+safeText(node.name))+' · '+path(node)+'（预览 DevTools 中输入 $gd0 查看对象）');
            if(!options?.snapshot)return '$gd0';
            const data=details(node,options.all===true);
            return {kind:id?'component':'node',name:id?js.getClassName(object):safeText(node.name),path:path(node),
                sessionId,reference:'$gd0',data:id?data.components.find(component=>component.id===id):data};
        },
        // Read-only queries for AI tools: no overlay, no selection or hover change, bounded output.
        hierarchy(options={}) {
            const result=scanIndexed();const query=String(options.contains||'').slice(0,200).toLowerCase();const activeOnly=options.activeOnly===true;
            const matches=result.nodes.filter(({node})=>(!activeOnly||node.activeInHierarchy)&&(!query||path(node).toLowerCase().includes(query)));
            const offset=Math.max(0,Math.min(Number.isSafeInteger(options.offset)?options.offset:0,matches.length)),limit=Math.max(1,Math.min(Number.isSafeInteger(options.limit)?options.limit:200,500));
            return {sessionId,selected,offset,total:matches.length,scanLimitReached:result.scanLimitReached,truncated:offset+limit<matches.length,nodes:matches.slice(offset,offset+limit).map(({node,depth})=>info(node,depth))};
        },
        // Where a node is on the page and whether a click there would reach it: CSS-pixel rectangle and
        // centre in the preview page's viewport (what CDP Input expects), button and EditBox state, and
        // the node that is actually on top at that point when something else covers it.
        locate(query={}) {
            const result=scanIndexed();
            let node=null;
            if(query.uuid)node=lookup(String(query.uuid));
            else if(query.path){
                const matches=result.nodes.filter(item=>path(item.node)===String(query.path));
                if(matches.length>1)throw Error('路径对应 '+matches.length+' 个节点，请改用 uuid：'+query.path);
                node=matches[0]?matches[0].node:null;
            }
            if(!node)throw Error('找不到节点：'+(query.uuid||query.path||'未指定 uuid 或 path'));
            const rect=bounds(node),center=rect?{x:(rect.left+rect.right)/2,y:(rect.top+rect.bottom)/2}:null;
            const inViewport=!!center&&center.x>=0&&center.y>=0&&center.x<=window.innerWidth&&center.y<=window.innerHeight;
            let covered=null;
            if(center){
                const top=hitAt(center.x,center.y,result.nodes)[0],topNode=top?peek(top):null;
                let related=false;for(let p=topNode;p;p=p.parent)if(p===node){related=true;break;}
                if(topNode&&!related)covered={uuid:topNode.uuid,name:safeText(topNode.name),path:path(topNode)};
            }
            const button=cc.Button?node.getComponent(cc.Button):null,toggle=cc.Toggle?node.getComponent(cc.Toggle):null,edit=cc.EditBox?node.getComponent(cc.EditBox):null;
            const password=passwordBox(edit);
            const reason=!node.activeInHierarchy?'节点未激活':!rect?'节点没有 UITransform 或渲染相机，画面上没有位置':!inViewport?'节点中心不在预览画面内':'';
            return {sessionId,uuid:node.uuid,name:safeText(node.name),path:path(node),activeInHierarchy:node.activeInHierarchy,
                rect:rect?{x:rect.left,y:rect.top,width:rect.right-rect.left,height:rect.bottom-rect.top}:null,screenshotSpace:screenshotSpace(rect),center,inViewport,covered,reason,
                button:button?{interactable:button.interactable,enabled:button.enabledInHierarchy}:null,
                toggle:toggle?{isChecked:toggle.isChecked,interactable:toggle.interactable}:null,
                editBox:edit?{password,length:String(edit.string||'').length,string:password?null:safeText(String(edit.string||'')),placeholder:safeText(String(edit.placeholder||'')),enabled:edit.enabledInHierarchy}:null,
                scrollView:scrollInfo(node)};
        },
        // Flattened UI layout in design pixels with a top-left origin, the way Lanhu measures: one row
        // per node with a UITransform, so an AI can diff positions and sizes against the design.
        layout(options={}) {
            const result=scanIndexed();const query=String(options.contains||'').slice(0,200).toLowerCase();
            const activeOnly=options.activeOnly!==false,limit=Math.max(1,Math.min(Number.isSafeInteger(options.limit)?options.limit:300,1000)),maxDepth=Number.isSafeInteger(options.maxDepth)?options.maxDepth:100;
            const rootNode=options.root?target(options.root):null;
            const view=cc.view,visible=view&&typeof view.getVisibleSize==='function'?view.getVisibleSize():null,design=view&&typeof view.getDesignResolutionSize==='function'?view.getDesignResolutionSize():null;
            const height=visible?visible.height:0,round=value=>Math.round(value*10)/10;
            const hex=color=>{const h=n=>Math.max(0,Math.min(255,Math.round(n))).toString(16).padStart(2,'0');return '#'+h(color.r)+h(color.g)+h(color.b)+(color.a<255?h(color.a):'');};
            const under=node=>{if(!rootNode)return true;for(let p=node;p;p=p.parent)if(p===rootNode)return true;return false;};
            const rows=[];let truncated=false;
            for(const {node,depth} of result.nodes){
                if(depth>maxDepth||(activeOnly&&!node.activeInHierarchy)||!under(node))continue;
                const transform=node.getComponent(UITransform);if(!transform)continue;
                if(query&&!path(node).toLowerCase().includes(query))continue;
                if(rows.length>=limit){truncated=true;break;}
                const rect=transform.getBoundingBoxToWorld();
                const label=cc.Label?node.getComponent(cc.Label):null,sprite=cc.Sprite?node.getComponent(cc.Sprite):null,opacity=cc.UIOpacity?node.getComponent(cc.UIOpacity):null;
                const color=(label||sprite)?.color;
                const row={uuid:node.uuid,name:safeText(node.name),path:path(node),depth,kind:kindOf(node),
                    x:round(rect.x),y:round(height-rect.y-rect.height),width:round(rect.width),height:round(rect.height),
                    anchor:{x:transform.anchorX,y:transform.anchorY},scale:{x:node.scale?.x??1,y:node.scale?.y??1},layer:node.layer,opacity:opacity?opacity.opacity:null};
                if(label){row.fontSize=label.fontSize;if(options.includeText===true)row.text=secret(label,'string',node)?masked(label.string):safeText(String(label.string??''));}
                if(sprite)row.sprite=sprite.spriteFrame?safeText(String(sprite.spriteFrame.name||'')):'';
                if(color)row.color=hex(color);
                rows.push(row);
            }
            return {sessionId,coordinates:'design px, origin top-left (y down), as Lanhu measures',design:design?{width:design.width,height:design.height}:null,visible:visible?{width:visible.width,height:visible.height}:null,total:rows.length,truncated,scanLimitReached:result.scanLimitReached,nodes:rows};
        },
        inspect(uuid,session,options={}){
            check(session);const node=target(uuid);const data=details(node,options.all===true,null);
            if(options.fieldPaths!==undefined&&!options.componentId)throw Error('fieldPaths 需要 componentId');
            if(options.componentId){
                const component=data.components.find(item=>item.id===options.componentId);if(!component)throw Error('The component was removed. Query again.');
                const result={sessionId,node:info(node,0),component};
                if(options.fieldPaths!==undefined){
                    if(!Array.isArray(options.fieldPaths)||options.fieldPaths.length>32)throw Error('fieldPaths 最多32条');
                    const object=target(uuid,options.componentId);
                    result.fieldValues=options.fieldPaths.map(fieldPath=>{
                        if(typeof fieldPath!=='string'||fieldPath.length>200)throw Error('无效字段路径');
                        const keys=fieldPath.split('.');
                        if(keys.length>12||keys.some(key=>!/^\w+$/.test(key)||['__proto__','prototype','constructor','node'].includes(key)||key.startsWith('__')||sensitive(key)))throw Error('字段路径不可访问');
                        if(!fieldsOf(object,true).includes(keys[0]))throw Error('The field is not accessible');
                        if(secret(object,keys[0],node))return {path:fieldPath,status:'masked'};
                        let value=object;
                        for(const key of keys){
                            if(value===null||typeof value!=='object')return {path:fieldPath,status:'missing'};
                            if(value!==object&&(is(value,Node)||is(value,Component)||is(value,Asset)))throw Error('字段路径不能穿过引擎对象');
                            const d=Object.getOwnPropertyDescriptor(value,key);
                            if(!d)return {path:fieldPath,status:'missing'};
                            if(!Object.hasOwn(d,'value'))throw Error('字段路径不能执行访问器');
                            value=d.value;
                        }
                        if(value!==null&&typeof value==='object')return {path:fieldPath,status:'summary',kind:Array.isArray(value)?'array':'object',...(Array.isArray(value)?{count:value.length}:{})};
                        if(typeof value==='function'||typeof value==='symbol')throw Error('字段不是数据');
                        return {path:fieldPath,status:'value',value:typeof value==='string'?safeText(value):typeof value==='bigint'?String(value):value};
                    });
                }
                return result;
            }
            return {sessionId,...data};
        },
        destroy(uuid,session){check(session);const node=target(uuid);if(!node.parent)throw Error('Cannot destroy the scene root');node.destroy();selected='';hovered='';candidates=[];return true;},
        close,
    });
});
