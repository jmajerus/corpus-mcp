import { page } from "./layout.js";
export const DUPLICATES_HTML = page({
  title: "Duplicates", nav: "duplicates",
  css: `.pair{margin:16px 0}.compare{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}.cover{float:right;width:70px;max-height:110px;object-fit:contain}.actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.warning{color:var(--warn)}.member{border-left:3px solid transparent;padding-left:10px}.member.keep{border-left-color:var(--ok)}.member.trash{border-left-color:var(--danger);opacity:.85}.choice{display:flex;gap:16px;flex-wrap:wrap}.matches li{margin:4px 0}.contents td,.contents th{text-align:right}.contents th:first-child{text-align:left}.contents td.short{color:var(--warn);font-weight:600}.batch{position:sticky;top:0;z-index:2;background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:10px 14px;margin:12px 0}`,
  body: `<h1>Review duplicate books</h1>
<p class="sub">Each group links records that match by file, identifier, or title and authors. Choose the keeper; the records marked Trash are merged into it (unique formats, tags, missing metadata and cover), their Calibre-Web shelf memberships move to it, and they go to Calibre’s trash, after a backup. The suggested keeper is the one whose EPUB or PDF is most complete (figures, table of contents, print page numbers, text), then one with quotes anchored in its text, then one with a citekey or Zotero link, then one with a colour cover, then one on a shelf. What a trashed record carries moves to the keeper: its tag proposal; its quotes, re-anchored in the keeper’s text when each one’s wording is found exactly once there; and its citekey and Zotero link when the copies are the same edition (a shared file or identifier, or your confirmation). Select several groups to preview and apply them as one batch; groups with blockers are skipped.</p>
<div class="actions"><button id="refresh-source" disabled>Refresh from Calibre</button><span id="freshness" class="note"></span></div>
<p id="refresh-status" role="status" aria-live="polite"></p>
<div class="filters"><input type="search" id="search" placeholder="Search title, author, or book ID" aria-label="Search duplicate groups"><label><input type="checkbox" id="dismissed"> Include reviewed keep-both pairs</label></div>
<div class="batch actions"><button id="select-identical">Select identical-file groups</button><button id="select-all">Select all shown</button><button id="select-none">Clear</button><label title="Where a duplicate has a different file in a format the keeper also has, keep the keeper’s file"><input type="checkbox" id="conflicts-all"> Keepers’ files win in every group</label><button id="preview-batch" class="primary" disabled>Preview selected</button><span id="count" class="note"></span></div>
<div id="groups">Loading…</div>`,
  script: `
let groups = [], state = {}, canWrite = false, calibreWebUrl = null, writableLibrary = null, refreshRunning = false;
const pairKey = (a,b) => [a,b].sort().join('|');
function direct(g){const m=new Map();for(const p of g.pairs)if(!p.dismissed)m.set(pairKey(p.books[0].id,p.books[1].id),p);return m;}
/** corpus-mcp's own old quotes cannot move, so that record can only be the keeper. Quotes anchored from quote-mcp, a tag proposal, citekey or Zotero link move to the keeper instead. */
const referenced = b => (b.references||{}).quotes>0;
/** As assertDuplicateMovable: b's quotes that cannot be placed in keep's text (each needs its wording found exactly once there). */
function anchorBlock(keep,b){
 const m=b.anchor_moves&&b.anchor_moves[keep];
 if(!m||!m.review.length)return null;
 return m.review.length+' quote'+(m.review.length===1?'':'s')+' cannot be placed in the keeper’s text (quote '+m.review.slice(0,5).map(r=>r.quote_id).join(', ')+(m.review.length>5?', …':'')+'): the wording is missing there or occurs more than once. Keep this record, or fix those quotes in quote-mcp first.';
}
const filed = b => ['citekeys','zotero_links','zotero_items'].some(k=>(b.references||{})[k]>0);
/** As filingBlocker in duplicates.ts: why b's citekey or Zotero link cannot move to keep. kind 'edition' is settled by confirming the same edition. */
function filingBlock(g,keep,b){
 if(!filed(b))return null;
 const k=g.books.find(x=>x.id===keep),a=b.filing||{},f=(k&&k.filing)||{};
 if(a.stranded)return {kind:'conflict',text:'Filed under Zotero item '+a.stranded+', which is in Zotero’s trash with nothing merged into it. Restore it, or clear the link, first.'};
 if(a.citekey&&f.citekey&&a.citekey.toLowerCase()!==f.citekey.toLowerCase())return {kind:'conflict',text:'Cited as '+a.citekey+', the keeper as '+f.citekey+'; they may be different editions.'};
 if(a.zotero&&f.zotero&&a.zotero!==f.zotero)return {kind:'conflict',text:'Matches a different Zotero item from the keeper; they may be different editions.'};
 const p=direct(g).get(pairKey(keep,b.id));
 if(!(p&&p.same_edition)&&!state[g.key]?.edition)return {kind:'edition',text:'Has a citekey or Zotero link, and no shared file or identifier shows it is the keeper’s edition. Confirm the same edition below to move it.'};
 return null;
}
/** As assertDuplicateMovable in duplicates.ts: why b's citekey or Zotero link can't move to the keeper beside those of
 * another record marked Trash, filed differently (only one would survive the move), or null. */
function filingClash(g,b,trash){
 if(!filed(b))return null;
 const a=b.filing||{};
 for(const id of trash){
  const o=id!==b.id&&g.books.find(x=>x.id===id);
  if(!o||!filed(o))continue;
  const f=o.filing||{};
  if(a.citekey&&f.citekey&&a.citekey.toLowerCase()!==f.citekey.toLowerCase())return 'Cited as '+a.citekey+', and '+id+', marked Trash, as '+f.citekey+'; both can’t move to the keeper. Trash one of them at a time, or make one the keeper.';
  if(a.zotero&&f.zotero&&a.zotero!==f.zotero)return 'Matches a different Zotero item from '+id+', marked Trash; both can’t move to the keeper. Trash one of them at a time, or make one the keeper.';
 }
 return null;
}
/** The records of ids that may be trashed into keeper together: each one trashable, and none clashing with one before it. */
function pickTrash(g,keep,ids){const out=[];for(const id of ids){const b=g.books.find(x=>x.id===id);if(b&&trashable(g,keep,b)&&!filingClash(g,b,out))out.push(id);}return out;}
/** The records that may be trashed into keeper: paired with it directly, no old quotes, quotes and filing that can move, and that pair writable. */
function trashable(g,keep,b){const p=direct(g).get(pairKey(keep,b.id));return b.id!==keep&&!!p&&p.writable&&!referenced(b)&&!anchorBlock(keep,b)&&!filingBlock(g,keep,b);}
/** Whether two records' files in a format are the same: true or false when known, else null. A digest is kept only
 * for each record's indexed file; for the others, different sizes still show different files. */
function sameFile(a,b,f){
 if(a.sha256&&b.sha256&&(a.format||'').toUpperCase()===f&&(b.format||'').toUpperCase()===f)return a.sha256===b.sha256;
 const x=(a.sizes||{})[f],y=(b.sizes||{})[f];
 return x&&y&&x!==y?false:null;
}
/** As Review in tools/calibre-duplicates.py: what the merge does with the formats of b, marked Trash. The keeper takes a
 * format it lacks from the first record that has it; add: those from b; rest: those it gets elsewhere, unless identical. */
function formatFates(g,s,b){
 const owner=new Map(),keeper=g.books.find(x=>x.id===s.keep);
 for(const f of keeper.formats)owner.set(f,keeper);
 for(const id of s.trash){
  const o=g.books.find(x=>x.id===id);
  if(o===b)break;
  for(const f of o.formats)if(!owner.has(f))owner.set(f,o);
 }
 const add=[],rest=[];
 for(const f of b.formats){const o=owner.get(f);if(!o)add.push(f);else{const same=sameFile(o,b,f);if(same!==true)rest.push({f,from:o.id,differs:same===false});}}
 return {add,rest};
}
function formatLines(g,s,b){
 const {add,rest}=formatFates(g,s,b),lines=[];
 if(add.length)lines.push('<p class="note">Its '+esc(add.join(' and '))+(add.length>1?' files are':' is')+' added to the keeper.</p>');
 for(const {f,from,differs} of rest){
  const lead=from===s.keep?(differs?'Its '+f+' differs from the keeper’s. ':'The keeper has its own '+f+'. If the two files differ, '):(differs?'Its '+f+' differs from the one in '+from+', also marked Trash, and the keeper has none. ':from+', also marked Trash, has a '+f+' too, and the keeper has none. If the two files differ, ');
  const fate=from===s.keep?(s.conflicts?'this one goes to the trash with the record.':'the merge is blocked until you tick “Retain the keeper’s versions” below; this one then goes to the trash with the record.'):'the merge is blocked. Trash one of them at a time, or make one the keeper.';
  lines.push('<p class="warning">'+esc(lead+(differs?fate.charAt(0).toUpperCase()+fate.slice(1):fate))+'</p>');
 }
 return lines.join('');
}
/** Whether the group needs the same-edition confirmation for some record to move its filing. */
function needsEdition(g,keep){return g.books.some(b=>{if(b.id===keep||referenced(b))return false;const x=filingBlock(g,keep,b);return x?x.kind==='edition':(!!state[g.key]?.edition&&filed(b)&&!direct(g).get(pairKey(keep,b.id))?.same_edition);});}
function init(g){
 const old=state[g.key];if(old===undefined)state[g.key]={edition:false};
 const keep=old&&g.books.some(b=>b.id===old.keep)?old.keep:g.suggested_keep;
 const trash=pickTrash(g,keep,old?old.trash:g.books.map(b=>b.id));
 state[g.key]={keep,trash,picked:old?.picked??false,conflicts:old?.conflicts??false,edition:old?.edition??false};
}
function selection(g){const s=state[g.key];const ids=[s.keep,...s.trash];return {keep:s.keep,remove:s.trash,discard_conflicts:s.conflicts,...(s.edition?{same_edition:true}:{}),fingerprints:Object.fromEntries(g.books.filter(b=>ids.includes(b.id)).map(b=>[b.id,b.fingerprint]))};}
function pending(g){return (g.contents_pending||[]).length>0;}
function ready(g){return canWrite&&state[g.key].trash.length>0&&!pending(g);}
function shown(){const q=document.getElementById('search').value.toLowerCase();return groups.filter(g=>g.books.some(b=>(b.id+' '+b.title+' '+b.authors.join(' ')).toLowerCase().includes(q)));}
function updateBatch(){
 const picked=groups.filter(g=>state[g.key].picked&&ready(g)),records=picked.reduce((n,g)=>n+state[g.key].trash.length,0);
 const button=document.getElementById('preview-batch');button.disabled=!picked.length;
 button.textContent=picked.length?'Preview '+picked.length+' group'+(picked.length===1?'':'s')+' ('+records+' to trash)':'Preview selected';
 const differ=groups.filter(g=>(g.content_warnings||[]).length||(g.size_warnings||[]).length).length;
 document.getElementById('count').textContent=shown().length+' groups shown, '+groups.length+' in all.'+(differ?' '+differ+' where one copy’s EPUB or PDF falls short of another’s; check those before choosing a keeper.':'');
}
/** The copies' EPUBs and PDFs side by side; a cell named in a content warning is highlighted. */
function contentsTable(g){
 const fmts=['EPUB','PDF'].filter(f=>g.books.some(b=>b.contents&&b.contents[f]));
 if(!fmts.length)return '';
 const num=n=>Number(n).toLocaleString('en'),kb=n=>n<1048576?Math.round(n/1024)+' KB':(n/1048576).toFixed(1)+' MB';
 const shared=(f,b)=>{const o=g.content_overlap&&g.content_overlap[f];if(!o)return '—';if(o.reference===b.id)return 'reference';const n=o.shared[b.id];return n===undefined?'—':Math.round(n*100)+'% with '+o.reference;};
 const rows={EPUB:[['Shared text',(p,b)=>shared('EPUB',b),'text'],['Words',p=>num(p.words),'words'],['Contents entries',p=>num(p.contents),'contents'],['Print pages mapped',p=>p.page_list?num(p.page_list):'none','page_list'],['Internal links',p=>num(p.links),'links'],['Images',p=>num(p.images)+' ('+kb(p.image_bytes)+')','images'],['Fonts',p=>kb(p.font_bytes)],['Markup',p=>kb(p.text_bytes)],['Ends like a sample',p=>p.sample?'yes':'no','sample']],
  PDF:[['Shared text',(p,b)=>shared('PDF',b),'text'],['Pages',p=>num(p.pages),'pages'],['Pages with text',p=>num(p.text_pages),'text_pages'],['Words',p=>num(p.words),'words'],['Bookmarks',p=>num(p.contents),'contents'],['Printed page numbers',p=>p.page_labels?'yes':'no'],['Internal links',p=>num(p.links),'links'],['Ends like a sample',p=>p.sample?'yes':'no','sample']]};
 const short=(b,f,measure)=>(g.content_warnings||[]).some(w=>w.format===f&&w.measure===measure&&w.copy===b.id);
 return '<details'+((g.content_warnings||[]).length?' open':'')+'><summary>Compare contents</summary>'+fmts.map(f=>'<div class="scroll"><table class="contents"><thead><tr><th>'+f+'</th>'+g.books.map(b=>'<th>'+esc(b.id)+'</th>').join('')+'</tr></thead><tbody>'+rows[f].map(([label,show,key])=>'<tr><th>'+esc(label)+'</th>'+g.books.map(b=>{const p=b.contents&&b.contents[f];return !p?'<td>—</td>':p.pending?'<td>checking…</td>':p.error?'<td class="short">unreadable</td>':'<td'+(short(b,f,key)?' class="short"':'')+'>'+esc(show(p,b))+'</td>';}).join('')+'</tr>').join('')+'</tbody></table></div>').join('')+'</details>';
}
function render() {
 document.getElementById('groups').innerHTML=shown().map(g=>{
  const n=groups.indexOf(g),s=state[g.key];
  const evidence=[...new Set(g.pairs.flatMap(p=>p.evidence))];
  const warnings=[...new Set(g.pairs.map(p=>p.edition_warning).filter(Boolean))].concat((g.content_warnings||[]).map(w=>w.message),g.size_warnings||[]);
  return '<section class="card pair"><h2><label><input type="checkbox" data-pick="'+n+'" '+(s.picked?'checked ':'')+(ready(g)?'':'disabled')+'> '+g.books.length+' records</label> · '+evidence.map(esc).join(' · ')+'</h2>'+(pending(g)?'<p class="note">Checking the '+esc(g.contents_pending.join(' and '))+' contents of these copies; this page updates when it is done. Choose a keeper after that.</p>':'')+warnings.map(w=>'<p class="warning">'+esc(w)+'</p>').join('')+(g.content_notes||[]).map(w=>'<p class="note">'+esc(w)+'</p>').join('')+'<div class="compare">'+g.books.map(b=>{
   const keep=b.id===s.keep,trash=s.trash.includes(b.id),clash=keep||trash?null:filingClash(g,b,s.trash),canTrash=trashable(g,s.keep,b)&&!clash;
   const looks=[b.shelves.length?'Shelves: '+b.shelves.join(', '):'On no public shelf',b.cover_colour===null?'no cover':b.cover_colour<5?'black-and-white cover':'colour cover'];
   const calibreLink=calibreWebUrl && b.library===writableLibrary ? '<p><a href="'+esc((calibreWebUrl.endsWith('/') ? calibreWebUrl.slice(0,-1) : calibreWebUrl)+'/book/'+b.calibre_id)+'" target="_blank" rel="noopener">Open this record in Calibre-Web</a></p>' : '';
   const refs=Object.entries(b.references).filter(([k,v])=>v).map(([k,v])=>k+': '+v).join(', ');
   const p=direct(g).get(pairKey(s.keep,b.id));
   const block=keep?null:filingBlock(g,s.keep,b);
   const why=keep?'':!canTrash?(referenced(b)?'Has quotes in corpus-mcp’s old quote store; it can only be the keeper.':!p?'Does not match the keeper directly; choose another keeper or resolve it separately.':!p.writable?'Not in the writable library with the keeper.':anchorBlock(s.keep,b)||(block?block.text:'')||clash):'';
   const am=trash&&b.anchor_moves?b.anchor_moves[s.keep]:null;
   const moves=trash?[b.references.tag_proposals?'tag proposal'+(g.books.find(k=>k.id===s.keep)?.references.tag_proposals?' (combined with the keeper’s)':''):null,filed(b)?'citekey and Zotero link':null,am&&(am.moves||am.orphaned)?(am.moves+am.orphaned)+' quote'+(am.moves+am.orphaned===1?'':'s')+(am.orphaned?' ('+am.orphaned+' already lost, to find again)':''):null].filter(Boolean):[];
   return '<div class="member'+(keep?' keep':trash?' trash':'')+'"><img class="cover" src="/api/books/'+encodeURIComponent(b.id)+'/cover" alt="" loading="lazy" onerror="this.remove()"><h3>'+bookLink(b.id,b.title)+'</h3><p>'+esc(b.id)+' · '+esc(b.authors.join('; '))+' · '+esc(b.year??'Year unknown')+'</p><p>Formats: '+esc(b.formats.join(', ')||'none')+' · '+esc(b.status)+(b.file_size?' · '+esc((b.file_size/1048576).toFixed(1))+' MiB':'')+'</p>'+(b.error?'<p class="warning">'+esc(b.error)+'</p>':'')+'<p>'+Object.entries(b.identifiers).map(([k,v])=>esc(k+': '+v)).join(' · ')+'</p><p>Saved references: '+esc(refs||'none')+'</p><p'+(b.cover_colour!==null&&b.cover_colour<5?' class="warning"':'')+'>'+esc(looks.join(' · '))+'</p>'+(b.id===g.suggested_keep?'<p class="note">Suggested keeper: it '+esc(g.suggested_because)+'.</p>':'')+calibreLink
    +'<p class="choice"><label><input type="radio" name="keep-'+n+'" data-keep="'+n+'" value="'+esc(b.id)+'" '+(keep?'checked':'')+'> Keep</label><label><input type="checkbox" data-trash="'+n+'" value="'+esc(b.id)+'" '+(trash?'checked ':'')+(canTrash?'':'disabled')+'> Trash</label></p>'+(why?'<p class="note">'+esc(why)+'</p>':'')+(trash?formatLines(g,s,b):'')+(moves.length?'<p class="note">Its '+esc(moves.join(' and '))+' move to the keeper.</p>':'')+'</div>';
  }).join('')+'</div>'+contentsTable(g)+'<details><summary>'+g.pairs.length+' match'+(g.pairs.length===1?'':'es')+'</summary><ul class="matches">'+g.pairs.map((p,i)=>'<li>'+esc(p.books[0].id)+' ↔ '+esc(p.books[1].id)+': '+p.evidence.map(esc).join(', ')+(p.dismissed?' · <em>reviewed: keep both</em>':'')+' <button data-dismiss="'+n+':'+i+'" '+(!canWrite?'disabled':'')+'>'+(p.dismissed?'Reopen':'Keep both')+'</button></li>').join('')+'</ul></details>'
   +(needsEdition(g,s.keep)?'<p><label><input type="checkbox" data-edition="'+n+'" '+(s.edition?'checked':'')+'> These records are the keeper’s edition: move their citekeys and Zotero links to it</label></p>':'')+'<p><label><input type="checkbox" data-conflicts="'+n+'" '+(s.conflicts?'checked':'')+'> Retain the keeper’s versions when records have different files in the same format</label></p><div class="actions"><button data-preview="'+n+'" '+(ready(g)?'':'disabled')+'>Preview this group</button>'+(!g.writable?'<span class="note">Only records in the writable library can be resolved.</span>':'')+'</div></section>';
 }).join('') || '<p>No duplicate candidates match. Previously reviewed pairs reappear if their metadata, file hash, or references change.</p>';
 updateBatch();
}
let pendingTimer=null;
async function load(){try{const data=await api('/api/duplicates?dismissed='+(document.getElementById('dismissed').checked?'1':'0'));groups=data.groups;calibreWebUrl=data.calibre_web_url;writableLibrary=data.writable_library;
 clearTimeout(pendingTimer);if(groups.some(pending))pendingTimer=setTimeout(()=>{if(!document.hidden)load();},10000);
 groups.forEach(init);
 document.getElementById('freshness').textContent=(data.last_scan?'Catalogue refreshed '+when(data.last_scan)+'. ':'No completed catalogue refresh yet. ')+'Reloading this page does not pull changes from Calibre.';render();}catch(e){document.getElementById('groups').textContent=e.message;}}
async function preview(list){
 const out=await post('/api/duplicates/preview',{groups:list.map(selection)});location.href='/admin/jobs/'+out.id;
}
document.getElementById('refresh-source').addEventListener('click',async()=>{
 if(refreshRunning)return;refreshRunning=true;
 const button=document.getElementById('refresh-source'),status=document.getElementById('refresh-status');button.disabled=true;
 try{
  const out=await post('/api/admin/jobs',{kind:'refresh',mode:'apply'});
  const link='<a href="/admin/jobs/'+out.id+'">Refresh job #'+out.id+'</a>';
  status.innerHTML='Pulling changes from Calibre and updating the catalogue… '+link;
  let job;
  do{await new Promise(resolve=>setTimeout(resolve,1000));job=await api('/api/admin/jobs/'+out.id);}while(job.status==='running');
  await load();
  status.innerHTML=job.status==='succeeded'?'Catalogue updated. '+link:'Refresh did not complete. '+link;
 }catch(e){status.textContent=e.message;}finally{refreshRunning=false;button.disabled=!canWrite;}
});
window.addEventListener('pageshow',e=>{if(e.persisted)load();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!refreshRunning)load();});
document.getElementById('search').addEventListener('input',render);
document.getElementById('dismissed').addEventListener('change',load);
const pick=filter=>{for(const g of shown())state[g.key].picked=filter(g)&&ready(g);render();};
document.getElementById('select-identical').addEventListener('click',()=>pick(g=>g.identical));
document.getElementById('select-all').addEventListener('click',()=>pick(()=>true));
document.getElementById('conflicts-all').addEventListener('change',e=>{for(const g of groups)state[g.key].conflicts=e.target.checked;render();});
document.getElementById('select-none').addEventListener('click',()=>{for(const g of groups)state[g.key].picked=false;render();});
document.getElementById('preview-batch').addEventListener('click',async e=>{
 const list=groups.filter(g=>state[g.key].picked&&ready(g));e.target.disabled=true;
 try{await preview(list);}catch(err){toast(err.message);e.target.disabled=false;}
});
document.getElementById('groups').addEventListener('change',e=>{
 const t=e.target,d=t.dataset;
 if(d.keep!==undefined){const g=groups[Number(d.keep)];state[g.key].keep=t.value;state[g.key].trash=pickTrash(g,t.value,g.books.map(b=>b.id));}
 else if(d.trash!==undefined){const s=state[groups[Number(d.trash)].key];s.trash=t.checked?[...s.trash,t.value]:s.trash.filter(id=>id!==t.value);}
 else if(d.pick!==undefined)state[groups[Number(d.pick)].key].picked=t.checked;
 else if(d.conflicts!==undefined)state[groups[Number(d.conflicts)].key].conflicts=t.checked;
 else if(d.edition!==undefined){const g=groups[Number(d.edition)],st=state[g.key];st.edition=t.checked;st.trash=pickTrash(g,st.keep,t.checked?[...new Set([...st.trash,...g.books.map(b=>b.id)])]:st.trash);}
 else return;
 render();
});
document.getElementById('groups').addEventListener('click',async e=>{
 const btn=e.target.closest('button');if(!btn)return;btn.disabled=true;
 try{
  if(btn.dataset.dismiss!==undefined){const [n,i]=btn.dataset.dismiss.split(':').map(Number),p=groups[n].pairs[i];await post('/api/duplicates/review',{ids:p.books.map(b=>b.id),fingerprint:p.fingerprint,reopen:p.dismissed});await load();}
  else if(btn.dataset.preview!==undefined)await preview([groups[Number(btn.dataset.preview)]]);
 }catch(err){toast(err.message);btn.disabled=false;}
});
ME.then(me=>{canWrite=me.can_write;document.getElementById('refresh-source').disabled=!canWrite;load();});`,
});
