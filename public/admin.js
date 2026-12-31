'use strict';
const $=id=>document.getElementById(id),fmt=n=>Number.isFinite(n)?new Intl.NumberFormat('en-IN').format(n):'—',stamp=v=>v&&Number.isFinite(Date.parse(v))?new Date(v).toLocaleString('en-IN',{dateStyle:'medium',timeStyle:'short'}):'—',date=v=>v&&Number.isFinite(Date.parse(v))?new Date(v).toLocaleDateString('en-IN',{dateStyle:'medium'}):'—';
const fold=s=>String(s||'').trim().toLowerCase();
let page=1,search='',selectedUser=null,selectedChannel=null,videoPage=1,detail=null,busy=false;
function node(tag,cls,txt){const el=document.createElement(tag);if(cls)el.className=cls;if(txt!==undefined)el.textContent=txt;return el}
function toast(message,error=false){const el=$('notice');el.textContent=message;el.className='notice'+(error?' error':'');el.hidden=!message}
function loginError(message){$('loginError').textContent=message;$('loginError').hidden=!message}
async function api(path,method='GET',body){
 const response=await fetch('/api/admin'+path,{method,cache:'no-store',...(method!=='GET'?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}:{})});
 const data=await response.json().catch(()=>({}));if(!response.ok)throw Object.assign(Error(data.error||'Request failed.'),{status:response.status});return data;
}
function showLogin(message=''){$('dashboard').hidden=true;$('loginView').hidden=false;$('adminIdentity').hidden=true;$('logout').hidden=true;loginError(message)}
function showDashboard(email){$('loginView').hidden=true;$('dashboard').hidden=false;$('adminIdentity').textContent=email;$('adminIdentity').hidden=false;$('logout').hidden=false;$('today').textContent=new Intl.DateTimeFormat('en-IN',{weekday:'long',day:'numeric',month:'long',year:'numeric'}).format(new Date());toast('')}
function handleError(e){if(e.status===401){showLogin(e.message)}else toast(e.message,true)}
function setBusy(value){busy=value;$('refresh').disabled=value;$('floatingRefresh').disabled=value;$('searchForm').querySelector('button').disabled=value}
function tags(values){const el=node('div','tags');for(const t of values||[])el.append(node('span','tag',t));return el}
function cell(tr,txt,cls=''){const el=node('td',cls,txt);tr.append(el);return el}
function deltaText(run){return run&&run.compared>0?(run.delta>0?'+':'')+fmt(run.delta):'—'}
async function loadList(){
 if(busy)return;setBusy(true);toast('');selectedUser=null;$('listView').hidden=false;$('detailView').hidden=true;$('refresh').textContent='↻ Refresh records';
 try{
 const data=await api('/overview?'+new URLSearchParams({page:String(page),search}));
 page=data.page;const t=data.totals;
 for(const [id,value] of [['totalUsers',t.users],['totalChannels',t.channels],['totalVideos',t.videos],['totalViews',t.views]])$(id).textContent=fmt(value);
 $('knownCount').textContent=fmt(t.knownVideos)+' of '+fmt(t.videos)+' video counts known';
 $('overviewTime').textContent='Last loaded '+stamp(data.asOf);
 if(t.unavailableUsers)toast(t.unavailableUsers+' account record(s) could not be read. Totals may be incomplete.',true);
 const rows=$('userRows');rows.replaceChildren();
 for(const user of data.users){
  const tr=node('tr');cell(tr,user.email,'email-cell');cell(tr,date(user.createdAt));cell(tr,fmt(user.channels),'num');cell(tr,fmt(user.videos),'num');cell(tr,user.knownVideos?fmt(user.views):'—','num');cell(tr,deltaText(user.lastRun),user.lastRun?.compared&&user.lastRun.delta>0?'num positive':user.lastRun?.compared&&user.lastRun.delta<0?'num negative':'num');cell(tr,stamp(user.lastRefresh));
  const action=cell(tr,'');const btn=node('button','button','View account');btn.type='button';btn.onclick=()=>openUser(user.id);action.append(btn);rows.append(tr);
 }
 $('usersEmpty').hidden=data.users.length>0;
 const end=Math.min(data.matched,page*data.pageSize);$('pageInfo').textContent=data.matched?((page-1)*data.pageSize+1)+'–'+end+' of '+data.matched+' users':'0 matching users';
 $('prevPage').disabled=page<=1;$('nextPage').disabled=end>=data.matched;
 }catch(e){handleError(e)}finally{setBusy(false)}
}
async function openUser(id,keepFilter=false){
 if(busy)return;setBusy(true);toast('');
 try{
  const result=await api('/users/'+encodeURIComponent(id));selectedUser=id;detail=result;
  if(!keepFilter){selectedChannel=null;videoPage=1;$('videoSearch').value=''}
  if(selectedChannel&&!result.data?.channels.some(c=>fold(c)===fold(selectedChannel)))selectedChannel=null;
  $('listView').hidden=true;$('detailView').hidden=false;$('refresh').textContent='↻ Refresh account';
  const u=result.user;$('detailEmail').textContent=u.email;$('detailMeta').textContent='Registered '+date(u.createdAt)+' · Last successful refresh: '+stamp(u.lastRefresh);
  $('detailChannels').textContent=fmt(u.channels);$('detailVideos').textContent=fmt(u.videos);$('detailViews').textContent=u.knownVideos?fmt(u.views):'—';
  $('detailDelta').textContent=deltaText(u.lastRun);$('detailDelta').className=u.lastRun?.compared?(u.lastRun.delta>0?'positive':u.lastRun.delta<0?'negative':''):'';
  $('detailComparison').textContent=u.lastRun?fmt(u.lastRun.compared)+' comparable videos · '+fmt(u.lastRun.failed)+' unavailable':'No completed refresh';
  if(result.data===null)toast('Saved records could not be read.',true);
  renderChannels();renderVideos();if(!keepFilter)$('detailView').scrollIntoView({block:'start',behavior:'smooth'});
 }catch(e){handleError(e)}finally{setBusy(false)}
}
function renderChannels(){
 const state=detail?.data||{},container=$('channelCards');container.replaceChildren();const channels=state.channels||[],records=state.records||[];
 $('channelsEmpty').hidden=channels.length>0;
 for(const name of channels){
  const items=records.filter(r=>fold(r.channel)===fold(name)),known=items.filter(r=>Number.isFinite(r.views));
  const button=node('button','channel-card');button.type='button';button.setAttribute('aria-pressed',String(fold(selectedChannel)===fold(name)&&selectedChannel!==null));
  button.append(node('strong','',name),tags(state.channelTags?.find(t=>fold(t.channel)===fold(name))?.tags));
  const stats=node('div','channel-numbers');stats.append(node('span','',items.length+' videos'),node('span','',known.length?fmt(known.reduce((n,r)=>n+r.views,0))+' views':'No view counts'));button.append(stats);
  button.onclick=()=>{selectedChannel=name;videoPage=1;renderChannels();renderVideos()};const tile=node('div','channel-tile'),remove=node('button','button danger-outline channel-delete','Delete channel');remove.type='button';remove.setAttribute('aria-label','Delete channel '+name);remove.onclick=()=>showAdminDelete(name);tile.append(button,remove);container.append(tile);
 }
}
function renderVideos(){
 const state=detail?.data||{},query=fold($('videoSearch').value),records=(state.records||[]).filter(r=>(!selectedChannel||fold(r.channel)===fold(selectedChannel))&&(!query||fold([r.title,r.videoId,...(r.tags||[])].join(' ')).includes(query))).sort((a,b)=>(b.date+'T'+b.time).localeCompare(a.date+'T'+a.time));
 const size=25,last=Math.max(1,Math.ceil(records.length/size));videoPage=Math.min(videoPage,last);const from=(videoPage-1)*size,rows=$('videoRows');rows.replaceChildren();
 $('videoTitle').textContent=selectedChannel?'Videos · '+selectedChannel:'All video records';$('videoCount').textContent=records.length+' matching videos';$('videosEmpty').hidden=records.length>0;
 for(const r of records.slice(from,from+size)){
  const tr=node('tr'),video=cell(tr,''),wrapper=node('div','video-cell'),img=node('img','thumb');img.src='https://i.ytimg.com/vi/'+r.videoId+'/mqdefault.jpg';img.alt='';img.loading='lazy';
  const label=node('div'),link=node('a','',r.title||r.videoId);link.href='https://www.youtube.com/watch?v='+r.videoId;link.target='_blank';link.rel='noopener noreferrer';label.append(link,tags(r.tags));wrapper.append(img,label);video.append(wrapper);
  cell(tr,r.channel);const time=cell(tr,r.date+(r.time?' · '+r.time:''));time.append(node('div','muted',r.timeSource==='youtube'?'YouTube time':r.timeSource==='youtube-date'?'Date only':r.timeSource==='logged'?'Logged time':'Recorded time'));
  const views=cell(tr,fmt(r.views),'num');if(r.unavailable)views.append(node('div','muted','Refresh unavailable'));cell(tr,Number.isSafeInteger(r.delta)?(r.delta>0?'+':'')+fmt(r.delta):'—',r.delta>0?'num positive':r.delta<0?'num negative':'num');cell(tr,stamp(r.updated));rows.append(tr);
 }
 $('videoPageInfo').textContent=records.length?(from+1)+'–'+Math.min(records.length,from+size)+' of '+records.length:'0 videos';$('videoPrev').disabled=videoPage<=1;$('videoNext').disabled=videoPage>=last;
}
$('loginForm').onsubmit=async event=>{event.preventDefault();$('loginButton').disabled=true;loginError('');try{const result=await api('/login','POST',{email:$('email').value.trim(),password:$('password').value});$('password').value='';showDashboard(result.email);await loadList()}catch(e){loginError(e.message)}finally{$('loginButton').disabled=false}};
$('logout').onclick=async()=>{if(busy)return;$('logout').disabled=true;try{await api('/logout','POST',{});location.reload()}catch(e){handleError(e)}finally{$('logout').disabled=false}};
function refreshRecords(){return selectedUser?openUser(selectedUser,true):loadList()}
$('refresh').onclick=$('floatingRefresh').onclick=refreshRecords;
let deleteTarget=null,deleting=false;
function showAdminDelete(channel){
 if(busy||!detail?.data||!Number.isSafeInteger(detail.revision))return;
 const count=detail.data.records.filter(r=>fold(r.channel)===fold(channel)).length;
 deleteTarget={userId:selectedUser,channel,revision:detail.revision};
 $('adminDeleteDetails').textContent='Remove "'+channel+'" and '+count+' video record'+(count===1?'':'s')+' from '+detail.user.email+'?';
 $('adminDeleteError').hidden=true;$('adminDeleteDialog').showModal();
}
$('adminCancelDelete').onclick=()=>{if(!deleting)$('adminDeleteDialog').close()};
$('adminDeleteDialog').addEventListener('cancel',event=>{if(deleting)event.preventDefault()});
$('adminDeleteForm').onsubmit=async event=>{
 event.preventDefault();if(deleting||busy||!deleteTarget)return;
 deleting=true;setBusy(true);$('adminConfirmDelete').disabled=true;$('adminCancelDelete').disabled=true;$('adminDeleteError').hidden=true;
 const target=deleteTarget;let result;
 try{
  result=await api('/users/'+encodeURIComponent(target.userId)+'/channels','DELETE',{channel:target.channel,revision:target.revision});
  $('adminDeleteDialog').close();
 }catch(e){$('adminDeleteError').textContent=e.message;$('adminDeleteError').hidden=false;if(e.status===401){$('adminDeleteDialog').close();showLogin(e.message)}}
 finally{deleting=false;setBusy(false);$('adminConfirmDelete').disabled=false;$('adminCancelDelete').disabled=false}
 if(result){
  await loadList();
  if(!$('dashboard').hidden)await openUser(target.userId);
  if(!$('dashboard').hidden)toast('Channel and '+result.deletedVideos+' video record'+(result.deletedVideos===1?'':'s')+' removed.');
 }
};

