'use strict';
const $=id=>document.getElementById(id);
let records=[],channels=[],channelTags=[],tasks=[],dailyTasks=[],channelDailyTasks=[],lastRefresh=null,lastRun=null,active=null,editing=null,refreshing=false,adding=false,reloading=false,deleting=false,toastTimer;
const fold=s=>String(s).trim().toLowerCase();
function normalizeTags(values){
 if(values==null)return [];
 if(!Array.isArray(values))throw Error('Invalid tags');
 const tags=[],seen=new Set();
 for(const value of values){
  if(typeof value!=='string'||value.trim().length>40||/[\x00-\x1f\x7f,]/.test(value))throw Error('Each tag must be 40 characters or fewer, with no commas.');
  const tag=value.trim();if(!tag||seen.has(fold(tag)))continue;seen.add(fold(tag));tags.push(tag);
 }
 if(tags.length>12)throw Error('Use a maximum of 12 tags.');
 return tags;
}
const parseTags=text=>normalizeTags(text.split(','));
const tagsForChannel=name=>channelTags.find(e=>fold(e.channel)===fold(name))?.tags||[];
function setChannelTags(name,tags){channelTags=channelTags.filter(e=>fold(e.channel)!==fold(name));if(tags.length)channelTags.push({channel:name,tags})}
function tagList(tags){const el=make('div','tag-list');for(const label of tags||[])el.append(make('span','tag-chip',label));return el}
function tagOptions(select,values){
 const current=select.value,unique=new Map();for(const tag of values)if(!unique.has(fold(tag)))unique.set(fold(tag),tag);
 select.replaceChildren(new Option('All tags',''));for(const [key,label] of [...unique].sort((a,b)=>a[1].localeCompare(b[1])))select.append(new Option(label,key));
 if(unique.has(current))select.value=current;
}
function matchesTag(tags,key){return !key||(tags||[]).some(t=>fold(t)===key)}

for(const r of records){if(!channels.some(c=>fold(c)===fold(r.channel)))channels.push(r.channel);if(!r.timeSource)r.timeSource='recorded'}
channels=channels.filter((x,i,a)=>typeof x==='string'&&x.trim()&&a.findIndex(c=>fold(c)===fold(x))===i);
let accountEmail=null;
let revision=0,cloudReady=false,saving=false,pending=null,conflict=false,savedBase=null;
function snapshot(){return {records,channels,channelTags,tasks,dailyTasks,channelDailyTasks,lastRefresh,lastRun}}
function cloneState(data){return JSON.parse(JSON.stringify(data))}
function normalizeWorkspace(data){
 return {records:(data.records||[]).map(projectPublication),channels:data.channels||[],channelTags:data.channelTags||[],tasks:data.tasks||[],dailyTasks:data.dailyTasks||[],channelDailyTasks:data.channelDailyTasks||[],lastRefresh:data.lastRefresh||null,lastRun:data.lastRun||null};
}
function applyState(obj){
 const data=normalizeWorkspace(obj.data);
 revision=obj.revision;({records,channels,channelTags,tasks,dailyTasks,channelDailyTasks,lastRefresh,lastRun}=data);savedBase=cloneState(snapshot());
 if(active&&!channels.some(name=>fold(name)===fold(active))){active=null;$('homeView').hidden=false;$('dailyTasksView').hidden=true;$('channelView').hidden=true;for(const button of document.querySelectorAll('#workspaceNav button'))button.classList.toggle('nav-active',button.dataset.section==='homeView')}
}
// Keep optimistic locking. Only combine changes that are independent; never
// replace another tab's edits with an older full-workspace snapshot.
function sameStateValue(a,b){
 if(a===b)return true;
 if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
 const ak=Object.keys(a),bk=Object.keys(b);
 return ak.length===bk.length&&ak.every(k=>Object.hasOwn(b,k)&&sameStateValue(a[k],b[k]));
}
function mergeWorkspaceChanges(base,local,remote){
 const choose=(before,mine,theirs,label)=>{
  if(sameStateValue(mine,before))return theirs;
  if(sameStateValue(theirs,before)||sameStateValue(mine,theirs))return mine;
  throw Error('Both tabs changed '+label+'.');
 };
 const merged={};
 for(const field of ['records','channels','channelTags','tasks','dailyTasks','lastRefresh','lastRun']){
  merged[field]=choose(base[field],local[field],remote[field],field);
 }
 const index=data=>new Map(data.channelDailyTasks.map(item=>[channelDayKey(item.channel,item.date),item]));
 const b=index(base),l=index(local),r=index(remote),names=new Map(merged.channels.map(name=>[fold(name),name]));
 const fields=['made','uploaded','note'],values=item=>({made:item?.made===true,uploaded:item?.uploaded===true,note:item?.note||''});
 merged.channelDailyTasks=[];
 for(const key of new Set([...b.keys(),...l.keys(),...r.keys()])){
  const [name,date]=JSON.parse(key),channel=names.get(name),before=values(b.get(key)),mine=values(l.get(key)),theirs=values(r.get(key));
  if(!channel){
   // A channel deleted elsewhere must not be resurrected by old checklist data.
   if((l.has(key)&&!sameStateValue(mine,before))||(r.has(key)&&!sameStateValue(theirs,before)))throw Error('A channel was removed while its checklist was edited.');
   continue;
  }
  const item={channel,date};
  for(const field of fields)item[field]=choose(before[field],mine[field],theirs[field],channel+' · '+date+' · '+field);
  if(!item.note)delete item.note;
  if(item.made||item.uploaded||item.note)merged.channelDailyTasks.push(item);
 }
 if(merged.channelDailyTasks.length>10000)throw Error('The merged channel checklist exceeds its size limit.');
 return cloneState(merged);
}

