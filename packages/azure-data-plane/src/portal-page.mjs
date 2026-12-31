// Single-page local portal: provisioned resources, a live flow map of data-plane hops, and a timeline.
// Self-contained (no external assets); all data comes from /api/state.
export const portalPage = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>GlobalStack portal</title><link rel="icon" href="data:,">
<style>
:root{--bg:#f6f7f9;--panel:#fff;--ink:#1d2330;--muted:#6b7385;--line:#e3e6ec;--accent:#3b6cf6;--ok:#1f9d55;--warn:#c27c0e;--bad:#d64545;--chip:#eef1f6}
@media (prefers-color-scheme:dark){:root{--bg:#11141a;--panel:#191d25;--ink:#e7eaf0;--muted:#8d95a6;--line:#2a303b;--accent:#7d9bff;--ok:#3ccf7f;--warn:#e7a73a;--bad:#ff6b6b;--chip:#232834}}
*{box-sizing:border-box}body{margin:0;font:13px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--ink)}
header{display:flex;align-items:center;gap:16px;padding:12px 20px;border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:2}
header h1{font-size:15px;margin:0;font-weight:650;letter-spacing:.2px}header .sub{color:var(--muted)}
.live{display:inline-flex;align-items:center;gap:6px;color:var(--muted)}.dot{width:8px;height:8px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 0 var(--ok);animation:pulse 2s infinite}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(31,157,85,.5)}70%{box-shadow:0 0 0 8px rgba(31,157,85,0)}100%{box-shadow:0 0 0 0 rgba(31,157,85,0)}}
.stats{margin-left:auto;display:flex;gap:18px}.stat b{font-size:15px;display:block}.stat span{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.6px}
main{display:grid;grid-template-columns:360px 1fr;gap:16px;padding:16px 20px;align-items:start}
@media (max-width:900px){main{grid-template-columns:minmax(0,1fr);padding:12px}header{flex-wrap:wrap;gap:8px 16px}.stats{margin-left:0;flex-wrap:wrap;gap:12px}}
#resPanel{position:sticky;top:70px;max-height:calc(100vh - 90px);display:flex;flex-direction:column}#groups{overflow:auto}
.child{padding-left:40px;opacity:.9}.child .chip{background:var(--chip)!important;color:var(--muted)}.kids summary{cursor:pointer;color:var(--muted);font-size:11px;padding:2px 14px 8px 40px;list-style:none}.kids summary::-webkit-details-marker{display:none}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}.panel h2{font-size:12px;text-transform:uppercase;letter-spacing:.7px;color:var(--muted);margin:0;padding:12px 14px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:8px}
.panel h2 .grow{flex:1}
.group{border-bottom:1px solid var(--line)}.group summary{cursor:pointer;padding:10px 14px;display:flex;gap:8px;align-items:center;list-style:none}.group summary::-webkit-details-marker{display:none}
.group summary b{flex:1}.count{background:var(--chip);border-radius:10px;padding:1px 8px;color:var(--muted);font-size:11px}
.res{display:grid;grid-template-columns:auto 1fr auto;gap:8px;align-items:center;padding:7px 14px 7px 22px;border-top:1px dashed var(--line)}
.res .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.res .meta{color:var(--muted);font-size:11px;grid-column:2/4}
.chip{font-size:10px;font-weight:650;border-radius:5px;padding:2px 6px;color:#fff;white-space:nowrap}
.pill{font-size:10px;border-radius:9px;padding:1px 7px;border:1px solid var(--line);color:var(--muted)}.pill.ok{color:var(--ok);border-color:var(--ok)}.pill.bad{color:var(--bad);border-color:var(--bad)}.pill.warn{color:var(--warn);border-color:var(--warn)}
.mapwrap{overflow-x:auto}#map{width:100%;min-width:720px;height:440px;display:block}
.node rect{stroke:var(--line);fill:var(--panel);rx:9}.node.deleted rect{stroke-dasharray:4 3;opacity:.7}.node.deleted text{fill:var(--muted)}.node text{fill:var(--ink);font-size:12px}.node .t{fill:var(--muted);font-size:10px}
.edge{fill:none;stroke:var(--muted);opacity:.55}.edge.err{stroke:var(--bad);opacity:.9}.edge.active:not(.err){stroke:var(--accent);opacity:1;stroke-dasharray:6 6;animation:flow 1s linear infinite}
@keyframes flow{to{stroke-dashoffset:-24}}.elabel{fill:var(--muted);font-size:10px}.lbg{fill:var(--panel);opacity:.92}.elabel.err{fill:var(--bad)}
.tiers text{fill:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.8px}
.tabs{display:flex;gap:4px}.tabs button{border:1px solid var(--line);background:var(--chip);color:var(--ink);border-radius:6px;padding:4px 10px;cursor:pointer;font:inherit}.tabs button.on{background:var(--accent);color:#fff;border-color:var(--accent)}
select{background:var(--chip);color:var(--ink);border:1px solid var(--line);border-radius:6px;padding:3px 6px;font:inherit}
table{width:100%;border-collapse:collapse}td,th{padding:6px 12px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}th{color:var(--muted);font-weight:500;font-size:11px;text-transform:uppercase;letter-spacing:.6px}
td.path{max-width:340px;overflow:hidden;text-overflow:ellipsis}.feed table{table-layout:fixed;min-width:660px}
.feed :is(th,td){overflow:hidden;text-overflow:ellipsis;padding:6px 8px}
.traffic th:first-child{width:80px}.traffic th:nth-child(4){width:30%}.traffic th:nth-child(5){width:74px}.traffic th:last-child{width:62px}
.changes th:first-child,.deployments th:nth-child(4){width:80px}
.security th:first-child{width:80px}
.changes th:last-child,.deployments th:nth-child(3),.deployments th:last-child{width:110px}
.feed{max-height:330px;overflow:auto}.empty{color:var(--muted);padding:18px 14px}
.right{display:grid;gap:16px;align-content:start}
.res{cursor:pointer}.res:hover{background:var(--chip)}.gid{color:var(--muted);font-size:11px;padding:0 14px 8px;word-break:break-all}
.node{cursor:pointer}
#drawer{position:fixed;top:0;right:0;width:min(620px,96vw);height:100vh;background:var(--panel);border-left:1px solid var(--line);box-shadow:-12px 0 30px rgba(0,0,0,.18);transform:translateX(105%);transition:transform .18s ease;z-index:5;display:flex;flex-direction:column}
#drawer.open{transform:none}#drawer header{position:static}#drawer .body{overflow:auto;padding:14px 18px 40px}
.kv{display:grid;grid-template-columns:120px 1fr;gap:6px 12px;margin-bottom:16px}.kv div:nth-child(odd){color:var(--muted)}.kv code{word-break:break-all}
code,pre{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}pre{background:var(--chip);border-radius:8px;padding:12px;overflow:auto;max-height:420px}
h3{font-size:12px;text-transform:uppercase;letter-spacing:.7px;color:var(--muted);margin:18px 0 8px}.copy{border:1px solid var(--line);background:var(--chip);color:var(--ink);border-radius:5px;font-size:11px;padding:1px 6px;cursor:pointer;margin-left:6px}
.x{margin-left:auto;border:0;background:none;color:var(--muted);font-size:20px;cursor:pointer}
</style></head><body>
<header><h1>GlobalStack portal</h1><span class="sub">local, read-only</span><span class="live"><span class="dot"></span><span id="updated">connecting</span></span>
<div class="stats"><div class="stat"><b id="sRes">0</b><span>Resources</span></div><div class="stat"><b id="sDep">0</b><span>Deployments</span></div><div class="stat"><b id="sLive">0</b><span>In flight</span></div><div class="stat"><b id="sHops">0</b><span>Calls</span></div><div class="stat"><b id="sErr">0</b><span>Errors</span></div><div class="stat"><b id="sRefused">0</b><span>Refused</span></div><div class="stat"><b id="sClient">0</b><span>Other 4xx</span></div></div></header>
<main>
<section class="panel" id="resPanel"><h2>Resources</h2><div id="groups"></div></section>
<div class="right">
<section class="panel"><h2><span class="grow">Flow between resources</span><select id="window"><option value="60">last minute</option><option value="300" selected>last 5 minutes</option><option value="1800">last 30 minutes</option><option value="0">all</option></select></h2><div class="mapwrap"><svg id="map"></svg></div></section>
<section class="panel"><h2><span class="grow tabs"><button data-tab="traffic" class="on">Live traffic</button><button data-tab="changes">Changes</button><button data-tab="deployments">Deployments</button><button data-tab="security">Security</button></span></h2><div class="feed" id="feed"></div></section>
</div></main>
<aside id="drawer"><header><h1 id="dTitle">Resource</h1><button class="x" id="dClose" aria-label="Close">×</button></header><div class="body" id="dBody"></div></aside>
<script>
const kinds=[['microsoft.cdn/profiles/afdendpoints','Front Door','#0f9d9a',1],['microsoft.cdn/profiles','Front Door','#0f9d9a',1],['microsoft.network/frontdoorwebapplicationfirewallpolicies','WAF','#0f9d9a',1],
['microsoft.apimanagement/service','API Mgmt','#7a4fd6',2],['microsoft.app/containerapps','Container App','#3b6cf6',3],['microsoft.app/jobs','Job','#3b6cf6',3],['microsoft.app/managedenvironments','Environment','#5d6b85',3],
['microsoft.web/sites','Functions','#3b6cf6',3],['microsoft.web/serverfarms','App plan','#5d6b85',3],['microsoft.eventgrid/systemtopics','Event Grid','#0f9d9a',2],['microsoft.dbforpostgresql/flexibleservers','PostgreSQL','#336791',4],['microsoft.keyvault/vaults','Key Vault','#b8860b',4],['microsoft.servicebus/namespaces','Service Bus','#8a4fd6',4],
['microsoft.search/searchservices','Search','#e07b1f',4],['microsoft.documentdb/databaseaccounts','Cosmos DB','#4b5bd6',4],['microsoft.storage/storageaccounts','Storage','#1b9bd1',4],
['microsoft.containerregistry/registries','Registry','#5d6b85',4],['microsoft.managedidentity/userassignedidentities','Identity','#8a92a3',4],['microsoft.cache/redisenterprise','Redis','#c2453d',4],['microsoft.cache/redis','Redis','#c2453d',4],['microsoft.sql/servers','SQL','#336791',4],['microsoft.eventhub/namespaces','Event Hubs','#8a4fd6',4],['microsoft.insights/components','App Insights','#5d6b85',4],['microsoft.operationalinsights/workspaces','Log Analytics','#5d6b85',4],['microsoft.network/virtualnetworks','VNet','#5d6b85',4],['microsoft.network/privateendpoints','Private endpoint','#5d6b85',4],['microsoft.network/privatednszones','Private DNS','#5d6b85',4],['microsoft.network/networksecuritygroups','NSG','#5d6b85',4],['microsoft.network/publicipaddresses','Public IP','#5d6b85',4]];
const childNames={'microsoft.apimanagement/service/apis':'API','microsoft.apimanagement/service/apis/operations':'Operation','microsoft.apimanagement/service/apis/policies':'Policy','microsoft.cognitiveservices/accounts/deployments':'Model','microsoft.documentdb/databaseaccounts/sqldatabases':'Database','microsoft.documentdb/databaseaccounts/sqldatabases/containers':'Container','microsoft.documentdb/databaseaccounts/sqlroleassignments':'Data role','microsoft.storage/storageaccounts/blobservices':'Blob service','microsoft.storage/storageaccounts/blobservices/containers':'Blob container','microsoft.cdn/profiles/afdendpoints':'Endpoint','microsoft.cdn/profiles/afdendpoints/routes':'Route','microsoft.cdn/profiles/origingroups':'Origin group','microsoft.cdn/profiles/origingroups/origins':'Origin','microsoft.cdn/profiles/securitypolicies':'Security policy','microsoft.network/virtualnetworks/subnets':'Subnet'};
function kindOf(r){const t=(r.type||'').toLowerCase();if(childNames[t]&&t!=='microsoft.cdn/profiles/afdendpoints')return [childNames[t],'#8a92a3',4];if(t==='microsoft.cognitiveservices/accounts')return ({openai:['OpenAI','#1f9d55',4],contentsafety:['Content Safety','#c2453d',4],textanalytics:['Language','#1b9bd1',4]})[(r.kind||'').toLowerCase()]||['AI services','#1f9d55',4];
for(const [k,l,c,tier] of kinds)if(t===k||t.startsWith(k+'/'))return [l,c,tier];return [t.split('/').at(-1)||'Resource','#8a92a3',4]}
const el=(tag,attrs={},text)=>{const e=document.createElement(tag);for(const[k,v]of Object.entries(attrs))e.setAttribute(k,v);if(text!==undefined)e.textContent=text;return e};
const svgEl=(tag,attrs={},text)=>{const e=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const[k,v]of Object.entries(attrs))e.setAttribute(k,v);if(text!==undefined)e.textContent=text;return e};
let report=null,checking=0,state={groups:[],deployments:[],activity:[]},hops=[],after=0,tab='traffic',hostIndex=new Map(),inflight=new Map(),seenHosts=new Map();
function failed(status){return status===0||status>=500}
function refused(h){return h.from!=='client'&&(Number(h.status)===401||Number(h.status)===403)}
function otherClient(h){return h.status>=400&&h.status<500&&!refused(h)}
const pill=h=>{const n=Number(h.status);return el('span',{class:'pill '+(failed(n)||refused(h)?'bad':n>=400?'warn':'ok')},String(h.status))};
function renderGroups(){const box=document.getElementById('groups');box.replaceChildren();let total=0;
 if(!state.groups.length){box.append(el('div',{class:'empty'},'No resource groups yet.'));}
 for(const g of state.groups){total+=g.resources.length;const d=el('details',{class:'group',open:''});const s=el('summary');s.append(el('b',{},g.name),el('span',{class:'count'},g.resources.length+' resources'));d.append(s);d.append(el('div',{class:'gid'},g.id+(g.location?' · '+g.location:'')));
  // Child resources (APIs, models, containers...) are nested under their parent resource.
  const parentOf=id=>{const m=/^(.*\/providers\/[^/]+\/[^/]+\/[^/]+)\/.+$/.exec(id);return m?m[1].toLowerCase():null};
  const tops=g.resources.filter(r=>!parentOf(r.id)),kids=new Map();for(const r of g.resources){const p=parentOf(r.id);if(p){if(!kids.has(p))kids.set(p,[]);kids.get(p).push(r)}}
  const line=(r,child)=>{const [label,color]=kindOf(r);const row=el('div',{class:'res'+(child?' child':''),title:r.id});row.onclick=()=>openResource(r.id);const chip=el('span',{class:'chip'},label);chip.style.background=color;
   const st=(r.state||'').toLowerCase();row.append(chip,el('span',{class:'name'},r.name),el('span',{class:'pill '+(st==='succeeded'?'ok':st==='failed'?'bad':'warn')},r.state||''));
   const meta=child?'':[r.location,r.revision&&('revision '+r.revision),r.tags&&r.tags.run&&('run '+r.tags.run),r.hosts[0]].filter(Boolean).join(' · ');if(meta)row.append(el('span',{class:'meta'},meta));return row};
  for(const r of tops){d.append(line(r,false));const list=kids.get(r.id.toLowerCase());if(list&&list.length){const k=el('details',{class:'kids'});k.append(el('summary',{},'▸ '+list.length+' child resource'+(list.length>1?'s':'')));for(const c of list)k.append(line(c,true));d.append(k)}}
  box.append(d)}
 document.getElementById('sRes').textContent=total;document.getElementById('sDep').textContent=state.deployments.length}
function nodeFor(host){if(host==='client')return {key:'client',label:'Client',type:'caller',color:'#8a92a3',tier:0};if(host==='login.microsoftonline.com')return {key:host,label:'Entra ID',type:'signing keys',color:'#8a92a3',tier:4};const r=hostIndex.get(host);
 // A resource that has been deleted keeps its place on the map, drawn as deleted, so past traffic stays readable.
 const known=r||seenHosts.get(host);if(!known)return {key:host,label:host.split('.')[0],type:host.split('.').slice(1).join('.'),color:'#8a92a3',tier:4};
 const [label,color,tier]=kindOf(known);return {key:known.id,label:known.name+(r?'':' (deleted)'),type:label,color,tier,deleted:!r}}
// Keep the distinguishing suffix of generated resource names visible.
function fitNodeLabel(text,width){
 if(text.getComputedTextLength()<=width)return;
 const chars=Array.from(text.textContent);let lo=0,hi=chars.length-1;
 const shorten=n=>chars.slice(0,Math.floor(n/2)).join('')+'…'+chars.slice(chars.length-Math.ceil(n/2)).join('');
 while(lo<hi){const mid=Math.ceil((lo+hi)/2);text.textContent=shorten(mid);if(text.getComputedTextLength()<=width)lo=mid;else hi=mid-1}
 text.textContent=shorten(lo);
}
function renderMap(){const svg=document.getElementById('map');svg.replaceChildren();const W=svg.clientWidth||900,H=440;svg.setAttribute('viewBox','0 0 '+W+' '+H);
 const win=Number(document.getElementById('window').value);const since=win?Date.now()-win*1000:0;const recent=hops.filter(h=>Date.parse(h.at)>=since);
 const nodes=new Map();const add=h=>{const n=nodeFor(h);if(!nodes.has(n.key))nodes.set(n.key,n);return nodes.get(n.key)};const keyOf=h=>nodeFor(h).key;
 for(const g of state.groups)for(const r of g.resources)for(const h of r.hosts)add(h);for(const h of recent){add(h.from);add(h.to)}for(const h of inflight.values()){add(h.from);add(h.to)}if(recent.length||inflight.size)add('client');
 const tiers=[[],[],[],[],[]];for(const n of nodes.values())tiers[Math.min(4,n.tier)].push(n);
 const names=['Caller','Edge','Gateway','App','Services'];const colW=W/5,nw=Math.min(170,colW-24),nh=40;const g0=svgEl('g',{class:'tiers'});
 tiers.forEach((list,i)=>{g0.append(svgEl('text',{x:i*colW+colW/2,y:18,'text-anchor':'middle'},names[i]));list.sort((a,b)=>a.label.localeCompare(b.label));
  const gap=Math.max(nh+26,(H-40)/(list.length+1));list.forEach((n,j)=>{n.x=i*colW+(colW-nw)/2;n.y=34+gap*(j+1)-nh/2-gap/2+10})});svg.append(g0);
 const edges=new Map();for(const h of recent){const f=keyOf(h.from),t=keyOf(h.to),k=f+'>'+t;const e=edges.get(k)||{from:f,to:t,n:0,err:0,ms:[],last:0};e.n++;const status=Number(h.status);
  if(failed(status))e.err++;
  if(refused(h)){e.refused=(e.refused||0)+1;e.denied=status}
  e.ms.push(h.ms||0);e.last=Math.max(e.last,Date.parse(h.at));edges.set(k,e)}
 const labels=[],perTarget={};for(const h of inflight.values()){const f=keyOf(h.from),t=keyOf(h.to),k=f+'>'+t;const e=edges.get(k)||{from:f,to:t,n:0,err:0,ms:[],last:0};e.open=(e.open||0)+1;e.last=Date.now();edges.set(k,e)}
 for(const e of edges.values()){const a=nodes.get(e.from),b=nodes.get(e.to);if(!a||!b)continue;const x1=a.x+nw,y1=a.y+nh/2,x2=b.x,y2=b.y+nh/2;const back=x2<=x1;
  const d=a.x===b.x?'M'+x1+' '+y1+' C'+(x1+14)+' '+y1+' '+(x1+14)+' '+y2+' '+x1+' '+y2:back?'M'+(a.x+nw/2)+' '+(a.y+nh)+' C'+(a.x+nw/2)+' '+(a.y+nh+60)+' '+(b.x+nw/2)+' '+(b.y+nh+60)+' '+(b.x+nw/2)+' '+(b.y+nh):'M'+x1+' '+y1+' C'+(x1+40)+' '+y1+' '+(x2-40)+' '+y2+' '+x2+' '+y2;
  const err=e.err||e.refused,cls='edge'+(err?' err':'')+(Date.now()-e.last<4000?' active':'');svg.append(svgEl('path',{d,class:cls,'stroke-width':Math.min(6,1+Math.log2(e.n+1))}));
  const ms=e.ms.length?e.ms.sort((p,q)=>p-q)[Math.floor(e.ms.length/2)]:null;const parts=[];if(e.n)parts.push(e.n+(e.n===1?' call · ':' calls · ')+ms+' ms');if(e.open)parts.push(e.open+' in flight');if(e.err)parts.push(e.err+' failed');if(e.refused)parts.push(e.refused+' refused ('+e.denied+')');
  const txt=parts.join(' · ');if(!txt)continue;const stack=(perTarget[e.to]=(perTarget[e.to]||0)+1)-1;const lx=back?(a.x+b.x)/2+nw/2:x2-10,ly=back?Math.max(a.y,b.y)+nh+48+stack*14:(Math.abs(y2-y1)<4?y2-nh/2-8:y2-8)-stack*14,anchor=back?'middle':'end';
  const label=svgEl('text',{x:lx,y:ly,'text-anchor':anchor,class:'elabel'+(err?' err':'')},txt);labels.push(label)}
 for(const n of nodes.values()){const g=svgEl('g',{class:'node'+(n.deleted?' deleted':'')});if(n.key.startsWith('/subscriptions/')&&!n.deleted)g.addEventListener('click',()=>openResource(n.key));g.append(svgEl('rect',{x:n.x,y:n.y,width:nw,height:nh}));const bar=svgEl('rect',{x:n.x,y:n.y,width:4,height:nh});bar.style.fill=n.color;bar.style.stroke='none';g.append(bar);
  g.append(svgEl('title',{},n.label+' · '+n.type),svgEl('text',{x:n.x+12,y:n.y+17},n.label),svgEl('text',{x:n.x+12,y:n.y+31,class:'t'},n.type));svg.append(g)}
 for(const text of svg.querySelectorAll('.node text'))fitNodeLabel(text,nw-20);
 // Measure actual text, reserving the nodes and each label as we place it.
 const occupied=Array.from(nodes.values(),n=>({x:n.x,y:n.y,width:nw,height:nh}));
 let bottom=Math.max(H,...occupied.map(r=>r.y+r.height+12));
 for(const label of labels){
  svg.append(label);
  const box=label.getBBox(),width=box.width+6,height=box.height+2;
  const x=Math.max(4,Math.min(W-width-4,box.x-3));
  const start=Math.max(26,Math.min(bottom-height,box.y-1));
  let y=start;
  for(let step=1;occupied.some(r=>x<r.x+r.width+2&&x+width+2>r.x&&y<r.y+r.height+2&&y+height+2>r.y);step++){
   const delta=Math.ceil(step/2)*(height+3);
   y=step%2&&start-delta>=26?start-delta:start+delta;
  }
  label.setAttribute('transform','translate('+(x+3-box.x)+' '+(y+1-box.y)+')');
  occupied.push({x,y,width,height});bottom=Math.max(bottom,y+height+4);
  svg.insertBefore(svgEl('rect',{x,y,width,height,rx:3,class:'lbg'}),label);
 }
 svg.style.height=bottom+'px';svg.setAttribute('viewBox','0 0 '+W+' '+bottom);
 if(!nodes.size)svg.append(svgEl('text',{x:W/2,y:H/2,'text-anchor':'middle',class:'elabel'},'No resources or traffic yet'))}
function renderFeed(){const box=document.getElementById('feed');box.replaceChildren();const t=el('table');
 t.className=tab;
 if(tab==='traffic'){t.append(row(['Time','From','To','Request','Status','ms'],'th'));for(const h of hops.slice(-300).reverse())t.append(row([h.at.slice(11,19),nodeFor(h.from).label,nodeFor(h.to).label,(h.method||'')+' '+(h.path||''),pill(h),String(h.ms??'')]));if(!hops.length)return box.append(el('div',{class:'empty'},'No calls yet. Run a test to see traffic.'))}
 if(tab==='changes'){t.append(row(['Time','Operation','Resource','Group','Status'],'th'));for(const a of state.activity)t.append(row([String(a.at).slice(11,19),a.operation,a.resource,a.group||'',el('span',{class:'pill '+(a.status==='Succeeded'?'ok':'bad')},a.status)]));if(!state.activity.length)return box.append(el('div',{class:'empty'},'No changes yet.'))}
 if(tab==='deployments'){t.append(row(['Deployment','Group','State','Time','Duration'],'th'));for(const d of state.deployments)t.append(row([d.name,d.group||'',el('span',{class:'pill '+(d.state==='Succeeded'?'ok':d.state==='Failed'?'bad':'warn')},d.state||''),String(d.timestamp||'').slice(11,19),d.duration||'']));if(!state.deployments.length)return box.append(el('div',{class:'empty'},'No deployments yet.'))}
 if(tab==='security'){if(!report||!report.count)return box.append(el('div',{class:'empty'},report?'No security findings.':'Security findings are not loaded.'));
  t.append(row(['Severity','Rule','Resource','Property','Fix'],'th'));for(const f of report.findings)t.append(row([el('span',{class:'pill '+(f.severity==='high'?'bad':'warn')},f.severity),f.ruleId,el('span',{title:f.resourceId},f.resourceId.split('/').at(-1)),f.property,report.fixes[f.ruleId]]));
  if(report.count>report.findings.length)t.append(row(['','','','','Showing '+report.findings.length+' of '+report.count+' findings. Run globalstack check for all.']))}
 box.append(t)}
function row(cells,tag='td'){const tr=el('tr');cells.forEach((c,i)=>{const td=el(tag);if(c instanceof Node)td.append(c);else{td.textContent=c;if(tag==='td'&&c)td.title=c}if(tag==='td'&&i===3)td.className='path';tr.append(td)});return tr}
// Live updates are pushed over Server-Sent Events; rendering is coalesced to one pass per animation frame.
let frame=0;const schedule=()=>{if(!frame)frame=requestAnimationFrame(()=>{frame=0;render()})};
function render(){document.getElementById('sLive').textContent=inflight.size;document.getElementById('sHops').textContent=hops.length;document.getElementById('sErr').textContent=hops.filter(h=>failed(Number(h.status))).length;document.getElementById('sRefused').textContent=hops.filter(refused).length;document.getElementById('sClient').textContent=hops.filter(otherClient).length;renderGroups();renderMap();renderFeed()}
function applySnapshot(s){state=s;if(tab==='security')loadFindings();hostIndex=new Map();for(const g of s.groups)for(const res of g.resources)for(const h of res.hosts){hostIndex.set(h,res);seenHosts.set(h,res)}for(const h of s.hops||[]){if(h.seq>after){hops.push(h);after=h.seq}}if(hops.length>3000)hops=hops.slice(-3000);schedule()}
// Read only while the tab is open, and once more when something changed meanwhile.
async function loadFindings(){if(checking){checking=2;return}do{checking=1;try{const r=await fetch('/api/check',{cache:'no-store'});report=r.ok?await r.json():null;schedule()}catch{}}while(checking===2);checking=0}
function connect(){const source=new EventSource('/api/stream');const status=document.getElementById('updated');
 source.onopen=()=>{status.textContent='live'};source.onerror=()=>{status.textContent='reconnecting'};
 source.addEventListener('snapshot',e=>applySnapshot(JSON.parse(e.data)));
 source.addEventListener('hop',e=>{const h=JSON.parse(e.data);if(h.phase==='start'){inflight.set(h.id,h);return schedule()}if(h.id)inflight.delete(h.id);if(h.seq>after){hops.push(h);after=h.seq;if(hops.length>3000)hops.shift()}schedule()})}
// Map edges fade from "active" without new events, so the map is redrawn each second while idle.
setInterval(schedule,1000);
async function openResource(id){const r=await fetch('/api/resource?id='+encodeURIComponent(id),{cache:'no-store'});if(!r.ok)return;const d=await r.json();const res=d.resource;const [label,color]=kindOf(res);
 document.getElementById('dTitle').textContent=res.name.split('/').at(-1);const body=document.getElementById('dBody');body.replaceChildren();
 const chip=el('span',{class:'chip'},label);chip.style.background=color;body.append(chip);
 const group=/\/resourceGroups\/([^/]+)/i.exec(res.id)?.[1]||'';const kv=el('div',{class:'kv'});
 const idCell=el('div');idCell.append(el('code',{},res.id));const b=el('button',{class:'copy'},'copy');b.onclick=()=>navigator.clipboard&&navigator.clipboard.writeText(res.id);idCell.append(b);
 const created=d.history.find(h=>/\/write$/i.test(h.operation));const updated=[...d.history].reverse().find(h=>/\/write$/i.test(h.operation));
 const pairs=[['Resource ID',idCell],['Subscription',state.subscriptionId||''],['Resource group',group],['Type',res.type+(res.kind?' ('+res.kind+')':'')],['Location',res.location||''],
  ['State',res.properties&&res.properties.provisioningState||'Succeeded'],['Endpoints',d.hosts.join(', ')||'none'],['SKU',res.sku?JSON.stringify(res.sku):''],['Created',created?created.at:''],['Last change',updated?updated.at:''],
  ['Tags',Object.entries(res.tags||{}).map(([k,v])=>k+'='+v).join(', ')]];
 for(const [k,v] of pairs){if(v===''||v===undefined)continue;kv.append(el('div',{},k));const c=el('div');if(v instanceof Node)c.append(v);else c.textContent=v;kv.append(c)}body.append(kv);
 body.append(el('h3',{},'Change history ('+d.history.length+')'));const ht=el('table');ht.append(row(['Time','Operation','Status','Correlation'],'th'));for(const h of [...d.history].reverse())ht.append(row([String(h.at).slice(0,19).replace('T',' '),h.operation,h.status,h.correlationId]));body.append(d.history.length?ht:el('div',{class:'empty'},'No recorded changes.'));
 body.append(el('h3',{},'Recent calls ('+d.hops.length+')'));const ct=el('table');ct.append(row(['Time','From','To','Request','Status','ms'],'th'));for(const h of [...d.hops].reverse())ct.append(row([h.at.slice(11,19),nodeFor(h.from).label,nodeFor(h.to).label,(h.method||'')+' '+(h.path||''),pill(h),String(h.ms??'')]));body.append(d.hops.length?ct:el('div',{class:'empty'},'No calls to or from this resource yet.'));
 body.append(el('h3',{},'Resource JSON'));body.append(el('pre',{},JSON.stringify(res,null,2)));document.getElementById('drawer').classList.add('open')}
document.getElementById('dClose').onclick=()=>document.getElementById('drawer').classList.remove('open');
document.addEventListener('keydown',e=>{if(e.key==='Escape')document.getElementById('drawer').classList.remove('open')});
document.querySelectorAll('.tabs button').forEach(b=>b.onclick=()=>{tab=b.dataset.tab;if(tab==='security')loadFindings();document.querySelectorAll('.tabs button').forEach(x=>x.classList.toggle('on',x===b));renderFeed()});
document.getElementById('window').onchange=renderMap;window.onresize=schedule;connect();
</script></body></html>`;