let resetTarget=null,resetting=false;
const resetDialog=$('resetPasswordDialog');
function clearResetFields(){$('resetPasswordForm').reset();$('resetPasswordError').hidden=true;$('resetPasswordError').textContent=''}
$('resetUserPassword').onclick=()=>{
 if(busy||!selectedUser||!detail?.user)return;
 resetTarget={id:selectedUser,email:detail.user.email};clearResetFields();
 $('resetPasswordAccount').textContent=resetTarget.email;resetDialog.showModal();
};
$('cancelPasswordReset').onclick=()=>{if(!resetting)resetDialog.close()};
resetDialog.addEventListener('cancel',event=>{if(resetting)event.preventDefault()});
resetDialog.addEventListener('close',()=>{clearResetFields();resetTarget=null});
$('resetPasswordForm').onsubmit=async event=>{
 event.preventDefault();if(resetting||busy||!resetTarget)return;
 const newPassword=$('newUserPassword').value,confirmPassword=$('confirmUserPassword').value,administratorPassword=$('resetAdminPassword').value;
 const error=$('resetPasswordError');
 if(newPassword!==confirmPassword){error.textContent='The passwords do not match.';error.hidden=false;return}
 resetting=true;setBusy(true);error.hidden=true;
 $('confirmPasswordReset').disabled=true;$('cancelPasswordReset').disabled=true;
 const target=resetTarget;
 try{
  await api('/users/'+encodeURIComponent(target.id)+'/password','POST',{newPassword,confirmPassword,administratorPassword});
  clearResetFields();resetDialog.close();toast('Password changed for '+target.email+'. Existing sessions have been signed out.');
 }catch(e){
  $('resetAdminPassword').value='';error.textContent=e.message;error.hidden=false;
  if(e.status===401){resetDialog.close();showLogin(e.message)}
 }finally{resetting=false;setBusy(false);$('confirmPasswordReset').disabled=false;$('cancelPasswordReset').disabled=false}
};
$('searchForm').onsubmit=e=>{e.preventDefault();if(busy)return;search=$('search').value.trim();page=1;loadList()};
$('prevPage').onclick=()=>{if(!busy&&page>1){page--;loadList()}};
$('nextPage').onclick=()=>{if(!busy){page++;loadList()}};
$('backToUsers').onclick=()=>loadList();
$('allVideos').onclick=()=>{selectedChannel=null;videoPage=1;renderChannels();renderVideos()};
$('videoSearch').oninput=()=>{videoPage=1;renderVideos()};
$('videoPrev').onclick=()=>{if(videoPage>1){videoPage--;renderVideos()}};
$('videoNext').onclick=()=>{videoPage++;renderVideos()};
(async()=>{try{const result=await api('/me');showDashboard(result.email);await loadList()}catch(e){showLogin(e.status===401?'':e.message)}})();