function status(label,notice=''){let el=$('cloudStatus');el.textContent=label;let n=$('cloudNotice');n.textContent=notice;n.hidden=!notice;$('cloudActions').hidden=!notice||!pending;$('retrySave').hidden=true}
function pauseConflict(message){
 conflict=true;pending=cloneState(snapshot());
 status('Save conflict',message+' Download a backup or copy your unsaved edits before reloading. Your existing database data has not been overwritten.');
}
async function flush(){
 if(saving||!pending||!cloudReady||conflict)return;
 saving=true;let retries=0;
 while(pending&&!conflict){
  const data=pending;pending=null;status('Saving to database…');
  try{
   const res=await fetch('/api/state',{method:'PUT',headers:{'Content-Type':'application/json','X-Ledger-Account':accountEmail},body:JSON.stringify({revision,data}),cache:'no-store'});
   if(res.status===401){pending=cloneState(snapshot());cloudReady=false;status('Session expired','Download a backup before reloading and signing in again.');break}
   if(res.status===409){
    if(++retries>3){pending=cloneState(snapshot());status('Not saved','The workspace is changing on another device. Retry saving in a moment.');$('retrySave').hidden=false;break}
    const latestRes=await fetch('/api/state',{headers:{'X-Ledger-Account':accountEmail},cache:'no-store'});
    if(latestRes.status===401||latestRes.status===409){pending=cloneState(snapshot());cloudReady=false;status('Session changed','Download a backup before reloading and signing in again.');break}
    if(!latestRes.ok)throw Error('Could not load latest state');
    const latest=await latestRes.json(),remote=normalizeWorkspace(latest.data);
    let merged;
    try{if(!savedBase)throw Error('No saved baseline is available.');merged=mergeWorkspaceChanges(savedBase,cloneState(snapshot()),remote)}
    catch(e){pauseConflict(e.message);break}
    applyState({revision:latest.revision,data:merged});savedBase=cloneState(remote);
    pending=cloneState(snapshot());render();continue;
   }
   if(!res.ok)throw Error('Save failed');
   const json=await res.json();revision=json.revision;savedBase=cloneState(data);retries=0;status('Saved to database');
  }catch{pending=cloneState(snapshot());status('Not saved','Database save could not be confirmed. Click Retry database save, or download a backup before closing.');$('retrySave').hidden=false;break}
 }
 saving=false;
}
function persist(){if(!cloudReady)return false;pending=cloneState(snapshot());flush();return true}
$('retrySave').onclick=()=>flush();
$('cloudBackupBtn').onclick=()=>backupRecords();
window.addEventListener('beforeunload',event=>{if(saving||pending){event.preventDefault();event.returnValue=''}});
async function loadCloud(){
 try{const res=await fetch('/api/state',{cache:'no-store',headers:{'X-Ledger-Account':accountEmail}});if(!res.ok)throw Error();const obj=await res.json();applyState(obj);cloudReady=true;$('trackerMain').hidden=false;$('workspaceNav').hidden=false;status('Saved to database');setRefresh();render();$('activityScroll').scrollLeft=$('activityScroll').scrollWidth}
 catch{status('Database unavailable','Could not load your database. Check Hostinger database settings and reload. No existing data was overwritten.')}
}
function importBackup(data){
 if(!data||!Array.isArray(data.channels)||!Array.isArray(data.records)||data.records.length>5000)throw Error('Invalid backup');
 const merged=records.map(r=>({...r})),names=[...channels],known=new Map(merged.map(r=>[r.videoId,r])),mergedTags=channelTags.map(e=>({channel:e.channel,tags:[...e.tags]}));
 for(const c of data.channels){if(typeof c!=='string'||!c.trim()||c.length>100)throw Error('Invalid channel');if(!names.some(n=>fold(n)===fold(c)))names.push(c)}
 let additions=0;
 for(const r of data.records){
  if(!r||!/^[-_A-Za-z0-9]{11}$/.test(r.videoId||'')||typeof r.id!=='string'||typeof r.channel!=='string'||!r.channel.trim()||!/^\d{4}-\d{2}-\d{2}$/.test(r.date||''))throw Error('Invalid video record');
  const tags=normalizeTags(r.tags);if(known.has(r.videoId)){const existing=known.get(r.videoId);existing.tags=normalizeTags([...(existing.tags||[]),...tags]);const observations=firstDayObservations(existing,Array.isArray(r.viewHistory)?r.viewHistory:[]);if(observations.length)existing.viewHistory=observations;continue;}
  const entry=projectPublication({...r,tags,id:crypto.randomUUID()});const observations=firstDayObservations(entry);if(observations.length)entry.viewHistory=observations;else delete entry.viewHistory;known.set(r.videoId,entry);merged.push(entry);additions++;if(!names.some(n=>fold(n)===fold(r.channel)))names.push(r.channel);
 }
 if(merged.length>5000||names.length>500)throw Error('Backup exceeds tracker size limit');
 if(data.channelTags!==undefined){
  if(!Array.isArray(data.channelTags)||data.channelTags.length>500)throw Error('Invalid channel tags');
  for(const entry of data.channelTags){
   if(!entry||typeof entry.channel!=='string')throw Error('Invalid tagged channel');
   const name=names.find(n=>fold(n)===fold(entry.channel));if(!name)throw Error('Tag refers to an unknown channel');
   const tags=normalizeTags(entry.tags),existing=mergedTags.find(e=>fold(e.channel)===fold(name));
   if(existing)existing.tags=normalizeTags([...existing.tags,...tags]);else if(tags.length)mergedTags.push({channel:name,tags});
  }
 }
 const mergedTasks=tasks.map(t=>({...t})),taskIds=new Set(mergedTasks.map(t=>t.id));
 if(data.tasks!==undefined){
  if(!Array.isArray(data.tasks)||data.tasks.length>500)throw Error('Invalid campaign tasks');
  for(const item of data.tasks){const task=normalizeTask(item);if(!taskIds.has(task.id)){taskIds.add(task.id);mergedTasks.push(task)}}
 }
 if(mergedTasks.length>500)throw Error('Maximum 500 campaign tasks allowed');
 const mergedDaily=new Map(dailyTasks.map(d=>[d.date,d]));
 if(data.dailyTasks!==undefined){
  if(!Array.isArray(data.dailyTasks)||data.dailyTasks.length>3660)throw Error('Invalid daily checklist');
  for(const item of data.dailyTasks){
   if(!validDailyEntry(item))throw Error('Invalid daily checklist entry');
   if(!mergedDaily.has(item.date)&&(item.made||item.uploaded))mergedDaily.set(item.date,{date:item.date,made:item.made,uploaded:item.uploaded});
  }
 }
 if(mergedDaily.size>3660)throw Error('Daily checklist exceeds size limit');
 const mergedChannelDaily=new Map(channelDailyTasks.map(d=>[channelDayKey(d.channel,d.date),d]));
 if(data.channelDailyTasks!==undefined){
  if(!Array.isArray(data.channelDailyTasks)||data.channelDailyTasks.length>10000)throw Error('Invalid channel checklist');
  for(const item of data.channelDailyTasks){
   if(!validDailyEntry(item)||typeof item.channel!=='string'||(item.note!==undefined&&(typeof item.note!=='string'||item.note.length>250)))throw Error('Invalid channel checklist entry');
   const channel=names.find(n=>fold(n)===fold(item.channel));if(!channel)throw Error('Checklist channel does not exist');
   const key=channelDayKey(channel,item.date),note=(item.note||'').trim(),existing=mergedChannelDaily.get(key);if(!existing&&(item.made||item.uploaded||note))mergedChannelDaily.set(key,{channel,date:item.date,made:item.made,uploaded:item.uploaded,...(note?{note}:{})});else if(existing&&note&&!existing.note)mergedChannelDaily.set(key,{...existing,note});
  }
 }
 if(mergedChannelDaily.size>10000)throw Error('Channel checklist exceeds size limit');
 records=merged;channels=names;channelTags=mergedTags;tasks=mergedTasks;dailyTasks=[...mergedDaily.values()];channelDailyTasks=[...mergedChannelDaily.values()];
 if(!lastRefresh&&data.lastRefresh)lastRefresh=data.lastRefresh;if(!lastRun&&data.lastRun)lastRun=data.lastRun;
 persist();render();toast('Imported '+additions+' videos and available campaign tasks. Existing records kept.');
}
$('importBtn').onclick=()=>$('importFile').click();
$('importFile').onchange=async()=>{const f=$('importFile').files[0];if(!f)return;try{if(f.size>2000000)throw Error('Backup is too large');importBackup(JSON.parse(await f.text()))}catch(e){toast('Import failed: '+e.message,true)}finally{$('importFile').value=''}};
function dateKey(d=new Date()){return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')}
function timeKey(d=new Date()){return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0')}
function backDate(n){let d=new Date();d.setDate(d.getDate()-n);return dateKey(d)}
function dateText(v){return v?new Date(v+'T12:00:00').toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'}):'Date unavailable'}
function timeText(v){if(!v)return 'Time unavailable';const [h,m]=v.split(':').map(Number);return (h%12||12)+':'+String(m).padStart(2,'0')+' '+(h<12?'AM':'PM')}
const formatNum=n=>new Intl.NumberFormat('en-IN').format(n),stamp=v=>new Date(v).toLocaleString('en-IN',{day:'numeric',month:'short',hour:'numeric',minute:'2-digit'});
function idFromUrl(str){try{const u=new URL(str);if(!['https:','http:'].includes(u.protocol))return null;let p=u.pathname.split('/').filter(Boolean),id;if(['youtu.be','www.youtu.be'].includes(u.hostname))id=p[0];else if(['youtube.com','www.youtube.com','m.youtube.com','music.youtube.com','youtube-nocookie.com','www.youtube-nocookie.com'].includes(u.hostname)){id=p[0]==='watch'?u.searchParams.get('v'):['shorts','live','embed','v'].includes(p[0])?p[1]:null}return /^[A-Za-z0-9_-]{11}$/.test(id||'')?id:null}catch{return null}}
function toast(message,error=false){let t=$('toast');t.textContent=message;t.className='toast'+(error?' error':'');t.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>t.hidden=true,5500)}
function make(tag,cls,txt){let el=document.createElement(tag);if(cls)el.className=cls;if(txt!==undefined)el.textContent=txt;return el}
const refreshIcon='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20 11a8 8 0 1 0-2.4 6M20 4v7h-7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const icons={edit:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 20h4L20 8l-4-4L4 16zM14 6l4 4"/></svg>',del:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg>'};
function avatar(name){let words=name.trim().split(/\s+/);return (words.length>1?words[0][0]+words[1][0]:name.slice(0,2)).toUpperCase()}
function setRefresh(text='Refresh all views'){for(const b of document.querySelectorAll('.refresh')){b.disabled=refreshing||reloading||deleting;b.innerHTML=refreshIcon+'<span></span>';b.lastElementChild.textContent=text;if(refreshing||reloading)b.firstElementChild.classList.add('spinner')}}
function channelRecords(name){return records.filter(r=>fold(r.channel)===fold(name))}
function showHome(){closeChannelNote();active=null;$('dailyTasksView').hidden=true;for(const button of document.querySelectorAll('#workspaceNav button'))button.classList.toggle('nav-active',button.dataset.section==='homeView');$('homeView').hidden=false;$('channelView').hidden=true;render();$('activityScroll').scrollLeft=$('activityScroll').scrollWidth;window.scrollTo(0,0)}
function openChannel(name){active=name;$('dailyTasksView').hidden=true;for(const button of document.querySelectorAll('#workspaceNav button'))button.classList.toggle('nav-active',button.dataset.section==='channelsSection');$('homeView').hidden=true;$('channelView').hidden=false;$('search').value='';$('dateFilter').value='all';$('customDate').hidden=true;$('videoError').hidden=true;$('videoUrl').value='';$('videoTagInput').value='';$('videoTagFilter').value='';$('selectedName').textContent=name;$('selectedAvatar').textContent=avatar(name);render();window.scrollTo(0,0)}
let activityDate=null;
function dailyEntries(data,days,now=new Date()){
 const buckets=new Map();
 for(let offset=days-1;offset>=0;offset--){const date=new Date(now);date.setDate(date.getDate()-offset);const key=dateKey(date);buckets.set(key,{date:key,videos:0,channels:new Map()})}
 for(const r of data){const bucket=buckets.get(r.date);if(!bucket||!r.channel||r.timeSource==='logged')continue;const key=fold(r.channel);bucket.videos++;bucket.channels.set(key,(bucket.channels.get(key)||0)+1)}
 return [...buckets.values()];
}
function dailyDetail(bucket){
 const now=dateKey();$('dayDetailTitle').textContent=bucket.date===now?'Today · '+dateText(bucket.date):dateText(bucket.date);
 $('dayDetailSummary').textContent=bucket.videos+' video'+(bucket.videos===1?'':'s')+' · '+bucket.channels.size+' channel'+(bucket.channels.size===1?'':'s')+' posted';
 let container=$('dailyChannelList');container.replaceChildren();
 const all=channels.slice().sort((a,b)=>(bucket.channels.get(fold(b))||0)-(bucket.channels.get(fold(a))||0)||a.localeCompare(b));
 if(!all.length){container.append(make('p','muted','Add a channel to start your daily activity.'));return}
 for(const name of all){const n=bucket.channels.get(fold(name))||0,row=make('div','daily-channel-row'+(n?' posted':''));row.append(make('strong','',name),make('span','',n?n+' video'+(n===1?'':'s'):'Not posted'));container.append(row)}
}
function renderActivity(){
 const days=Number($('activityRange').value)||7,entries=dailyEntries(records,days),today=entries[entries.length-1];
 $('todayPosted').textContent=today.channels.size;$('todayChannelCoverage').textContent='of '+channels.length+' channels';$('todayUploads').textContent=today.videos;
 $('activeDays').textContent=entries.filter(d=>d.videos>0).length;$('periodCount').textContent='of '+days+' days';
 if(!entries.some(d=>d.date===activityDate))activityDate=today.date;
 const max=Math.max(1,...entries.map(d=>d.videos)),step=Math.max(1,Math.ceil(max/4)),top=step*Math.max(2,Math.ceil(max/step))+step;
 const axis=$('activityAxis'),lines=$('activityGrid'),cols=$('activityDays'),chart=$('activityChart');
 chart.style.setProperty('--chart-min',Math.max(440,days*54+38)+'px');cols.style.setProperty('--days',days);
 axis.replaceChildren();lines.replaceChildren();cols.replaceChildren();
 for(let tick=0;tick<=top;tick+=step){let label=make('span','',String(tick)),line=make('i'),bottom=(tick/top*100)+'%';label.style.bottom=bottom;line.style.bottom=bottom;axis.append(label);lines.append(line)}
 const weekday=new Intl.DateTimeFormat('en-IN',{weekday:'short'}),shortDate=new Intl.DateTimeFormat('en-IN',{day:'numeric',month:'short'});
 for(const entry of entries){const d=new Date(entry.date+'T12:00:00'),button=make('button','day-bar');button.type='button';button.setAttribute('aria-pressed',String(activityDate===entry.date));button.setAttribute('aria-label',dateText(entry.date)+': '+entry.videos+' videos, '+entry.channels.size+' channels');
 const pair=make('div','bar-pair');for(const [value,cls] of [[entry.videos,'bar'],[entry.channels.size,'bar channel']]){const bar=make('span',cls);bar.style.height=(value/top*100)+'%';if(value)bar.append(make('strong','',String(value)));pair.append(bar)}
 button.append(pair,make('span','day-name',entry.date===today.date?'Today':weekday.format(d)),make('span','day-date',shortDate.format(d)));button.onclick=()=>{activityDate=entry.date;for(const [i,b] of [...cols.children].entries())b.setAttribute('aria-pressed',String(entries[i].date===activityDate));dailyDetail(entry)};cols.append(button)}
 dailyDetail(entries.find(d=>d.date===activityDate)||today);
}
$('activityRange').onchange=()=>{activityDate=null;renderActivity();$('activityScroll').scrollLeft=$('activityScroll').scrollWidth};
function recentDay(data,date){
 const list=data.filter(r=>r.date===date&&r.timeSource!=='logged').sort((a,b)=>(b.time||'').localeCompare(a.time||'')||(b.created||0)-(a.created||0));
 const known=list.filter(r=>Number.isFinite(r.views));
 return {list,known:known.length,total:known.reduce((sum,r)=>sum+r.views,0),channels:new Set(list.map(r=>fold(r.channel))).size};
}
let matrixEnd=dateKey();
function matrixDates(end,days){
 const last=new Date(end+'T12:00:00'),result=[];
 for(let i=days-1;i>=0;i--){const day=new Date(last);day.setDate(day.getDate()-i);result.push(dateKey(day))}
 return result;
}
function matrixGroups(data,dates){
 const groups=new Map(),valid=new Set(dates);
 for(const r of data){
  if(r.timeSource==='logged'||!valid.has(r.date))continue;
  const key=fold(r.channel)+'|'+r.date;
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(r);
 }
 return groups;
}
function renderChannelMatrix(){
 const days=Number($('matrixRange').value)||7,dates=matrixDates(matrixEnd,days),groups=matrixGroups(records,dates),head=$('matrixHead'),body=$('matrixBody');
 head.replaceChildren();body.replaceChildren();
 const names=make('th','matrix-channel-label','Channel');names.scope='col';head.append(names);
 const today=dateKey();
 for(const date of dates){
  const cell=make('th',date===today?'matrix-today':'');cell.scope='col';
  cell.append(make('strong','',date===today?'Today':new Intl.DateTimeFormat('en-IN',{weekday:'short'}).format(new Date(date+'T12:00:00'))),make('small','',dateText(date)));head.append(cell)
 }
 for(const channel of channels){
  const tr=make('tr'),name=make('th','matrix-channel');name.scope='row';
  const button=make('button','matrix-channel-link',channel);button.type='button';button.onclick=()=>openChannel(channel);name.append(button);tr.append(name);
  for(const date of dates){
   const list=(groups.get(fold(channel)+'|'+date)||[]).slice().sort((a,b)=>(a.time||'').localeCompare(b.time||''));
   const cell=make('td',(list.length?'matrix-posted':'matrix-empty')+(date===today?' matrix-today':''));
   if(!list.length){cell.textContent='—';cell.setAttribute('aria-label','No recorded publication');tr.append(cell);continue}
   cell.append(make('strong','matrix-count',list.length+' video'+(list.length===1?'':'s')));
   const known=list.filter(r=>Number.isSafeInteger(r.views)&&r.views>=0);
   cell.append(make('span','matrix-views',known.length?formatNum(known.reduce((n,r)=>n+r.views,0))+' views'+(known.length<list.length?' (partial)':''):'Views unavailable'));
   for(const r of list){
    const link=make('a','matrix-time',r.time?timeText(r.time):'Time unavailable');link.href='https://www.youtube.com/watch?v='+r.videoId;link.target='_blank';link.rel='noopener noreferrer';link.title=r.title||r.videoId;link.setAttribute('aria-label',(r.title||'Video')+' · '+(r.time?timeText(r.time):'Time unavailable'));cell.append(link)
   }
   tr.append(cell)
  }
  body.append(tr)
 }
 $('matrixEmpty').hidden=channels.length>0;$('matrixTableWrap').hidden=!channels.length;$('matrixNext').disabled=matrixEnd>=today;
 $('matrixPeriod').textContent=dateText(dates[0])+' – '+dateText(dates.at(-1));
 const unknown=records.filter(r=>r.timeSource==='logged').length;
 $('matrixNote').textContent=(unknown?unknown+' video'+(unknown===1?' has':'s have')+' no confirmed publication date and '+(unknown===1?'is':'are')+' excluded. ':'')+'Times use '+Intl.DateTimeFormat().resolvedOptions().timeZone+'. Views are latest saved totals.';
 if(!$('matrixAnalytics').hidden)renderTrackerAnalytics();
}
let analyticsMode='daily',analyticsDate=null,analyticsRefreshMetric='views',analyticsVideoPage=0,analyticsRefreshPage=0;
function trackerGraphData(data,dates){
 const valid=new Set(dates),videos=data.filter(r=>r.timeSource!=='logged'&&valid.has(r.date));
 const daily=dates.map(date=>{
  const list=videos.filter(r=>r.date===date),known=list.filter(r=>Number.isSafeInteger(r.views)&&r.views>=0);
  return {date,list,count:list.length,known:known.length,views:known.length?known.reduce((sum,r)=>sum+r.views,0):null};
 });
 const refresh=data.map(r=>{
  const delta=!r.unavailable&&Number.isSafeInteger(r.delta)?r.delta:null;
  const views=Number.isSafeInteger(r.views)&&r.views>=0?r.views:null;
  return {record:r,views,delta,previous:views!==null&&delta!==null&&Number.isSafeInteger(views-delta)&&views-delta>=0?views-delta:null};
 });
 return {daily,refresh};
}
function graphMetric(label,value){const item=make('div','analytics-stat');item.append(make('span','',label),make('strong','',value));return item}
function graphVideoLabel(r){return (r.title||r.videoId)+' · '+r.channel}
function chronologicalVideos(a,b){return (a.date+'T'+(a.time||'')).localeCompare(b.date+'T'+(b.time||''))||(a.created||0)-(b.created||0)||String(a.videoId).localeCompare(String(b.videoId))}
function graphNumber(n){return Number.isFinite(n)?formatNum(n):'—'}
function graphShortDate(date){return new Intl.DateTimeFormat('en-IN',{day:'numeric',month:'short'}).format(new Date(date+'T12:00:00'))}
function trendBounds(series){
 const values=series.flatMap(s=>s.values).filter(Number.isFinite),rawMin=Math.min(0,...values),rawMax=Math.max(0,...values);
 const span=rawMax-rawMin||1,base=10**Math.floor(Math.log10(span/4)),ratio=span/4/base,step=Math.max(1,(ratio<=1?1:ratio<=2?2:ratio<=5?5:10)*base);
 const min=Math.floor(rawMin/step)*step,max=Math.max(min+step,Math.ceil(rawMax/step)*step);
 return {min,max,step};
}
// A responsive numerical line plot with real points only. Missing counts
// break the line rather than implying zero or an interpolated observation.
function drawTrendChart(canvas,points,series,index){
 const width=Math.max(570,canvas.clientWidth||860),height=310,dpr=Math.min(2,typeof devicePixelRatio==='number'?devicePixelRatio:1);
 canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr);
 const ctx=canvas.getContext('2d');if(!ctx)return null;
 ctx.scale(dpr,dpr);
 const {min,max,step}=trendBounds(series),left=80,right=width-26,top=22,bottom=height-42;
 const x=i=>points.length===1?(left+right)/2:left+i/Math.max(1,points.length-1)*(right-left),y=v=>bottom-(v-min)/(max-min)*(bottom-top);
 ctx.font='11px system-ui';ctx.textAlign='right';ctx.textBaseline='middle';ctx.fillStyle='#5e6164';ctx.lineWidth=1;
 for(let v=min;v<=max;v+=step){const py=y(v);ctx.strokeStyle=v===0?'#dedfdb':'#dedfdb';ctx.beginPath();ctx.moveTo(left,py);ctx.lineTo(right,py);ctx.stroke();ctx.fillText(new Intl.NumberFormat('en-IN',{notation:'compact',maximumFractionDigits:1}).format(v),left-10,py)}
 ctx.textAlign='center';const every=Math.max(1,Math.ceil(points.length/Math.max(2,Math.floor((right-left)/78))));
 for(let i=0;i<points.length;i++)if(i%every===0||i===points.length-1&&i%every>every/2){ctx.fillText(points[i].label,x(i),bottom+20)}
 if(Number.isInteger(index)&&index>=0&&index<points.length){ctx.strokeStyle='#dedfdb';ctx.setLineDash([4,4]);ctx.beginPath();ctx.moveTo(x(index),top);ctx.lineTo(x(index),bottom);ctx.stroke();ctx.setLineDash([])}
 for(const line of series){
  ctx.strokeStyle=line.color;ctx.fillStyle=line.color;ctx.lineWidth=2.6;ctx.lineJoin='round';ctx.lineCap='round';ctx.setLineDash(line.dashed?[5,4]:[]);ctx.beginPath();let previous=false;
  line.values.forEach((v,i)=>{if(!Number.isFinite(v)){previous=false;return}if(previous)ctx.lineTo(x(i),y(v));else ctx.moveTo(x(i),y(v));previous=true});ctx.stroke();ctx.setLineDash([]);
  line.values.forEach((v,i)=>{if(!Number.isFinite(v))return;ctx.beginPath();ctx.arc(x(i),y(v),i===index?5:3.2,0,Math.PI*2);ctx.fill();if(i===index){ctx.strokeStyle='#ffffff';ctx.lineWidth=1.5;ctx.stroke()}});
 }
 return {width,left,right};
}
function appendTrend(container,title,points,series,selected,onSelect){
 const section=make('section','analytics-trend');section.append(make('h3','analytics-subhead',title));container.append(section);
 if(!points.length){section.append(make('p','analytics-empty','No videos in this selection.'));return}
 const legend=make('div','trend-legend');
 for(const line of series){const item=make('span','trend-legend-item'),swatch=make('i','trend-swatch'+(line.dashed?' dashed':''));swatch.style.borderColor=line.color;item.append(swatch,make('span','',line.name));legend.append(item)}
 section.append(legend);
 const scroll=make('div','trend-scroll'),canvas=make('canvas','analytics-line');canvas.setAttribute('role','img');canvas.setAttribute('aria-label',title+' line chart. Exact values are listed below.');scroll.append(canvas);section.append(scroll);
 const detail=make('div','trend-readout');detail.setAttribute('aria-live','polite');section.append(detail);
 let index=Math.max(0,Math.min(points.length-1,selected??points.length-1)),geometry;
 const update=i=>{
  index=Math.max(0,Math.min(points.length-1,i));geometry=drawTrendChart(canvas,points,series,index);
  detail.replaceChildren(make('strong','',points[index].detail),...series.map(line=>make('span','',line.name+': '+graphNumber(line.values[index]))));
  if(points[index].note)detail.append(make('small','',points[index].note));
 };
 update(index);
 canvas.tabIndex=0;canvas.onkeydown=event=>{if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();update(index+(event.key==='ArrowRight'?1:-1))}else if(event.key==='Enter'&&onSelect){event.preventDefault();onSelect(index)}};
 const pointerIndex=event=>{if(!geometry)return index;const rect=canvas.getBoundingClientRect();if(!rect.width)return index;const measured=(event.clientX-rect.left)/rect.width*geometry.width;return Math.round((measured-geometry.left)/(geometry.right-geometry.left)*(points.length-1))};
 canvas.onpointermove=event=>{if(event.pointerType==='mouse')update(pointerIndex(event))};canvas.onclick=event=>{update(pointerIndex(event));if(onSelect)onSelect(index)};
 const data=make('details','analytics-data');data.append(make('summary','','View exact values'));
 const table=make('table','analytics-data-table'),header=make('thead'),heading=make('tr');heading.append(make('th','','Date / video'),...series.map(line=>make('th','',line.name)));header.append(heading);table.append(header);
 const body=make('tbody');points.forEach((point,i)=>{const row=make('tr');row.append(make('td','',point.detail),...series.map(line=>make('td','',graphNumber(line.values[i]))));body.append(row)});table.append(body);data.append(table);section.append(data);
}
function chartPager(content,total,page,onPage){
 const size=30,last=Math.max(1,Math.ceil(total/size));page=Math.max(0,Math.min(last-1,page));
 if(last>1){
  const row=make('div','trend-pager'),prev=make('button','button','Previous'),next=make('button','button','Next');prev.type=next.type='button';prev.disabled=page===0;next.disabled=page===last-1;prev.onclick=()=>onPage(page-1);next.onclick=()=>onPage(page+1);row.append(prev,make('span','',String(page*size+1)+'–'+Math.min(total,(page+1)*size)+' of '+total+' videos'),next);content.append(row)
 }
 return {offset:page*size,end:(page+1)*size};
}
function renderTrackerAnalytics(){
 const dates=matrixDates(matrixEnd,Number($('matrixRange').value)||7),data=trackerGraphData(records,dates),summary=$('analyticsSummary'),content=$('analyticsContent'),desc=$('analyticsDescription');
 summary.replaceChildren();content.replaceChildren();
 for(const [id,mode] of [['analyticsDaily','daily'],['analyticsRefresh','refresh']]){$(id).classList.toggle('active',analyticsMode===mode);$(id).setAttribute('aria-pressed',String(analyticsMode===mode))}
 if(analyticsMode==='daily'){
  const all=data.daily.flatMap(d=>d.list),known=all.filter(r=>Number.isSafeInteger(r.views)&&r.views>=0);
  summary.append(graphMetric('Published videos',formatNum(all.length)),graphMetric('Latest saved views',known.length?formatNum(known.reduce((n,r)=>n+r.views,0)):'—'),graphMetric('View coverage',known.length+' / '+all.length));
  desc.textContent='Latest cumulative views grouped by publication date, not views earned that day. Select a date to compare its videos.';
  if(!dates.includes(analyticsDate)){analyticsDate=data.daily.findLast(d=>d.count)?.date||dates.at(-1);analyticsVideoPage=0}
  const pick=i=>{analyticsDate=dates[i];analyticsVideoPage=0;renderTrackerAnalytics()};
  appendTrend(content,'Views by publication day',data.daily.map(d=>({label:graphShortDate(d.date),detail:dateText(d.date),note:d.count+' video'+(d.count===1?'':'s')+' · '+d.known+' with views'})),[{name:'Saved views',color:'#51435f',values:data.daily.map(d=>d.count?d.views:0)}],dates.indexOf(analyticsDate),pick);
  const selector=make('div','trend-date-selector'),label=make('label','','Videos on'),select=make('select');select.setAttribute('aria-label','Select publication date');dates.forEach(date=>{const option=make('option','',dateText(date));option.value=date;select.append(option)});select.value=analyticsDate;select.onchange=()=>pick(dates.indexOf(select.value));label.append(select);selector.append(label);content.append(selector);
  const day=data.daily.find(d=>d.date===analyticsDate),list=(day?.list||[]).slice().sort(chronologicalVideos),page=chartPager(content,list.length,analyticsVideoPage,p=>{analyticsVideoPage=p;renderTrackerAnalytics()}),shown=list.slice(page.offset,page.end);
  appendTrend(content,'Videos · '+dateText(analyticsDate),shown.map((r,i)=>({label:r.time?timeText(r.time):'#'+(page.offset+i+1),detail:graphVideoLabel(r)})),[{name:'Saved views',color:'#51435f',values:shown.map(r=>Number.isSafeInteger(r.views)&&r.views>=0?r.views:null)}]);
 }else{
  const sorted=data.refresh.slice().sort((a,b)=>chronologicalVideos(a.record,b.record)),comparable=sorted.filter(d=>d.delta!==null),net=comparable.reduce((n,d)=>n+d.delta,0);
  summary.append(graphMetric('Last refresh',lastRun?.at?stamp(lastRun.at):'Not run'),graphMetric('View change',comparable.length?(net>0?'+':'')+formatNum(net):'—'),graphMetric('Comparable videos',comparable.length+' / '+records.length));
  desc.textContent='All tracked videos in publication order. Compare latest saved views with the previous successful count, or switch to change. Each point is a video, not a refresh timestamp.';
  const selector=make('div','analytics-tabs analytics-metric-switch');
  for(const [key,label] of [['views','Latest vs previous'],['delta','View change']]){
   const button=make('button','button'+(analyticsRefreshMetric===key?' active':''),label);button.type='button';button.setAttribute('aria-pressed',String(analyticsRefreshMetric===key));button.onclick=()=>{analyticsRefreshMetric=key;renderTrackerAnalytics()};selector.append(button);
  }
  content.append(selector);
  const byViews=analyticsRefreshMetric==='views',page=chartPager(content,sorted.length,analyticsRefreshPage,p=>{analyticsRefreshPage=p;renderTrackerAnalytics()}),shown=sorted.slice(page.offset,page.end);
  const points=shown.map((d,i)=>({label:'#'+(page.offset+i+1),detail:graphVideoLabel(d.record),note:(d.views===null?'Views unavailable':formatNum(d.views)+' saved views')+(d.record.unavailable?' · refresh failed':d.delta===null?' · baseline or not refreshed':' · '+(d.delta>0?'+':'')+formatNum(d.delta)+' since refresh')}));
  const series=byViews?[{name:'Latest views',color:'#51435f',values:shown.map(d=>d.views)},{name:'Previous views',color:'#777c78',dashed:true,values:shown.map(d=>d.previous)}]:[{name:'View change',color:'#51435f',values:shown.map(d=>d.delta)}];
  appendTrend(content,byViews?'Latest saved views per video':'View change per video',points,series);
 }
}
function setAnalyticsOpen(open){
 $('matrixAnalytics').hidden=!open;$('matrixGraphToggle').setAttribute('aria-expanded',String(open));$('matrixGraphToggle').textContent=open?'Hide graph':'Show graph';if(open)renderTrackerAnalytics();
}
$('matrixGraphToggle').onclick=()=>setAnalyticsOpen($('matrixAnalytics').hidden);$('analyticsClose').onclick=()=>setAnalyticsOpen(false);
for(const [id,mode] of [['analyticsDaily','daily'],['analyticsRefresh','refresh']])$(id).onclick=()=>{analyticsMode=mode;renderTrackerAnalytics()};
function shiftMatrix(direction){
 const days=Number($('matrixRange').value)||7,day=new Date(matrixEnd+'T12:00:00');day.setDate(day.getDate()+direction*days);matrixEnd=dateKey(day);if(matrixEnd>dateKey())matrixEnd=dateKey();renderChannelMatrix();
}
$('matrixRange').onchange=renderChannelMatrix;$('matrixPrev').onclick=()=>shiftMatrix(-1);$('matrixNext').onclick=()=>shiftMatrix(1);$('matrixToday').onclick=()=>{matrixEnd=dateKey();renderChannelMatrix()};
function renderRecent(){
 for(const [prefix,date] of [['recentToday',dateKey()],['recentYesterday',backDate(1)]]){
  const day=recentDay(records,date);
  $(prefix+'Date').textContent=dateText(date);
  $(prefix+'Views').textContent=day.known?formatNum(day.total):'—';
  $(prefix+'Summary').textContent=day.list.length+' video'+(day.list.length===1?'':'s')+' · '+day.channels+' channel'+(day.channels===1?'':'s')+' · '+day.known+'/'+day.list.length+' view counts known';
  const list=$(prefix+'List');list.replaceChildren();
  if(!day.list.length){list.append(make('div','recent-empty','No videos recorded for this day.'));continue}
  for(const r of day.list){
   const row=make('div','recent-row'),video=make('div','recent-video'),img=make('img');img.src='https://i.ytimg.com/vi/'+r.videoId+'/mqdefault.jpg';img.alt='';img.loading='lazy';
   const info=make('div','recent-info'),a=make('a','',r.title||'Untitled video');a.href='https://www.youtube.com/watch?v='+r.videoId;a.target='_blank';a.rel='noopener noreferrer';
   const source=['youtube','youtube-api'].includes(r.timeSource)?'YouTube publication time':r.timeSource==='youtube-date'?'YouTube publication date only':r.timeSource==='logged'?'Logged time · actual publish time unavailable':'Recorded upload time';
   info.append(a,make('span','channel-line',r.channel),tagList(r.tags),make('span','time-line',r.time?timeText(r.time):'Exact time unavailable'),make('span','time-source',source));
   if(!r.time&&Number.isFinite(r.created)){const logged=new Date(r.created);if(!Number.isNaN(logged.valueOf()))info.append(make('span','time-source','Logged '+stamp(r.created)))}
   video.append(img,info);
   const views=make('div','recent-views');views.append(make('strong','',Number.isFinite(r.views)?formatNum(r.views):'—'),make('span','','views'));
   if(r.unavailable)views.append(make('span','',Number.isFinite(r.views)?'Saved · refresh failed':'Refresh unavailable'));
   else if(r.updated)views.append(make('span','','Updated '+stamp(r.updated)));
   else views.append(make('span','','Not refreshed'));
   row.append(video,views);list.append(row);
  }
 }
 let zone='local time';try{zone=Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll('_',' ')}catch{}
 $('recentNote').textContent='Times shown in '+zone+'. Totals are the latest cumulative views of videos posted on each date, not views gained during that date. Refresh updates saved counts.';
}
function renderRefreshReport(){
 const val=$('refreshDelta'),caption=$('refreshDeltaCaption'),time=$('refreshRunTime'),detail=$('refreshRunDetail');
 val.className='';if(!lastRun){val.textContent='—';caption.textContent='Refresh once to establish a baseline.';time.textContent='No completed refresh yet.';detail.textContent='';return}
 const delta=lastRun.delta;val.textContent=lastRun.compared?(delta>0?'+':'')+formatNum(delta):'—';if(lastRun.compared)val.className=delta>0?'positive':delta<0?'negative':'';
 caption.textContent=lastRun.compared?'Net change across '+lastRun.compared+' comparable video'+(lastRun.compared===1?'':'s'):'No previous view counts to compare';
 time.textContent='Last refresh attempt: '+stamp(lastRun.at);
 detail.textContent=lastRun.refreshed+' updated · '+lastRun.baseline+' first-time count'+(lastRun.baseline===1?'':'s')+' · '+lastRun.failed+' unavailable';
}
const taskStatuses={todo:'To do',doing:'In progress',done:'Completed'};
const linkIcon='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 5h6v6M19 5l-9 9M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/></svg>';
function normalizeTask(input){
 if(!input||typeof input.id!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(input.id)||typeof input.name!=='string'||!input.name.trim()||input.name.trim().length>120||!['todo','doing','done'].includes(input.status))throw Error('Enter a valid task name and status.');
 let link='';
 if(input.link!==undefined&&input.link!==''){
  if(typeof input.link!=='string'||input.link.length>2048)throw Error('Invalid link.');
  try{const url=new URL(input.link.trim());if(!['http:','https:'].includes(url.protocol)||url.username||url.password||!url.hostname||url.href.length>2048)throw Error();link=url.href}catch{throw Error('Enter a valid HTTP or HTTPS link.')}
 }
 for(const [field,max] of [['channel',100],['note',250]])if(input[field]!==undefined&&(typeof input[field]!=='string'||input[field].length>max))throw Error('Invalid task '+field+'.');
 const channel=(input.channel||'').trim(),note=(input.note||'').trim();
 return {id:input.id,name:input.name.trim(),link,tags:normalizeTags(input.tags),status:input.status,created:Number.isSafeInteger(input.created)&&input.created>=0?input.created:Date.now(),...(channel?{channel}:{}),...(note?{note}:{})};
}
function canEditTask(){if(!cloudReady||conflict||reloading||deleting){toast('Wait for the workspace to finish loading or resolve the save conflict.',true);return false}return true}
function renderTasks(){
 const done=tasks.filter(t=>t.status==='done').length;$('taskProgress').textContent=done+' of '+tasks.length+' complete';
 tagOptions($('taskTagFilter'),tasks.flatMap(t=>t.tags||[]));
 const options=$('taskChannelOptions');options.replaceChildren(...channels.map(name=>new Option(name,name)));
 const query=fold($('taskSearch').value),filter=$('taskStatusFilter').value,tag=$('taskTagFilter').value;
 const visible=tasks.filter(t=>(filter==='all'||t.status===filter)&&matchesTag(t.tags,tag)&&(!query||fold([t.name,t.channel,t.note,...(t.tags||[])].join(' ')).includes(query))).sort((a,b)=>(a.status==='done')-(b.status==='done')||b.created-a.created);
 $('taskTable').hidden=!visible.length;$('taskEmpty').hidden=!!visible.length;
 $('taskEmpty').replaceChildren(make('strong','',tasks.length?'No matching tasks':'No tasks yet'),document.createTextNode(tasks.length?'Try a different search, status or tag.':'Add your first campaign or work item.'));
 const rows=$('taskRows');rows.replaceChildren();
 for(const task of visible){
  const row=make('tr'),name=make('td','task-name'),statusCell=make('td'),selection=make('select','task-status');
  name.append(make('div','task-title',task.name));
  if(task.channel)name.append(make('div','task-channel',task.channel));
  if(task.note)name.append(make('div','task-note',task.note));
  name.append(tagList(task.tags));
  selection.setAttribute('aria-label','Status for '+task.name);selection.dataset.status=task.status;
  for(const key of ['todo','doing','done'])selection.append(new Option(taskStatuses[key],key));
  selection.value=task.status;selection.onchange=()=>{if(!canEditTask()){selection.value=task.status;return}tasks=tasks.map(t=>t.id===task.id?{...t,status:selection.value}:t);persist();renderTasks()};statusCell.append(selection);
  const linkCell=make('td');if(task.link){const link=make('a','task-link');link.href=task.link;link.target='_blank';link.rel='noopener noreferrer';link.title='Open campaign link';link.setAttribute('aria-label','Open link for '+task.name);link.innerHTML=linkIcon;linkCell.append(link)}else linkCell.textContent='—';
  const actions=make('td'),wrap=make('div','task-actions');
  for(const [kind,title,action] of [['edit','Edit task',()=>editTask(task)],['del','Delete task',()=>{if(canEditTask()&&confirm('Remove task "'+task.name+'" from your workspace?')){tasks=tasks.filter(t=>t.id!==task.id);persist();renderTasks();toast('Task removed.')}}]]){
   const button=make('button','iconbtn');button.type='button';button.title=title;button.setAttribute('aria-label',title+' '+task.name);button.innerHTML=icons[kind];button.onclick=action;wrap.append(button);
  }
  actions.append(wrap);row.append(name,statusCell,linkCell,actions);rows.append(row);
 }
}
$('taskForm').onsubmit=event=>{
 event.preventDefault();if(!canEditTask())return;$('taskError').hidden=true;
 try{
  if(tasks.length>=500)throw Error('Maximum 500 campaign tasks allowed.');
  const task=normalizeTask({id:crypto.randomUUID(),name:$('taskName').value,channel:$('taskChannel').value,note:$('taskNote').value,link:$('taskLink').value.trim(),tags:parseTags($('taskTags').value),status:'todo',created:Date.now()});
  tasks.push(task);persist();$('taskName').value='';$('taskChannel').value='';$('taskNote').value='';$('taskLink').value='';$('taskTags').value='';$('taskSearch').value='';$('taskStatusFilter').value='all';$('taskTagFilter').value='';renderTasks();toast('Task added.');
 }catch(e){$('taskError').textContent=e.message;$('taskError').hidden=false}
};
let taskEditing=null;
function editTask(task){
 if(!canEditTask())return;taskEditing=task.id;$('taskEditName').value=task.name;$('taskEditChannel').value=task.channel||'';$('taskEditNote').value=task.note||'';$('taskEditLink').value=task.link;$('taskEditTags').value=(task.tags||[]).join(', ');$('taskEditStatus').value=task.status;$('taskEditError').hidden=true;$('taskEditDialog').showModal();
}
$('cancelTaskEdit').onclick=()=>$('taskEditDialog').close();
$('taskEditForm').onsubmit=event=>{
 event.preventDefault();if(!canEditTask())return;$('taskEditError').hidden=true;
 try{const old=tasks.find(t=>t.id===taskEditing);if(!old)throw Error('Task no longer exists.');const updated=normalizeTask({...old,name:$('taskEditName').value,channel:$('taskEditChannel').value,note:$('taskEditNote').value,link:$('taskEditLink').value.trim(),tags:parseTags($('taskEditTags').value),status:$('taskEditStatus').value});tasks=tasks.map(t=>t.id===updated.id?updated:t);persist();$('taskEditDialog').close();renderTasks();toast('Task updated.')}catch(e){$('taskEditError').textContent=e.message;$('taskEditError').hidden=false}
};
$('taskSearch').oninput=renderTasks;$('taskStatusFilter').onchange=renderTasks;$('taskTagFilter').onchange=renderTasks;
let dailyMonth=new Date();dailyMonth.setDate(1);let dailyMode="day",dailySelected=dateKey();
let lastDailyDate=dateKey();
function validDailyEntry(item){
 return !!item&&typeof item.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(item.date)&&Number.isFinite(Date.parse(item.date+'T00:00:00Z'))&&new Date(item.date+'T00:00:00Z').toISOString().slice(0,10)===item.date&&typeof item.made==='boolean'&&typeof item.uploaded==='boolean';
}
function dailyMonthRows(year,month,items,today){
 const byDate=new Map(items.map(item=>[item.date,item])),rows=[];
 const count=new Date(year,month+1,0).getDate();
 for(let day=1;day<=count;day++){
  const date=dateKey(new Date(year,month,day)),record=byDate.get(date)||{};
  const future=date>today,past=date<today,made=record.made===true,uploaded=record.uploaded===true;
  rows.push({date,day,future,past,made,uploaded,status:future?'Upcoming':made&&uploaded?'Complete':past?'Missed':made||uploaded?'In progress':'Pending'});
 }
 return rows;
}
function dailyToggle(row,field){
 const cell=make('td'),checked=row[field],state=row.future?'future':checked?'complete':row.past?'missed':'pending';
 const button=make('button','daily-check '+state,row.future?'—':checked?'✓':row.past?'×':'○');
 button.type='button';button.disabled=row.future;button.setAttribute('aria-pressed',String(checked));
 button.setAttribute('aria-label',(field==='made'?'Video made':'Uploaded')+' on '+row.date+': '+(row.future?'upcoming':checked?'done':row.past?'missed':'not done'));
 button.onclick=()=>{
  if(!canEditTask()||row.date>dateKey())return;
  const old=dailyTasks.find(d=>d.date===row.date)||{date:row.date,made:false,uploaded:false};
  const next={...old,[field]:!old[field]};
  dailyTasks=dailyTasks.filter(d=>d.date!==row.date);
  if(next.made||next.uploaded)dailyTasks.push(next);
  persist();renderDailyTasks();
 };cell.append(button);return cell;
}
function channelDayKey(channel,date){return JSON.stringify([fold(channel),date])}
function channelChecklistRows(names,dates,items,today){
 const indexed=new Map(items.map(item=>[channelDayKey(item.channel,item.date),item]));
 return names.map(channel=>({channel,days:dates.map(date=>{
  const record=indexed.get(channelDayKey(channel,date))||{},future=date>today,past=date<today,made=record.made===true,uploaded=record.uploaded===true;
  return {channel,date,future,past,made,uploaded,note:record.note||'',status:future?'Upcoming':made&&uploaded?'Complete':past?'Missed':made||uploaded?'In progress':'Pending'};
 })}));
}
function channelCheck(row,field,compact=false){
 const checked=row[field],state=row.future?'future':checked?'complete':row.past?'missed':'pending';
 const button=make('button','daily-check '+state+(compact?' compact-check':''),row.future?'—':checked?'✓':row.past?'×':'○');
 const label=field==='made'?'Video made':'Uploaded';
 button.type='button';button.disabled=row.future;button.setAttribute('aria-pressed',String(checked));
 button.setAttribute('aria-label',row.channel+' · '+label+' · '+row.date+' · '+(row.future?'upcoming':checked?'done':row.past?'missed':'not done'));
 button.title=label+' · '+row.date;button.id='channel-check-'+encodeURIComponent(channelDayKey(row.channel,row.date))+'-'+field;
 button.onclick=()=>{
  if(!canEditTask()||row.date>dateKey())return;
  const key=channelDayKey(row.channel,row.date),old=channelDailyTasks.find(d=>channelDayKey(d.channel,d.date)===key)||{channel:row.channel,date:row.date,made:false,uploaded:false};
  const next={...old,[field]:!old[field]};
  if(!old.made&&!old.uploaded&&!old.note&&channelDailyTasks.length>=10000){toast('Channel checklist limit reached.',true);return}
  channelDailyTasks=channelDailyTasks.filter(d=>channelDayKey(d.channel,d.date)!==key);
  if(next.made||next.uploaded||next.note)channelDailyTasks.push(next);
  persist();renderDailyTasks();$(button.id)?.focus({preventScroll:true});
 };
 return button;
}
let editingChannelNote=null;
function closeChannelNote(){
 editingChannelNote=null;$('dailyNoteEditor').hidden=true;$('dailyNoteInput').value='';
}
function openChannelNote(row){
 if(!canEditTask()||row.date>dateKey())return;
 editingChannelNote={channel:row.channel,date:row.date,originalNote:row.note||''};
 $('dailyNoteContext').textContent=row.channel+' · '+dateText(row.date);
 $('dailyNoteInput').value=row.note||'';$('dailyNoteEditor').hidden=false;
 $('dailyNoteInput').focus();$('dailyNoteEditor').scrollIntoView({block:'nearest',behavior:'smooth'});
}
function saveChannelNote(){
 const target=editingChannelNote;if(!target||!canEditTask()||target.date>dateKey()||!channels.some(c=>fold(c)===fold(target.channel)))return;
 const note=$('dailyNoteInput').value.trim();
 if(note.length>250){toast('Use 250 characters or fewer.',true);return}
 const key=channelDayKey(target.channel,target.date),old=channelDailyTasks.find(d=>channelDayKey(d.channel,d.date)===key);
 if((old?.note||'')!==target.originalNote){toast('This note changed while the editor was open. Copy your text, then reopen the note to review the latest version.',true);return}
 if(!old&&note&&channelDailyTasks.length>=10000){toast('Channel checklist limit reached.',true);return}
 const next=old?{...old}:{channel:target.channel,date:target.date,made:false,uploaded:false};
 if(note)next.note=note;else delete next.note;
 channelDailyTasks=channelDailyTasks.filter(d=>channelDayKey(d.channel,d.date)!==key);
 if(next.made||next.uploaded||next.note)channelDailyTasks.push(next);
 closeChannelNote();persist();renderDailyTasks();toast(note?'Note updated.':'Note cleared.');
}
function channelNoteButton(row,compact=false){
 const button=make('button','channel-note-button'+(compact?' compact-note':''),row.note||'＋ Add note');
 button.type='button';button.disabled=row.future;button.title=row.note?'Edit note':'Add note';
 button.setAttribute('aria-label',(row.note?'Edit note':'Add note')+' · '+row.channel+' · '+row.date);
 button.onclick=()=>openChannelNote(row);return button;
}
function publicationCell(list,compact=false){
 const wrap=make('div','checklist-publications');
 if(!list.length){wrap.append(make('span','checklist-no-video',compact?'—':'No dated videos'));return wrap}
 const known=list.filter(r=>Number.isSafeInteger(r.views)&&r.views>=0);
 wrap.append(make('strong','checklist-video-count',list.length+' video'+(list.length===1?'':'s')));
 wrap.append(make('span','checklist-views',known.length?formatNum(known.reduce((n,r)=>n+r.views,0))+' views'+(known.length<list.length?' (partial)':''):'Views unavailable'));
 for(const r of list.slice().sort((a,b)=>(a.time||'').localeCompare(b.time||''))){
  const source=['youtube','youtube-api'].includes(r.timeSource)?'YouTube publication time':r.timeSource==='recorded'?'Recorded time':'Exact time unavailable';
  const label=r.time?timeText(r.time)+(r.timeSource==='recorded'?'*':''):'Time unavailable';
  const link=make('a','matrix-time',label);link.href='https://www.youtube.com/watch?v='+r.videoId;link.target='_blank';link.rel='noopener noreferrer';link.title=(r.title||r.videoId)+' · '+source;wrap.append(link);
 }
 return wrap;
}
function renderLegacyChecklist(today){
 const panel=$('legacyDailyPanel'),body=$('legacyDailyRows');panel.hidden=!dailyTasks.length;body.replaceChildren();
 if(panel.hidden)return;
 // Preserve the old independent checklist, without marking every channel on its behalf.
 const dates=dailyTasks.filter(d=>d.date.slice(0,7)===dateKey(dailyMonth).slice(0,7)).sort((a,b)=>a.date.localeCompare(b.date));
 for(const entry of dates){
  const row={...entry,past:entry.date<today,future:entry.date>today,status:entry.made&&entry.uploaded?'Complete':entry.date<today?'Missed':'In progress'};
  const tr=make('tr'),date=make('th','',dateText(row.date));date.scope='row';tr.append(date,dailyToggle(row,'made'),dailyToggle(row,'uploaded'),make('td','',row.status));body.append(tr);
 }
 if(!dates.length){const tr=make('tr'),cell=make('td','','No previous general checks in this month.');cell.colSpan=4;tr.append(cell);body.append(tr)}
}
function renderDailyTasks(){
 const today=dateKey(),year=dailyMonth.getFullYear(),month=dailyMonth.getMonth(),calendar=dailyMonthRows(year,month,[],today);
 const dates=dailyMode==='day'?[dailySelected]:calendar.map(r=>r.date);
 const rows=channelChecklistRows(channels,dates,channelDailyTasks,today),all=rows.flatMap(r=>r.days).filter(r=>!r.future),groups=matrixGroups(records,dates);
 $('dailyMonthTitle').textContent=dailyMode==='day'?new Intl.DateTimeFormat('en-IN',{weekday:'short',day:'numeric',month:'long',year:'numeric'}).format(new Date(dailySelected+'T12:00:00')):new Intl.DateTimeFormat('en-IN',{month:'long',year:'numeric'}).format(dailyMonth);
 $('dailyMadeCount').textContent=all.filter(r=>r.made).length;$('dailyUploadedCount').textContent=all.filter(r=>r.uploaded).length;
 $('dailyCompleteCount').textContent=all.filter(r=>r.made&&r.uploaded).length;$('dailyMissedCount').textContent=all.filter(r=>r.status==='Missed').length;
 $('dailyNextMonth').disabled=dailyMode==='day'?dailySelected>=today:dateKey(dailyMonth).slice(0,7)>=today.slice(0,7);
 $('dailyCurrentMonth').textContent=dailyMode==='day'?'Today':'This month';$('dailyDatePicker').hidden=dailyMode==='month';$('dailyDatePicker').value=dailySelected;$('dailyDatePicker').max=today;
 for(const [id,mode] of [['dailyModeDay','day'],['dailyModeMonth','month']]){$(id).setAttribute('aria-pressed',String(dailyMode===mode));$(id).classList.toggle('primary',dailyMode===mode)}
 $('dailyChannelEmpty').hidden=!!channels.length;$('dailyTaskWrap').hidden=!channels.length;
 const scroller=$('dailyTaskWrap'),scrollLeft=scroller.scrollLeft;
 const head=$('dailyTaskHead'),body=$('dailyTaskRows');head.replaceChildren();body.replaceChildren();
 scroller.classList.toggle('monthly-channel-scroll',dailyMode==='month');
 const first=make('th','daily-channel-name','Channel');first.scope='col';head.append(first);
 if(dailyMode==='day')for(const label of ['Video made','Uploaded','Publication times & views','Status','Note']){const th=make('th','',label);th.scope='col';head.append(th)}
 else for(const date of dates){const th=make('th',date===today?'daily-today':'');th.scope='col';th.append(make('strong','',dateText(date)),make('small','monthly-weekday',new Intl.DateTimeFormat('en-IN',{weekday:'short'}).format(new Date(date+'T12:00:00'))));head.append(th)}
 for(const item of rows){
  const tr=make('tr'),name=make('th','daily-channel-name',item.channel);name.scope='row';tr.append(name);
  for(const row of item.days){
   const list=groups.get(fold(item.channel)+'|'+row.date)||[];
   if(dailyMode==='day'){
    for(const field of ['made','uploaded']){const cell=make('td');cell.append(channelCheck(row,field));tr.append(cell)}
    const data=make('td');data.append(publicationCell(list));tr.append(data);
    const status=make('td');status.append(make('span','daily-day-status '+row.status.toLowerCase().replaceAll(' ','-'),row.status));tr.append(status);const noteCell=make('td','channel-note-cell');noteCell.append(channelNoteButton(row));tr.append(noteCell)
   }else{
    const cell=make('td','monthly-day-cell'+(row.date===today?' daily-today':'')+(row.future?' daily-upcoming':''));
    const marks=make('div','monthly-marks');
    for(const [field,label] of [['made','Made'],['uploaded','Upload']]){const mark=make('div','monthly-mark');mark.append(make('small','',label),channelCheck(row,field,true));marks.append(mark)}
    cell.append(marks,publicationCell(list,true),channelNoteButton(row,true));tr.append(cell)
   }
  }
  body.append(tr)
 }
 scroller.scrollLeft=scrollLeft;
 $('dailyTaskNote').textContent='Unchecked past tasks become crosses after midnight in your local time. Future dates are locked. Views are latest saved totals; * indicates a manually recorded time. Refresh manually to update video data.';
 renderLegacyChecklist(today);
}
$('dailyNoteForm').onsubmit=event=>{event.preventDefault();saveChannelNote()};$('dailyNoteCancel').onclick=closeChannelNote;
function selectDailyDate(date){dailySelected=date;dailyMonth=new Date(date+'T12:00:00');dailyMonth.setDate(1)}
function showDailyTasks(){
 if(!cloudReady)return;active=null;$('homeView').hidden=true;$('channelView').hidden=true;$('dailyTasksView').hidden=false;
 for(const button of document.querySelectorAll('#workspaceNav button'))button.classList.toggle('nav-active',button.dataset.section==='dailyTasksView');
 selectDailyDate(dateKey());renderDailyTasks();window.scrollTo(0,0);
}
$('openDailyTasks').onclick=showDailyTasks;$('backDailyTasks').onclick=showHome;
$('dailyModeDay').onclick=()=>{if(dailyMode==='month'&&dailySelected.slice(0,7)!==dateKey(dailyMonth).slice(0,7))selectDailyDate(dateKey(dailyMonth));dailyMode='day';$('dailyTaskWrap').scrollLeft=0;renderDailyTasks()};
$('dailyModeMonth').onclick=()=>{dailyMode='month';$('dailyTaskWrap').scrollLeft=0;renderDailyTasks()};
function shiftDailyPeriod(direction){
 if(direction>0&&$('dailyNextMonth').disabled)return;
 if(dailyMode==='day'){const date=new Date(dailySelected+'T12:00:00');date.setDate(date.getDate()+direction);selectDailyDate(dateKey(date))}
 else{dailyMonth=new Date(dailyMonth.getFullYear(),dailyMonth.getMonth()+direction,1)}
 $('dailyTaskWrap').scrollLeft=0;renderDailyTasks();
}
$('dailyPrevMonth').onclick=()=>shiftDailyPeriod(-1);$('dailyNextMonth').onclick=()=>shiftDailyPeriod(1);
$('dailyCurrentMonth').onclick=()=>{selectDailyDate(dateKey());renderDailyTasks()};
$('dailyDatePicker').onchange=()=>{const date=$('dailyDatePicker').value;if(date&&date<=dateKey()){selectDailyDate(date);renderDailyTasks()}};
function updateDailyDate(){
 const today=dateKey();if(today===lastDailyDate)return;
 if(dailySelected===lastDailyDate&&dateKey(dailyMonth).slice(0,7)===lastDailyDate.slice(0,7))selectDailyDate(today);
 lastDailyDate=today;if(!$('dailyTasksView').hidden)renderDailyTasks();
}
// UI-only clock: no network request or automatic video-view refresh.
setInterval(updateDailyDate,15000);window.addEventListener('focus',updateDailyDate);
function backupRecords(){const data={version:3,...snapshot()};const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='upload-ledger-backup-'+dateKey()+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);toast('Backup downloaded.')}
$('backupBtn').onclick=backupRecords;
function filterChannelNames(names,query,tag,tagEntries,videoRecords){
 const search=fold(query),tagged=new Set();
 if(tag){for(const entry of tagEntries)if(matchesTag(entry.tags,tag))tagged.add(fold(entry.channel));for(const record of videoRecords)if(matchesTag(record.tags,tag))tagged.add(fold(record.channel))}
 return names.filter(name=>(!search||fold(name).includes(search))&&(!tag||tagged.has(fold(name))));
}
function render(){const today=dateKey();$('totalChannels').textContent=channels.length;$('homeToday').textContent=records.filter(r=>r.date===today&&r.timeSource!=='logged').length;$('homeVideos').textContent=records.length;const allKnown=records.filter(r=>Number.isSafeInteger(r.views)&&r.views>=0);$('homeViews').textContent=allKnown.length?formatNum(allKnown.reduce((sum,r)=>sum+r.views,0)):'—';$('homeViewCoverage').textContent=records.length?allKnown.length+' of '+records.length+' videos with counts':'Add a video to see views';$('channelCount').textContent=channels.length+' channel'+(channels.length===1?'':'s');$('channelEmpty').hidden=channels.length>0;$('homeRefresh').textContent=lastRefresh?'Last successful view refresh: '+stamp(lastRefresh):'No view refresh yet.';
tagOptions($('channelTagFilter'),[...channelTags.flatMap(e=>e.tags),...records.flatMap(r=>r.tags||[])]);const selectedTag=$('channelTagFilter').value,visibleChannels=filterChannelNames(channels,$('channelSearch').value,selectedTag,channelTags,records);$('channelCount').textContent=visibleChannels.length+' of '+channels.length+' channels';$('tagEmpty').hidden=visibleChannels.length>0||!channels.length;let cards=$('channelCards');cards.replaceChildren();for(const name of visibleChannels){const list=channelRecords(name),todayCount=list.filter(r=>r.date===today&&r.timeSource!=='logged').length,known=list.filter(r=>Number.isFinite(r.views));const b=make('button','channel-card');b.type='button';b.setAttribute('aria-label','Open '+name);let top=make('div','channel-top');top.append(make('div','avatar',avatar(name)),make('div','channel-name',name));let sum=make('div','channel-summary');for(const [n,l] of [[list.length,'Videos'],[todayCount,'Today']]){let cell=make('div');cell.append(make('strong','',String(n)),make('span','',l));sum.append(cell)}let foot=make('div','channel-foot');foot.append(make('span','',known.length?formatNum(known.reduce((s,r)=>s+r.views,0))+' tracked views':list.length?'Views unavailable · Refresh':'No videos added'),make('b','',list.length?'Open channel →':'Add first video →'));b.append(top,tagList(tagsForChannel(name)),sum,foot);b.onclick=()=>openChannel(name);const tile=make('div','channel-tile'),deleteButton=make('button','button danger-outline channel-delete-btn','Delete channel');deleteButton.type='button';deleteButton.setAttribute('aria-label','Delete channel '+name);deleteButton.onclick=()=>showDeleteChannel(name);tile.append(b,deleteButton);cards.append(tile)}
renderRefreshReport();renderActivity();renderRecent();renderChannelMatrix();renderTasks();if(!$('dailyTasksView').hidden)renderDailyTasks();if(!active)return;$('selectedTags').replaceChildren(...tagList(tagsForChannel(active)).children);let list=channelRecords(active);tagOptions($('videoTagFilter'),list.flatMap(r=>r.tags||[]));const videoTag=$('videoTagFilter').value;let known=list.filter(r=>Number.isFinite(r.views));$('channelToday').textContent=list.filter(r=>r.date===today&&r.timeSource!=='logged').length;$('channelVideos').textContent=list.length;$('channelViews').textContent=known.length?formatNum(known.reduce((s,r)=>s+r.views,0)):'—';$('coverage').textContent=known.length?known.length+' of '+list.length+' videos':list.length?'Views unavailable · Refresh':'Add a video to see views';let f=$('dateFilter').value,q=$('search').value.trim().toLowerCase(),custom=$('customDate').value;$('customDate').hidden=f!=='custom';let filtered=list.filter(r=>(!q||[r.title,r.videoId,...(r.tags||[])].join(' ').toLowerCase().includes(q))&&matchesTag(r.tags,videoTag)&&(f==='all'||r.timeSource!=='logged'&&(f==='today'&&r.date===today||f==='yesterday'&&r.date===backDate(1)||f==='week'&&r.date>=backDate(6)&&r.date<=today||f==='custom'&&r.date===custom))).sort((a,b)=>(b.date+'T'+(b.time||'')).localeCompare(a.date+'T'+(a.time||''))||b.created-a.created);
$('resultCount').textContent=filtered.length+' video'+(filtered.length===1?'':'s');$('tableWrap').hidden=!filtered.length;$('videoEmpty').hidden=!!filtered.length;$('videoEmpty').replaceChildren(make('strong','',list.length?'No matching videos':'No videos yet'),document.createTextNode(list.length?'Try a different date, tag or search.':'Paste your first video link above.'));$('lastRefresh').textContent=lastRefresh?'Last successful refresh: '+stamp(lastRefresh):'No view refresh yet';
let rows=$('rows');rows.replaceChildren();for(const r of filtered){let tr=make('tr'),td=make('td'),v=make('div','video'),img=make('img','thumb');img.src='https://i.ytimg.com/vi/'+r.videoId+'/mqdefault.jpg';img.alt='';img.loading='lazy';let detail=make('div'),a=make('a','',r.title||'Untitled video');a.href='https://www.youtube.com/watch?v='+r.videoId;a.target='_blank';a.rel='noopener noreferrer';detail.append(a,make('div','small',r.title?r.videoId:'Title unavailable · '+r.videoId),tagList(r.tags));v.append(img,detail);td.append(v);tr.append(td);td=make('td');td.append(make('div','num',r.timeSource==='logged'?'Publication unavailable':dateText(r.date)),make('div','small',r.timeSource==='logged'?'Logged '+dateText(r.date)+' · '+timeText(r.time):timeText(r.time)),make('div','small',['youtube','youtube-api'].includes(r.timeSource)?'YouTube publication time':r.timeSource==='youtube-date'?'YouTube date only':r.timeSource==='logged'?'Publication time unavailable · logged time only':'Recorded upload time'));tr.append(td);
td=make('td');td.append(make('div','num',Number.isFinite(r.views)?formatNum(r.views):'—'));if(r.unavailable)td.append(make('div','small',Number.isFinite(r.views)?'Saved count · refresh failed':'YouTube count unavailable'));else if(Number.isFinite(r.delta)&&r.delta!==0)td.append(make('div','small'+(r.delta>0?' gain':''),(r.delta>0?'+':'')+formatNum(r.delta)+' since refresh'));else td.append(make('div','small',r.updated?'Updated '+stamp(r.updated):'Not fetched'));tr.append(td);
td=make('td');let acts=make('div','actions');for(const [key,label,fn] of [['edit','Edit details',()=>editVideo(r)],['del','Delete video',()=>{if(confirm('Remove this video from your tracker?')){records=records.filter(x=>x.id!==r.id);persist();render()}}]]){let b=make('button','iconbtn');b.type='button';b.title=label;b.setAttribute('aria-label',label);b.innerHTML=icons[key];b.onclick=fn;acts.append(b)}td.append(acts);tr.append(td);rows.append(tr)}}
$('backButton').onclick=showHome;
$('homeButton').onclick=()=>{if(!$('authView').hidden){$('landingHome').scrollIntoView({behavior:'smooth'});return}showHome()};
$('workspaceDate').textContent=new Intl.DateTimeFormat('en-IN',{weekday:'long',day:'numeric',month:'long',year:'numeric'}).format(new Date());
for(const button of document.querySelectorAll('#workspaceNav button')){
 button.onclick=()=>{
  if(!cloudReady)return;
  if(button.dataset.section==='dailyTasksView'){showDailyTasks();return}
  if(active||!$('dailyTasksView').hidden)showHome();
  for(const other of document.querySelectorAll('#workspaceNav button'))other.classList.toggle('nav-active',other===button);
  if(button.dataset.section==='homeView')window.scrollTo({top:0,behavior:'smooth'});
  else $(button.dataset.section).scrollIntoView({behavior:'smooth',block:'start'});
 };
}
$('channelForm').onsubmit=e=>{e.preventDefault();const name=$('channelName').value.trim();if(!name)return;let tags;try{tags=parseTags($('channelTagInput').value)}catch(e){toast(e.message,true);return}let existing=channels.find(c=>fold(c)===fold(name));if(existing){openChannel(existing);toast('Channel already exists.');return}channels.push(name);setChannelTags(name,tags);persist();$('channelName').value='';$('channelTagInput').value='';openChannel(name);toast('Channel added. Paste a video link to fetch its current views.')};
async function request(ids,mode){const res=await fetch('/api/views',{method:'POST',headers:{'Content-Type':'application/json','X-Ledger-Account':accountEmail},body:JSON.stringify({ids,mode}),cache:'no-store'});if(!res.ok)throw Error('Request unavailable');const data=await res.json();return data.items||[]}
function projectPublication(record){
 if(!record?.publishedAt||!['youtube','youtube-api'].includes(record.timeSource))return record;
 const instant=new Date(record.publishedAt);
 if(Number.isNaN(instant.valueOf()))return record;
 return {...record,date:dateKey(instant),time:timeKey(instant)};
}
function withMetadata(record,item){
 let r={...record};
 if(item.title&&!r.title)r.title=item.title;
 if(!item.publishedAt)return r;
 const val=item.publishedAt,official=item.publicationSource==='api';
 if(/^\d{4}-\d{2}-\d{2}$/.test(val)){
  if(['logged','youtube-date'].includes(r.timeSource)){r.date=val;r.time='';r.timeSource='youtube-date';r.publishedAt=null}
  return r;
 }
 const instant=new Date(val);
 if(!Number.isNaN(instant.valueOf())&&(official||['logged','youtube-date'].includes(r.timeSource))){
  r.publishedAt=instant.toISOString();r.timeSource=official?'youtube-api':'youtube';
  r=projectPublication(r);
 }
 return r;
}
function firstDayObservations(record,extra=[]){
 const start=Date.parse(record.publishedAt);
 if(!['youtube','youtube-api'].includes(record.timeSource)||!Number.isFinite(start))return [];
 const buckets=new Map(),legacy=[Date.parse(record.updated),record.views];
 for(const p of [...(Array.isArray(record.viewHistory)?record.viewHistory:[]),legacy,...extra]){
  if(!Array.isArray(p)||p.length!==2||!Number.isSafeInteger(p[0])||!Number.isSafeInteger(p[1])||p[1]<0||p[0]<start||p[0]>=start+86400000)continue;
  const hour=Math.floor((p[0]-start)/3600000),old=buckets.get(hour);
  if(!old||p[0]>=old[0])buckets.set(hour,p);
 }
 return [...buckets.values()].sort((a,b)=>a[0]-b[0]);
}
function observeViews(record,previous,at,views){
 // Include the previous saved count before replacing it, if its real timestamp qualifies.
 const history=firstDayObservations(record,[[Date.parse(previous.updated),previous.views],[Date.parse(at),views]]);
 const next={...record,views,updated:at};
 if(history.length)next.viewHistory=history;else delete next.viewHistory;
 return next;
}
function withInitialViews(record,item){
 const next=withMetadata(record,item||{});
 if(Number.isSafeInteger(item?.views)&&item.views>=0)return {...observeViews(next,record,new Date().toISOString(),item.views),delta:null,unavailable:false};
 return {...next,views:null,updated:null,delta:null,unavailable:true};
}
$('videoForm').onsubmit=async e=>{e.preventDefault();if(adding||!active)return;const channel=active,videoId=idFromUrl($('videoUrl').value.trim());let err=$('videoError');err.hidden=true;let tags;try{tags=parseTags($('videoTagInput').value)}catch(e){err.textContent=e.message;err.hidden=false;return}if(!videoId){err.textContent='Enter a valid YouTube video or Shorts link.';err.hidden=false;return}if(records.some(r=>r.videoId===videoId)){err.textContent='This video is already in your tracker.';err.hidden=false;return}adding=true;const btn=$('addVideoBtn');btn.disabled=true;btn.textContent='Fetching details & views…';const now=new Date();let record={id:crypto.randomUUID(),channel,videoId,tags,title:'',date:dateKey(now),time:timeKey(now),timeSource:'logged',publishedAt:null,created:now.valueOf(),views:null,updated:null,delta:null,unavailable:false};try{const [item]=await request([videoId],'metadata');record=withInitialViews(record,item)}catch{record=withInitialViews(record,null)}finally{records.push(record);persist();if(active===channel){$('videoUrl').value='';$('videoTagInput').value=''}adding=false;btn.disabled=false;btn.textContent='Add video';render();toast((record.title?'Video added':'Video saved · title unavailable')+(Number.isFinite(record.views)?' · '+formatNum(record.views)+' current views saved.':' · YouTube did not provide views. Try Refresh later.')+(record.timeSource==='logged'?' Logged time used.':''),!record.title||record.unavailable)}};
function editVideo(r){editing=r.id;$('editTitle').value=r.title||'';$('editTags').value=(r.tags||[]).join(', ');$('editTagError').hidden=true;$('editDate').value=r.timeSource==='logged'?'':r.date||'';$('editTime').value=r.timeSource==='logged'?'':r.time||'';$('editDialog').showModal()}
$('cancelEdit').onclick=()=>$('editDialog').close();
$('editForm').onsubmit=e=>{e.preventDefault();let tags;try{tags=parseTags($('editTags').value)}catch(e){$('editTagError').textContent=e.message;$('editTagError').hidden=false;return}records=records.map(r=>{if(r.id!==editing)return r;let date=$('editDate').value,time=$('editTime').value;return {...r,tags,title:$('editTitle').value.trim(),...(date&&(date!==r.date||time!==r.time)?{date,time,timeSource:'recorded',publishedAt:null,viewHistory:undefined}:{})}});persist();$('editDialog').close();render()};
$('channelTagFilter').onchange=render;$('channelSearch').oninput=render;
$('videoTagFilter').onchange=render;
$('editChannelTags').onclick=()=>{if(!active)return;$('channelTagEdit').value=tagsForChannel(active).join(', ');$('channelTagError').hidden=true;$('channelTagDialog').showModal()};
$('cancelChannelTags').onclick=()=>$('channelTagDialog').close();
$('channelTagForm').onsubmit=e=>{e.preventDefault();if(!active)return;try{setChannelTags(active,parseTags($('channelTagEdit').value));persist();$('channelTagDialog').close();render();toast('Channel tags saved.')}catch(e){$('channelTagError').textContent=e.message;$('channelTagError').hidden=false}};
for(let id of ['search','dateFilter','customDate'])$(id).addEventListener(id==='search'?'input':'change',()=>{if(id==='dateFilter'&&$('dateFilter').value==='custom'&&!$('customDate').value)$('customDate').value=dateKey();render()});
let channelToDelete=null;
function showDeleteChannel(name){
 if(!cloudReady||saving||pending||conflict||adding||refreshing||reloading||deleting)return toast('Finish saving or refreshing before deleting the channel. Resolve any save conflict first.',true);
 if(!channels.some(c=>fold(c)===fold(name)))return toast('Channel not found.',true);
 channelToDelete=name;const count=channelRecords(name).length;
 $('deleteChannelDetails').textContent='Remove "'+name+'" and '+count+' video record'+(count===1?'':'s')+'?';
 $('deleteChannelError').hidden=true;$('deleteChannelDialog').showModal();
}
$('deleteSelectedChannel').onclick=()=>{if(active)showDeleteChannel(active)};
$('cancelDeleteChannel').onclick=()=>{if(!deleting)$('deleteChannelDialog').close()};
$('deleteChannelDialog').addEventListener('cancel',event=>{if(deleting)event.preventDefault()});
$('deleteChannelForm').onsubmit=async event=>{
 event.preventDefault();if(deleting||!channelToDelete)return;
 if(saving||pending||conflict||refreshing||reloading||adding){$('deleteChannelError').textContent='Finish the current operation before deleting.';$('deleteChannelError').hidden=false;return}
 deleting=true;$('confirmDeleteChannel').disabled=true;$('cancelDeleteChannel').disabled=true;$('deleteChannelError').hidden=true;setRefresh();
 try{
  const res=await fetch('/api/channels',{method:'DELETE',headers:{'Content-Type':'application/json','X-Ledger-Account':accountEmail},body:JSON.stringify({channel:channelToDelete,revision}),cache:'no-store'});
  const result=await res.json().catch(()=>({}));if(!res.ok)throw Error(result.error||'Deletion could not be confirmed. Refresh before trying again.');
  applyState(result);$('deleteChannelDialog').close();status('Saved to database');showHome();toast('Channel and '+result.deletedVideos+' video record'+(result.deletedVideos===1?'':'s')+' removed.');
 }catch(e){$('deleteChannelError').textContent=e.message;$('deleteChannelError').hidden=false}
 finally{deleting=false;$('confirmDeleteChannel').disabled=false;$('cancelDeleteChannel').disabled=false;setRefresh()}
};
async function refreshFromWorkspace(){
 if(refreshing||reloading||deleting||adding)return;
 if(!cloudReady||saving||pending||conflict)return toast('Finish saving or resolve the database conflict before refreshing.',true);
 reloading=true;$('trackerMain').inert=true;setRefresh('Loading saved records…');
 try{
  const res=await fetch('/api/state',{cache:'no-store',headers:{'X-Ledger-Account':accountEmail}});
  if(!res.ok)throw Error('Could not load saved records (HTTP '+res.status+').');
  applyState(await res.json());status('Saved to database');render();
 }catch(e){toast(e.message,true);return}
 finally{reloading=false;$('trackerMain').inert=false;setRefresh()}
 if(records.length)await refreshAll();else toast('Records refreshed. No videos to update.');
}
async function refreshAll(){if(refreshing)return;if(!records.length){toast('Add a video first.');return}refreshing=true;setRefresh('Refreshing…');let done=0,missing=0,compared=0,baseline=0,netDelta=0;const ids=[...new Set(records.map(r=>r.videoId))];try{for(let i=0;i<ids.length;i+=5){const batch=ids.slice(i,i+5);let items=[];try{items=await request(batch,'views')}catch{}let map=new Map(items.map(x=>[x.id,x])),updated=new Date().toISOString(),success=false;records=records.map(r=>{if(!batch.includes(r.videoId))return r;let item=map.get(r.videoId)||{},next=withMetadata(r,item);if(!Number.isSafeInteger(item.views)||item.views<0){missing++;return {...next,unavailable:true}}done++;success=true;const delta=Number.isFinite(r.views)?item.views-r.views:null;if(delta===null)baseline++;else{compared++;netDelta+=delta}return {...observeViews(next,r,updated,item.views),delta,unavailable:false}});if(success)lastRefresh=updated;persist();render();setRefresh('Refreshing '+Math.min(i+batch.length,ids.length)+'/'+ids.length)}lastRun={at:new Date().toISOString(),delta:netDelta,compared,baseline,refreshed:done,failed:missing};persist();toast('Updated '+done+' video'+(done===1?'':'s')+(missing?' · '+missing+' unavailable. Saved counts retained.':'.'),!!missing)}finally{refreshing=false;setRefresh();render()}}
for(const b of document.querySelectorAll('.refresh'))b.onclick=refreshFromWorkspace;
$('exportBtn').onclick=()=>{let list=channelRecords(active);if(!list.length)return toast('No videos to export.');const esc=x=>{let v=String(x??'');if(/^[=+@-]/.test(v))v="'"+v;return '"'+v.replace(/"/g,'""')+'"'};const data=[['Channel','Channel tags','Title','Video tags','URL','Date','Time','Time source','Views','Last view update'],...list.map(r=>[r.channel,tagsForChannel(r.channel).join(', '),r.title,(r.tags||[]).join(', '),'https://www.youtube.com/watch?v='+r.videoId,r.date,r.time,r.timeSource,r.views,r.updated])];let blob=new Blob(['\uFEFF'+data.map(r=>r.map(esc).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});let a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=active.replace(/[^a-z0-9_-]/gi,'-')+'-uploads.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);toast('CSV exported.')};
let signupMode=false,authBusy=false;
function authMode(signup){
 signupMode=signup;$('loginTab').setAttribute('aria-pressed',String(!signup));$('signupTab').setAttribute('aria-pressed',String(signup));
 $('authTitle').textContent=signup?'Create an account':'Sign in';
 $('authDesc').textContent=signup?'Choose a password of at least 8 characters.':'Access your saved channels and tasks.';
 $('confirmField').hidden=!signup;$('confirmPassword').required=signup;$('password').autocomplete=signup?'new-password':'current-password';
 $('authSubmit').textContent=signup?'Create account':'Sign in';$('authError').hidden=true;
}
$('loginTab').onclick=()=>{if(!authBusy)authMode(false)};
$('signupTab').onclick=()=>{if(!authBusy)authMode(true)};
function goToAccount(signup){
 if(authBusy)return;
 authMode(signup);$('accessAccount').scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'center'});
 $('email').focus({preventScroll:true});
}
$('navSignup').onclick=$('bottomSignup').onclick=()=>goToAccount(true);
$('bottomLogin').onclick=()=>goToAccount(false);

function authError(msg){$('authError').textContent=msg;$('authError').hidden=false}
async function authRequest(path,data){
 const res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',...(accountEmail?{'X-Ledger-Account':accountEmail}:{})},body:JSON.stringify(data),cache:'no-store'});
 const result=await res.json().catch(()=>({}));
 if(!res.ok)throw Error(result.error||'Request failed. Try again.');
 return result;
}
$('authForm').onsubmit=async e=>{
 e.preventDefault();if(authBusy)return;const email=$('email').value.trim(),password=$('password').value;
 if(signupMode&&password!==$('confirmPassword').value)return authError('Passwords do not match.');
 authBusy=true;$('authSubmit').disabled=true;$('authSubmit').textContent=signupMode?'Creating account…':'Signing in…';$('authError').hidden=true;
 try{await authRequest('/api/auth/'+(signupMode?'signup':'login'),{email,password});$('password').value='';$('confirmPassword').value='';location.reload()}
 catch(e){authError(e.message);$('authSubmit').textContent=signupMode?'Create account':'Sign in'}
 finally{authBusy=false;$('authSubmit').disabled=false}
};
async function begin(){
 try{const res=await fetch('/api/auth/me',{cache:'no-store'});
 if(res.status===401){$('authView').hidden=false;$('landingNav').hidden=false;status('');authMode(false);return}
 if(!res.ok)throw Error('Database unavailable');
 const me=await res.json();accountEmail=me.email;$('accountEmail').textContent=me.email;$('accountEmail').hidden=false;$('logout').hidden=false;$('legacyImport').hidden=!me.legacyImportAvailable;await loadCloud()
 }catch(e){$('authView').hidden=false;$('landingNav').hidden=false;status('Database unavailable');authError('Cannot connect to your workspace. Try again later.')}
}
$('logout').onclick=async()=>{
 if(saving||pending||refreshing||adding||reloading||deleting)return toast('Finish your refresh or save before signing out.',true);
 $('logout').disabled=true;try{await authRequest('/api/auth/logout',{});location.reload()}catch(e){toast(e.message,true);$('logout').disabled=false}
};
$('legacyImport').onclick=()=>{
 if(records.length||channels.length||saving||pending)return toast('This workspace already contains data. Import a backup instead.',true);
 $('legacyPassword').value='';$('legacyError').hidden=true;$('legacyDialog').showModal();
};
$('cancelLegacy').onclick=()=>{$('legacyPassword').value='';$('legacyDialog').close()};
$('legacyForm').onsubmit=async e=>{
 e.preventDefault();const btn=$('legacySubmit');btn.disabled=true;$('legacyError').hidden=true;
 try{await authRequest('/api/legacy/import',{password:$('legacyPassword').value});$('legacyPassword').value='';$('legacyDialog').close();await loadCloud();toast('Previous records copied to your account.')}
 catch(e){$('legacyError').textContent=e.message;$('legacyError').hidden=false}
 finally{btn.disabled=false}
};
begin();
