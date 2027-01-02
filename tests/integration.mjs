import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {scryptSync} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const users=new Map(),states=new Map(),sessions=new Map(),adminSessions=new Set();
const legacy={channels:['Old channel'],records:[],lastRefresh:null,lastRun:null};
const execute=async(sql,args=[])=>{
 if(sql.startsWith('INSERT INTO ledger_users')){if(users.has(args[0]))throw Object.assign(Error('duplicate'),{code:'ER_DUP_ENTRY'});const id=users.size+1;users.set(args[0],{id,email:args[0],password_hash:args[1].slice(0,160),created_at:new Date().toISOString()});return [{insertId:id}]}
 if(sql.startsWith('INSERT INTO ledger_user_state')){states.set(args[0],{revision:0,payload:args[1]});return [{affectedRows:1}]}
 if(sql.startsWith('SELECT id,email,password_hash'))return [[users.get(args[0])].filter(Boolean)];
 if(sql.startsWith('SELECT password_hash FROM ledger_users'))return [[...users.values()].filter(u=>String(u.id)===String(args[0])).map(u=>({password_hash:u.password_hash}))];
 if(sql.startsWith('UPDATE ledger_users SET password_hash')){const user=[...users.values()].find(u=>String(u.id)===String(args[1]));if(!user)return [{affectedRows:0}];user.password_hash=args[0].slice(0,160);return [{affectedRows:1}]}
 if(sql.startsWith('DELETE FROM ledger_sessions WHERE user_id')){let n=0;for(const [key,id] of sessions)if(String(id)===String(args[0])){sessions.delete(key);n++}return [{affectedRows:n}]}
 if(sql.startsWith('INSERT INTO ledger_admin_sessions')){adminSessions.add(args[0]);return [{affectedRows:1}]}
 if(sql.startsWith('DELETE FROM ledger_admin_sessions WHERE token_hash')){adminSessions.delete(args[0]);return [{affectedRows:1}]}
 if(sql.startsWith('DELETE FROM ledger_admin_sessions WHERE expires_at'))return [{affectedRows:0}];
 if(sql.startsWith('SELECT token_hash FROM ledger_admin_sessions'))return [[...(adminSessions.has(args[0])?[{token_hash:args[0]}]:[])]];
 if(sql.startsWith('SELECT u.id,u.email,u.created_at,s.payload')){
  const rows=[...users.values()].map(u=>({id:u.id,email:u.email,created_at:u.created_at,payload:states.get(u.id)?.payload,revision:states.get(u.id)?.revision})).sort((a,b)=>b.id-a.id);
  if(sql.includes('WHERE u.id=?'))return [rows.filter(u=>String(u.id)===String(args[0]))];
  return [rows.filter(u=>args.length===0||u.id<args[0]).slice(0,25)];
 }
 if(sql.startsWith('INSERT INTO ledger_sessions')){sessions.set(args[0],args[1]);return [{affectedRows:1}]}
 if(sql.startsWith('DELETE FROM ledger_sessions WHERE token_hash')){sessions.delete(args[0]);return [{affectedRows:1}]}
 if(sql.startsWith('DELETE FROM ledger_sessions WHERE expires_at'))return [{affectedRows:0}];
 if(sql.startsWith('SELECT u.id,u.email')){const user=[...users.values()].find(u=>u.id===sessions.get(args[0]));return [[user].filter(Boolean)]}
 if(sql.startsWith('SELECT revision,payload'))return [[states.get(Number(args[0]))].filter(Boolean)];
 if(sql.startsWith('SELECT payload FROM upload_ledger_state'))return [[{payload:JSON.stringify(legacy)}]];
 if(sql.startsWith('UPDATE ledger_user_state')){const state=states.get(Number(args[1])),revision=args[2]??0;if(!state||state.revision!==revision)return [{affectedRows:0}];states.set(Number(args[1]),{revision:revision+1,payload:args[0]});return [{affectedRows:1}]}
 throw Error('Unexpected SQL '+sql)
};
const pool={query:async()=>[[]],execute,getConnection:async()=>({execute,beginTransaction:async()=>{},commit:async()=>{},rollback:async()=>{},release(){}})};
mock.module('mysql2/promise',{defaultExport:{createPool:()=>pool}});
process.env.ADMIN_PASSWORD='legacy-test-password';process.env.ADMIN_PANEL_EMAIL='admin-test@example.com';process.env.ADMIN_PANEL_PASSWORD='admin-test-only-password';process.env.DATABASE_URL='mysql://test:test@127.0.0.1/test';process.env.NODE_ENV='development';process.env.PORT='31001';process.env.APP_ORIGIN='http://127.0.0.1:31001';
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,options)=>{if(String(input).startsWith('https://www.youtube.com/watch'))return new Response('var ytInitialPlayerResponse = '+JSON.stringify({playabilityStatus:{status:'OK'},videoDetails:{videoId:'abcdefghijk',title:'Test video',viewCount:'500'},microformat:{playerMicroformatRenderer:{publishDate:'2026-12-30T08:30:00Z'}}})+';');if(String(input).startsWith('https://www.youtube.com/oembed'))return Response.json({title:'Test video'});return realFetch(input,options)};
try{
 await import('../server.js');
 const url='http://127.0.0.1:31001';
 for(let n=0;n<20;n++){try{if((await realFetch(url+'/health')).ok)break}catch{}await new Promise(r=>setTimeout(r,50))}
 assert.equal((await realFetch(url+'/health')).status,200);
 assert.equal((await realFetch(url+'/api/state')).status,401);
 const home=await realFetch(url+'/');assert.equal(home.status,200);assert.match(await home.text(),/Create account/);
 const call=(path,method='GET',data,session,origin=url,account=session?.email)=>realFetch(url+path,{method,headers:{...(session?{Cookie:session.cookie}:{}),...(account?{'X-Ledger-Account':account}:{}),...(method!=='GET'?{'Content-Type':'application/json',Origin:origin}:{})},...(data!==undefined?{body:JSON.stringify(data)}:{})});
 const password='Test1234';
 assert.equal((await call('/api/auth/signup','POST',{email:'short@example.com',password:'1234567'})).status,400);
 const create=async email=>{const r=await call('/api/auth/signup','POST',{email,password});assert.equal(r.status,200);const cookie=r.headers.get('set-cookie');assert.match(cookie,/HttpOnly/);assert.match(cookie,/SameSite=Lax/);return {email,cookie:cookie.split(';')[0]}};
 const a=await create('first@example.com'),b=await create('second@example.com');
 assert.equal(users.get(a.email).password_hash.length,97);assert.equal(users.get(b.email).password_hash.length,97);
 assert.notEqual(a.cookie,b.cookie);assert.notEqual(users.get(a.email).password_hash,users.get(b.email).password_hash);assert.ok(!users.get(a.email).password_hash.includes(password));
 assert.equal((await call('/api/auth/signup','POST',{email:a.email,password})).status,409);
 assert.equal((await call('/api/auth/login','POST',{email:a.email,password:'wrong-password-123'})).status,401);
 const data={channels:['Example'],records:[{id:'example-id',videoId:'abcdefghijk',channel:'Example',title:'Test video',date:'2026-12-30',time:'14:00',timeSource:'youtube-api',publishedAt:'2026-12-30T08:30:00.000Z',created:Date.now(),views:400}],lastRefresh:null,lastRun:null};
 const put=(revision,session,origin=url,account=session.email)=>call('/api/state','PUT',{revision,data},session,origin,account);
 assert.equal((await put(0,a,'https://unrelated.test')).status,403);
 assert.equal((await put(0,a)).status,200);
 assert.equal((await put(0,a)).status,409);
 assert.equal((await put(0,b,url,a.email)).status,409);
 assert.equal((await call('/api/state','GET',undefined,b,url,a.email)).status,409);
 assert.equal((await (await call('/api/state','GET',undefined,b)).json()).data.records.length,0);
 const saved=await (await call('/api/state','GET',undefined,a)).json();assert.equal(saved.revision,1);assert.equal(saved.data.records[0].views,400);assert.equal(saved.data.records[0].publishedAt,'2026-12-30T08:30:00.000Z');
 assert.deepEqual(saved.data.channelTags,[]);assert.deepEqual(saved.data.tasks,[]);assert.deepEqual(saved.data.dailyTasks,[]);assert.deepEqual(saved.data.channelDailyTasks,[]);assert.deepEqual(saved.data.records[0].tags,[]);
 const tagged={...data,channelDailyTasks:[{channel:'Example',date:'2026-12-30',made:true,uploaded:false,note:'Edit the intro'},{channel:'Example',date:'2026-12-31',made:false,uploaded:false,note:'Plan next short'}],dailyTasks:[{date:'2026-12-30',made:true,uploaded:false},{date:'2026-12-31',made:true,uploaded:true}],tasks:[{id:'campaign-task',name:'Campaign review',link:'https://discord.com/channels/123/456',tags:['US','Comedy','High priority'],status:'doing',created:Date.now()}],channelTags:[{channel:'example',tags:['  Campaign A  ','US','campaign a']}],records:[{...data.records[0],tags:['Editor 1','Comedy','comedy']}]};
 const saveTagged=payload=>call('/api/state','PUT',{revision:1,data:payload},a);
 assert.equal((await saveTagged({...tagged,channelTags:[{channel:'unknown',tags:['Private']}]})).status,400);
 assert.equal((await saveTagged({...tagged,records:[{...tagged.records[0],tags:['x'.repeat(41)]}]})).status,400);
 assert.equal((await saveTagged({...tagged,tasks:[{...tagged.tasks[0],link:'javascript:alert(1)'}]})).status,400);
 assert.equal((await saveTagged({...tagged,tasks:[{...tagged.tasks[0],status:'unknown'}]})).status,400);
 assert.equal((await saveTagged({...tagged,dailyTasks:[{date:'2026-02-30',made:true,uploaded:false}]})).status,400);
 assert.equal((await saveTagged({...tagged,dailyTasks:[{date:'2026-12-30',made:'yes',uploaded:false}]})).status,400);
 assert.equal((await saveTagged({...tagged,dailyTasks:[tagged.dailyTasks[0],tagged.dailyTasks[0]]})).status,400);
 assert.equal((await saveTagged({...tagged,channelDailyTasks:[{channel:'Unknown',date:'2026-12-30',made:true,uploaded:true}]})).status,400);
 assert.equal((await saveTagged({...tagged,channelDailyTasks:[tagged.channelDailyTasks[0],{...tagged.channelDailyTasks[0],channel:'example'}]})).status,400);
 assert.equal((await saveTagged({...tagged,channelDailyTasks:[{...tagged.channelDailyTasks[0],date:'2026-02-30'}]})).status,400);
 assert.equal((await saveTagged({...tagged,channelDailyTasks:[{...tagged.channelDailyTasks[0],note:'x'.repeat(251)}]})).status,400);

 assert.equal((await saveTagged({...tagged,tasks:[{...tagged.tasks[0],tags:['x'.repeat(41)]}]})).status,400);
 assert.equal((await saveTagged({...tagged,tasks:[{...tagged.tasks[0],tags:Array.from({length:13},(_,i)=>'Tag '+i)}]})).status,400);
 assert.equal((await saveTagged({...tagged,tasks:[{...tagged.tasks[0],tags:[' US ','Comedy','us','High priority']}]})).status,200);
 const savedTags=(await (await call('/api/state','GET',undefined,a)).json()).data;
 assert.deepEqual(savedTags.channelTags,[{channel:'Example',tags:['Campaign A','US']}]);
 assert.deepEqual(savedTags.records[0].tags,['Editor 1','Comedy']);assert.deepEqual(savedTags.tasks,tagged.tasks);assert.deepEqual(savedTags.dailyTasks,tagged.dailyTasks);assert.deepEqual(savedTags.channelDailyTasks,tagged.channelDailyTasks);
 const otherState=(await (await call('/api/state','GET',undefined,b)).json()).data;assert.deepEqual(otherState.channelTags,[]);assert.deepEqual(otherState.tasks,[]);assert.deepEqual(otherState.dailyTasks,[]);assert.deepEqual(otherState.channelDailyTasks,[]);

 assert.equal((await call('/api/legacy/import','POST',{password:'incorrect'},b)).status,403);
 assert.equal((await call('/api/legacy/import','POST',{password:'legacy-test-password'},b)).status,200);
 assert.deepEqual((await (await call('/api/state','GET',undefined,b)).json()).data.channels,['Old channel']);
 assert.equal((await call('/api/legacy/import','POST',{password:'legacy-test-password'},a)).status,409);
 const view=await call('/api/views','POST',{ids:['abcdefghijk'],mode:'views'},a);assert.equal((await view.json()).items[0].views,500);
 const initial=await call('/api/views','POST',{ids:['abcdefghijk'],mode:'metadata'},a);const meta=(await initial.json()).items[0];assert.equal(meta.views,500);assert.equal(meta.title,'Test video');assert.equal(meta.publishedAt,'2026-12-30T08:30:00Z');
 assert.equal((await call('/api/auth/logout','POST',{},a)).status,200);
 assert.equal((await call('/api/state','GET',undefined,a)).status,401);
 const login=await call('/api/auth/login','POST',{email:a.email,password});assert.equal(login.status,200);const renewed={email:a.email,cookie:login.headers.get('set-cookie').split(';')[0]};
 const restored=(await (await call('/api/state','GET',undefined,renewed)).json()).data;assert.equal(restored.records[0].views,400);assert.deepEqual(restored.records[0].tags,['Editor 1','Comedy']);assert.deepEqual(restored.channelTags,[{channel:'Example',tags:['Campaign A','US']}]);assert.deepEqual(restored.tasks,tagged.tasks);assert.deepEqual(restored.dailyTasks,tagged.dailyTasks);assert.deepEqual(restored.channelDailyTasks,tagged.channelDailyTasks);
 // Exact views are still available when the player omits viewCount.
 const {parseVideo}=await import('../youtube.js');
 const player='<script>var ytInitialPlayerResponse = '+JSON.stringify({playabilityStatus:{status:'OK'},videoDetails:{videoId:'abcdefghijk',title:'Test'}})+'</script>';
 assert.equal(parseVideo(player+'<meta content="742" itemprop="interactionCount">','abcdefghijk').views,742);
 assert.equal(parseVideo(player+'<meta itemprop="interactionCount" content="0">','abcdefghijk').views,0);
 const initialData={contents:{twoColumnWatchNextResults:{results:{results:{contents:[{videoPrimaryInfoRenderer:{viewCount:{videoViewCountRenderer:{viewCount:{simpleText:'12,345 views'}}}}}]}}}}};
 assert.equal(parseVideo(player+'<script>var ytInitialData = '+JSON.stringify(initialData)+'</script>','abcdefghijk').views,12345);
 assert.equal(parseVideo(player+'<meta itemprop="interactionCount" content="12K">','abcdefghijk').views,undefined);
 assert.equal(parseVideo(player,'abcdefghijL'),null);
 assert.equal(parseVideo('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};</script>','abcdefghijk'),null);
 // The official optional API returns exact counts in a single batch, no key exposed.
 const originalFetch=globalThis.fetch;let apiCalls=0;
 process.env.YOUTUBE_API_KEY='test-key-not-a-real-credential';
 globalThis.fetch=async(input,options)=>{
  if(String(input).startsWith('https://youtube.googleapis.com/youtube/v3/videos')){
   apiCalls++;const parsed=new URL(input);assert.equal(parsed.searchParams.get('id'),'abcdefghijk,abcdefghijL');
   return Response.json({items:[{id:'abcdefghijk',snippet:{title:'Official title',publishedAt:'2026-12-30T08:30:00Z'},status:{privacyStatus:'public'},statistics:{viewCount:'123456'}},{id:'abcdefghijL',statistics:{viewCount:'0'}}]});
  }
  return originalFetch(input,options);
 };
 const official=await (await call('/api/views','POST',{ids:['abcdefghijk','abcdefghijL'],mode:'metadata'},renewed)).json();
 assert.equal(official.source,'youtube-data-api');assert.equal(apiCalls,1);assert.equal(official.items[0].views,123456);assert.equal(official.items[0].publishedAt,'2026-12-30T08:30:00Z');assert.equal(official.items[0].publicationSource,'api');assert.equal(official.items[1].views,0);assert.ok(!JSON.stringify(official).includes('test-key-not-a-real-credential'));
 globalThis.fetch=async(input,options)=>String(input).startsWith('https://youtube.googleapis.com/')?new Response('',{status:403}):originalFetch(input,options);
 const fallback=await (await call('/api/views','POST',{ids:['abcdefghijk'],mode:'views'},renewed)).json();assert.equal(fallback.source,'public-page');assert.equal(fallback.items[0].views,500);
 delete process.env.YOUTUBE_API_KEY;globalThis.fetch=originalFetch;
 const adminPage=await realFetch(url+'/admin');assert.equal(adminPage.status,200);assert.match(await adminPage.text(),/Administrator sign in/);
 assert.equal((await call('/api/admin/overview')).status,401);
 assert.equal((await call('/api/admin/overview','GET',undefined,renewed)).status,401);
 assert.equal((await call('/api/admin/users/1','GET',undefined,renewed)).status,401);
 assert.equal((await call('/api/admin/login','POST',{email:a.email,password})).status,401);
 assert.equal((await call('/api/admin/login','POST',{email:'admin-test@example.com',password:'wrong-admin-password'})).status,401);
 assert.equal((await call('/api/admin/login','POST',{email:'admin-test@example.com',password:'admin-test-only-password'},undefined,'https://unrelated.test')).status,403);
 const adminLogin=await call('/api/admin/login','POST',{email:'admin-test@example.com',password:'admin-test-only-password'});
 assert.equal(adminLogin.status,200);const adminCookie=adminLogin.headers.get('set-cookie');assert.match(adminCookie,/HttpOnly/);assert.match(adminCookie,/SameSite=Strict/);assert.match(adminCookie,/Path=\/api\/admin/);
 const admin={cookie:adminCookie.split(';')[0],email:'admin-test@example.com'};
 const overview=await (await call('/api/admin/overview','GET',undefined,admin)).json();
 assert.equal(overview.totals.users,2);assert.equal(overview.totals.channels,2);assert.equal(overview.totals.videos,1);assert.equal(overview.totals.views,400);
 assert.equal(overview.users.length,2);assert.ok(!JSON.stringify(overview).includes('password_hash'));
 const first=(await (await call('/api/admin/overview?search=Example','GET',undefined,admin)).json());
 assert.equal(first.matched,2); // both account emails contain example.com
 const specific=(await (await call('/api/admin/overview?search=Old%20channel','GET',undefined,admin)).json());assert.equal(specific.matched,1);assert.equal(specific.users[0].email,b.email);
 const userDetail=await (await call('/api/admin/users/1','GET',undefined,admin)).json();assert.equal(userDetail.user.email,a.email);assert.equal(userDetail.data.records[0].views,400);assert.deepEqual(userDetail.data.records[0].tags,['Editor 1','Comedy']);assert.ok(!JSON.stringify(userDetail).includes('password_hash'));assert.equal(userDetail.data.tasks,undefined);assert.equal(userDetail.data.dailyTasks,undefined);assert.equal(userDetail.data.channelDailyTasks,undefined);
 assert.equal((await call('/api/admin/users/1','DELETE',{},admin)).status,404);
 assert.equal((await call('/api/state','GET',undefined,admin)).status,401);
 assert.equal((await call('/api/admin/users/1/channels','DELETE',{channel:'Example',revision:userDetail.revision},renewed)).status,401);
 assert.equal((await call('/api/channels','DELETE',{channel:'Example',revision:1},b)).status,404);
 assert.equal((await call('/api/channels','DELETE',{channel:'Old channel',revision:0},b)).status,409);
 assert.equal((await call('/api/channels','DELETE',{channel:'Old channel',revision:1},b,'https://unrelated.test')).status,403);
 const userRemoved=await (await call('/api/channels','DELETE',{channel:'Old channel',revision:1},b)).json();assert.equal(userRemoved.deletedVideos,0);assert.deepEqual(userRemoved.data.channels,[]);
 const aState=await (await call('/api/state','GET',undefined,renewed)).json();
 const keepCheck={channel:'Keep me',date:'2026-12-31',made:true,uploaded:true,note:'Keep this note'};
 const taggedKeep={...aState.data,channelDailyTasks:[...aState.data.channelDailyTasks,keepCheck],channels:['Example','Keep me'],channelTags:[...aState.data.channelTags,{channel:'Keep me',tags:['Keep']}],records:[...aState.data.records,{...aState.data.records[0],id:'keep-id',videoId:'abcdefghijL',channel:'Keep me',views:321,updated:'2026-12-30T12:00:00Z'}],lastRun:{at:'2026-12-30T12:00:00Z',delta:10,compared:1,baseline:0,refreshed:1,failed:0}};
 assert.equal((await call('/api/state','PUT',{revision:aState.revision,data:taggedKeep},renewed)).status,200);
 assert.equal((await call('/api/admin/users/1/channels','DELETE',{channel:'Example',revision:aState.revision},admin)).status,409);
 assert.equal((await call('/api/admin/users/1/channels','DELETE',{channel:'Example',revision:aState.revision+1},admin,'https://unrelated.test')).status,403);
 const adminRemoval=await call('/api/admin/users/1/channels','DELETE',{channel:'example',revision:aState.revision+1},admin);assert.equal(adminRemoval.status,200);
 const removal=await adminRemoval.json();assert.equal(removal.deletedVideos,1);assert.deepEqual(removal.data.channels,['Keep me']);assert.equal(removal.data.records[0].views,321);assert.equal(removal.data.tasks,undefined);assert.deepEqual(removal.data.channelTags,[{channel:'Keep me',tags:['Keep']}]);assert.equal(removal.data.lastRun,null);assert.equal(removal.data.lastRefresh,'2026-12-30T12:00:00.000Z');
 assert.equal((await call('/api/state','PUT',{revision:aState.revision+1,data:taggedKeep},renewed)).status,409);
 const retained=(await (await call('/api/state','GET',undefined,renewed)).json()).data;assert.deepEqual(retained.channels,['Keep me']);assert.deepEqual(retained.tasks,tagged.tasks);assert.deepEqual(retained.dailyTasks,tagged.dailyTasks);assert.deepEqual(retained.channelDailyTasks,[keepCheck]);
 assert.equal((await call('/api/admin/users/1/channels','DELETE',{channel:'Example',revision:removal.revision},admin)).status,404);
 const resetPath='/api/admin/users/1/password',newPassword='NewTest5678',resetBody={newPassword,confirmPassword:newPassword,administratorPassword:'admin-test-only-password'};
 assert.equal((await call(resetPath,'POST',resetBody)).status,401);
 assert.equal((await call(resetPath,'POST',resetBody,renewed)).status,401);
 assert.equal((await call(resetPath,'POST',resetBody,admin,'https://unrelated.test')).status,403);
 assert.equal((await call(resetPath,'POST',{...resetBody,administratorPassword:'incorrect'},admin)).status,403);
 assert.equal((await call(resetPath,'POST',{...resetBody,newPassword:'short',confirmPassword:'short'},admin)).status,400);
 assert.equal((await call(resetPath,'POST',{...resetBody,confirmPassword:'different'},admin)).status,400);
 const beforeHash=users.get(a.email).password_hash;
 const reset=await call(resetPath,'POST',resetBody,admin);assert.equal(reset.status,200);assert.deepEqual(await reset.json(),{ok:true});
 assert.notEqual(users.get(a.email).password_hash,beforeHash);assert.ok(!users.get(a.email).password_hash.includes(newPassword));
 assert.equal((await call('/api/state','GET',undefined,renewed)).status,401);
 assert.equal((await call('/api/state','GET',undefined,b)).status,200);
 assert.equal((await call('/api/auth/login','POST',{email:a.email,password})).status,401);
 const newLogin=await call('/api/auth/login','POST',{email:a.email,password:newPassword});assert.equal(newLogin.status,200);
 assert.equal(users.get(a.email).password_hash.length,97);
 // Reproduce Hostinger's exact 160-character legacy truncation after reset.
 const oldHash=(value,salt='a'.repeat(32))=>salt+':'+scryptSync(value,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex');
 const legacyHash=oldHash(newPassword);assert.equal(legacyHash.length,161);
 users.get(a.email).password_hash=legacyHash.slice(0,160);
 const logFromOtherIp=(email,password)=>realFetch(url+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:url,'X-Forwarded-For':'198.51.100.12'},body:JSON.stringify({email,password})});
 assert.equal((await logFromOtherIp(a.email,'wrong-password')).status,401);
 const recoveredLogin=await logFromOtherIp(a.email,newPassword);assert.equal(recoveredLogin.status,200);
 assert.equal(users.get(a.email).password_hash.length,97);
 assert.equal((await logFromOtherIp(a.email,newPassword)).status,200);
 // Complete old 161-character hashes also verify and upgrade.
 users.get(b.email).password_hash=oldHash(password,'b'.repeat(32));
 assert.equal((await logFromOtherIp(b.email,password)).status,200);
 assert.equal(users.get(b.email).password_hash.length,97);
 // Corrupt hashes must reject safely rather than throwing a crypto length error.
 users.get(b.email).password_hash='a'.repeat(32)+':abcd';
 assert.equal((await logFromOtherIp(b.email,password)).status,401);
 assert.equal((await logFromOtherIp('notfound@example.com',password)).status,401);

 const resetSession={email:a.email,cookie:newLogin.headers.get('set-cookie').split(';')[0]};
 assert.deepEqual((await (await call('/api/state','GET',undefined,resetSession)).json()).data,retained);
 assert.equal((await call('/api/admin/logout','POST',{},admin)).status,200);
 assert.equal((await call('/api/admin/overview','GET',undefined,admin)).status,401);
 const adminHtml=await readFile('public/admin.html','utf8');
 assert.match(adminHtml,/<details id="resetPasswordPanel"[^>]*><summary[^>]*id="resetUserPassword">Reset password<\/summary>/);
 assert.match(adminHtml,/admin\.js\?v=publication-grid-6/);
 const adminJs=await readFile('public/admin.js','utf8');
 const resetUi=adminJs.slice(adminJs.indexOf('let resetting=false;'),adminJs.indexOf("$('searchForm').onsubmit"));
 const elements=new Map(),calls=[],messages=[];
 const element=id=>{if(!elements.has(id))elements.set(id,{value:'',open:false,hidden:true,disabled:false,addEventListener(){},reset(){for(const name of ['newUserPassword','confirmUserPassword','resetAdminPassword'])element(name).value=''}});return elements.get(id)};
 const uiContext=vm.createContext({$:element,busy:false,selectedUser:'1',detail:{user:{email:'first@example.com'}},setBusy(v){uiContext.busy=v},api:async(path,method,body)=>{calls.push({path,method,body});return {ok:true}},toast:m=>messages.push(m),showLogin(){},encodeURIComponent});
 vm.runInContext(resetUi,uiContext);
 element('resetPasswordPanel').open=true;element('newUserPassword').value='NewTest5678';element('confirmUserPassword').value='Different123';element('resetAdminPassword').value='admin-test-only-password';
 await element('resetPasswordForm').onsubmit({preventDefault(){}});assert.equal(calls.length,0);assert.equal(element('resetPasswordError').hidden,false);
 element('confirmUserPassword').value='NewTest5678';
 await element('resetPasswordForm').onsubmit({preventDefault(){}});assert.equal(calls.length,1);assert.equal(calls[0].path,'/users/1/password');assert.equal(calls[0].method,'POST');assert.equal(element('resetPasswordPanel').open,false);assert.equal(element('newUserPassword').value,'');assert.match(messages[0],/Password changed/);
 const js=await readFile('public/app.js','utf8');
 // Two tabs start from the same saved revision. One saves a checkbox and a
 // video view update; the other saves a note. Reproduce the actual 409, then
 // exercise the production browser save loop against the running Express API.
 const start=await (await call('/api/state','GET',undefined,resetSession)).json();
 const day='2026-12-31',entry={channel:'Keep me',date:day,made:true,uploaded:true,note:'Keep this note'};
 const nextRemote={...start.data,records:start.data.records.map(r=>({...r,views:907})),channelDailyTasks:[{...entry,uploaded:false}]};
 const noteEdit={...start.data,channelDailyTasks:[{...entry,note:'New note from second tab'}]};
 assert.equal((await call('/api/state','PUT',{revision:start.revision,data:nextRemote},resetSession)).status,200);
 assert.equal((await call('/api/state','PUT',{revision:start.revision,data:noteEdit},resetSession)).status,409);
 const saveElements=new Map(),httpStatuses=[];
 const saveContext=vm.createContext({
  $:id=>{if(!saveElements.has(id))saveElements.set(id,{});return saveElements.get(id)},
  fold:s=>String(s).trim().toLowerCase(),projectPublication:r=>r,render(){},
  fetch:async(path,opts)=>{const response=await call(path,opts.method||'GET',opts.body?JSON.parse(opts.body):undefined,resetSession,url,opts.headers['X-Ledger-Account']);httpStatuses.push(response.status);return response}
 });
 vm.runInContext("let records=[],channels=[],channelTags=[],tasks=[],dailyTasks=[],channelDailyTasks=[],lastRefresh=null,lastRun=null,active=null,accountEmail='first@example.com';"+js.slice(js.indexOf('let revision=0,'),js.indexOf("window.addEventListener('beforeunload'"))+js.slice(js.indexOf('function channelDayKey('),js.indexOf('function channelChecklistRows(')),saveContext);
 saveContext.start=start;saveContext.noteEdit=noteEdit;
 vm.runInContext('applyState(start);cloudReady=true;channelDailyTasks=noteEdit.channelDailyTasks;pending=cloneState(snapshot())',saveContext);
 await saveContext.flush();
 assert.deepEqual(httpStatuses,[409,200,200]);
 assert.equal(saveElements.get('cloudStatus').textContent,'Saved to database');
 assert.equal(vm.runInContext('pending===null&&!saving&&!conflict',saveContext),true);
 const afterMerge=await (await call('/api/state','GET',undefined,resetSession)).json();
 assert.equal(afterMerge.data.records[0].views,907);
 assert.deepEqual(afterMerge.data.channelDailyTasks,[{...entry,uploaded:false,note:'New note from second tab'}]);
 for(const field of ['channels','channelTags','tasks','dailyTasks','lastRefresh','lastRun'])assert.deepEqual(afterMerge.data[field],start.data[field]);
 // Clearing an existing note and checking a different date independently
 // must persist too, even when a competing tab saves during the request.
 const anotherDay={channel:'Keep me',date:'2026-12-30',made:true,uploaded:false};
 assert.equal((await call('/api/state','PUT',{revision:afterMerge.revision,data:{...afterMerge.data,channelDailyTasks:[...afterMerge.data.channelDailyTasks,anotherDay]}},resetSession)).status,200);
 vm.runInContext("channelDailyTasks=channelDailyTasks.map(({note,...d})=>d);pending=cloneState(snapshot())",saveContext);
 await saveContext.flush();
 const afterClear=await (await call('/api/state','GET',undefined,resetSession)).json();
 assert.deepEqual(afterClear.data.channelDailyTasks,[anotherDay,{channel:'Keep me',date:day,made:true,uploaded:false}]);
 // Same-field conflicting notes are never silently overwritten.
 const competing={...afterClear.data,channelDailyTasks:afterClear.data.channelDailyTasks.map(d=>d.date===day?{...d,note:'Remote note'}:d)};
 assert.equal((await call('/api/state','PUT',{revision:afterClear.revision,data:competing},resetSession)).status,200);
 vm.runInContext("channelDailyTasks=channelDailyTasks.map(d=>d.date==='2026-12-31'?{...d,note:'Local draft'}:d);pending=cloneState(snapshot())",saveContext);
 await saveContext.flush();
 assert.equal(vm.runInContext('conflict&&pending.channelDailyTasks.some(d=>d.note==="Local draft")',saveContext),true);
 assert.equal(saveElements.get('cloudActions').hidden,false);
 assert.deepEqual((await (await call('/api/state','GET',undefined,resetSession)).json()).data.channelDailyTasks,competing.channelDailyTasks);
 // A deleted channel cannot be restored by a stale checklist edit.
 assert.throws(()=>saveContext.mergeWorkspaceChanges(afterClear.data,competing,{...afterClear.data,channels:[],records:[],channelTags:[],channelDailyTasks:[]}),/removed/);
 // Optional campaign fields and first-day observations round-trip without
 // altering pre-existing account data, nor exposing campaign notes to admins.
 const analyticsState=await (await call('/api/state','GET',undefined,resetSession)).json();
 const publication='2026-12-30T08:30:00.000Z',startAt=Date.parse(publication);
 const history=[[startAt+3600000,90],[startAt+7200000,125]];
 const campaign={...analyticsState.data.tasks[0],channel:'Clips channel',note:'Post after 8pm',tags:['US','Comedy','High priority']};
 const saveAnalytics={...analyticsState.data,tasks:[campaign,...analyticsState.data.tasks.slice(1)],records:analyticsState.data.records.map(r=>({...r,publishedAt:publication,timeSource:'youtube-api',viewHistory:history}))};
 assert.equal((await call('/api/state','PUT',{revision:analyticsState.revision,data:{...saveAnalytics,tasks:[{...campaign,note:'x'.repeat(251)}]}},resetSession)).status,400);
 assert.equal((await call('/api/state','PUT',{revision:analyticsState.revision,data:{...saveAnalytics,records:saveAnalytics.records.map(r=>({...r,viewHistory:[[startAt,-5]]}))}},resetSession)).status,400);
 assert.equal((await call('/api/state','PUT',{revision:analyticsState.revision,data:saveAnalytics},resetSession)).status,200);
 const persistedAnalytics=(await (await call('/api/state','GET',undefined,resetSession)).json()).data;
 assert.deepEqual(persistedAnalytics.tasks[0],campaign);
 assert.deepEqual(persistedAnalytics.records[0].viewHistory,history);
 assert.deepEqual(persistedAnalytics.channelDailyTasks,analyticsState.data.channelDailyTasks);
 assert.equal(persistedAnalytics.records[0].views,analyticsState.data.records[0].views);
 console.log('PASS: reproduced Daily Tasks 409; field-level note/checkbox recovery, reload persistence, note clearing, unchanged workspace preservation, same-note and deleted-channel protection.');
 const dayHelper=js.slice(js.indexOf('function dailyMonthRows('),js.indexOf('function dailyToggle('));
 const dayContext=vm.createContext({Date,Map,dateKey:d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')});vm.runInContext(dayHelper,dayContext);
 const dayRows=dayContext.dailyMonthRows(2026,11,[{date:'2026-12-01',made:true,uploaded:true},{date:'2026-12-02',made:true,uploaded:false}], '2026-12-03');
 assert.equal(dayRows.length,31);assert.equal(dayRows[0].status,'Complete');assert.equal(dayRows[1].status,'Missed');assert.equal(dayRows[1].made,true);assert.equal(dayRows[2].status,'Pending');assert.equal(dayRows[3].status,'Upcoming');
 assert.equal(dayContext.dailyMonthRows(2026,11,[],'2026-12-04')[2].status,'Missed');
 assert.equal(dayContext.dailyMonthRows(2028,1,[],'2028-02-15').length,29);
 const channelHelper=js.slice(js.indexOf('function channelDayKey('),js.indexOf('function channelCheck('));
 const channelContext=vm.createContext({Map,JSON,fold:s=>String(s).trim().toLowerCase()});vm.runInContext(channelHelper,channelContext);
 const perChannel=channelContext.channelChecklistRows(['Example','Other'],['2026-12-30','2026-12-31','2027-01-01'],[{channel:'example',date:'2026-12-30',made:true,uploaded:false}],'2026-12-31');
 assert.equal(perChannel[0].days[0].made,true);assert.equal(perChannel[0].days[0].status,'Missed');assert.equal(perChannel[1].days[0].made,false);assert.equal(perChannel[1].days[1].status,'Pending');assert.equal(perChannel[0].days[2].status,'Upcoming');
 // Exercise the actual Daily/Monthly rendering and toggle handler with a small DOM fixture.
 const controlNodes=new Map();
 function el(tag='div',cls='',txt=''){return {tag,cls,textContent:String(txt??''),children:[],classList:{toggle(){}},attrs:{},scrollLeft:0,append(...nodes){this.children.push(...nodes)},replaceChildren(...nodes){this.children=nodes},setAttribute(k,v){this.attrs[k]=v},focus(){},scrollIntoView(){}}}
 const getEl=id=>{if(!controlNodes.has(id))controlNodes.set(id,el());return controlNodes.get(id)};
 const todayKey='2026-12-31';let saves=0;
 const fixtureRecords=[{channel:'Example',date:todayKey,time:'14:00',timeSource:'youtube-api',videoId:'abcdefghijk',views:789,title:'Test video'}];
 const dailyRenderContext=vm.createContext({Date,Map,Set,Number,JSON,Intl,encodeURIComponent,fold:s=>String(s).trim().toLowerCase(),$ :getEl,make:el,channels:['Example','Other'],records:fixtureRecords,dailyTasks:[],channelDailyTasks:[],dailyMonth:new Date(2026,11,1),dailyMode:'day',dailySelected:todayKey,dateKey:d=>d?[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-'):todayKey,dateText:s=>s,timeText:s=>s,formatNum:n=>String(n),canEditTask:()=>true,persist:()=>{saves++},toast(){}});
 vm.runInContext(dayHelper+js.slice(js.indexOf('function matrixGroups('),js.indexOf('function renderChannelMatrix('))+js.slice(js.indexOf('function channelDayKey('),js.indexOf('function selectDailyDate(')),dailyRenderContext);
 vm.runInContext('renderDailyTasks()',dailyRenderContext);
 assert.equal(getEl('dailyTaskHead').children.length,6);assert.equal(getEl('dailyTaskRows').children.length,2);
 const firstCheck=getEl('dailyTaskRows').children[0].children[1].children[0];assert.equal(firstCheck.attrs['aria-pressed'],'false');firstCheck.onclick();assert.equal(saves,1);assert.equal(dailyRenderContext.channelDailyTasks[0].channel,'Example');assert.equal(dailyRenderContext.channelDailyTasks[0].made,true);
 assert.match(JSON.stringify(getEl('dailyTaskRows').children),/789 views/);
 const noteButton=getEl('dailyTaskRows').children[1].children[5].children[0];noteButton.onclick();assert.equal(getEl('dailyNoteEditor').hidden,false);getEl('dailyNoteInput').value='Clip idea';vm.runInContext('saveChannelNote()',dailyRenderContext);
 assert.equal(dailyRenderContext.channelDailyTasks.find(d=>d.channel==='Other').note,'Clip idea');assert.equal(dailyRenderContext.channelDailyTasks.find(d=>d.channel==='Other').made,false);
 const otherCheck=getEl('dailyTaskRows').children[1].children[1].children[0];otherCheck.onclick();assert.equal(dailyRenderContext.channelDailyTasks.find(d=>d.channel==='Other').note,'Clip idea');
 getEl('dailyTaskRows').children[1].children[1].children[0].onclick();assert.equal(dailyRenderContext.channelDailyTasks.find(d=>d.channel==='Other').note,'Clip idea');

 vm.runInContext("dailyMode='month';renderDailyTasks()",dailyRenderContext);
 assert.equal(getEl('dailyTaskHead').children.length,32);assert.equal(getEl('dailyTaskRows').children[0].children.length,32);
 assert.equal(getEl('dailyTaskRows').children[0].children[30].children[0].children[0].children[1].textContent,'×');
 assert.equal(getEl('dailyTaskRows').children[0].children[31].children[0].children[0].children[1].textContent,'✓');
 assert.equal(getEl('dailyTaskRows').children[1].children[31].children[2].textContent,'Clip idea');
 const dailyHtml=await readFile('public/index.html','utf8');assert.match(dailyHtml,/id="dailyModeDay"/);assert.match(dailyHtml,/id="dailyModeMonth"/);assert.match(dailyHtml,/id="dailyTaskHead"/);

 const taskHelper=js.slice(js.indexOf('function normalizeTask('),js.indexOf('function canEditTask('));
 const taskContext=vm.createContext({URL,Date,Number,Error});vm.runInContext(js.slice(js.indexOf('const fold='),js.indexOf('const tagsForChannel=')),taskContext);vm.runInContext(taskHelper,taskContext);
 assert.equal(taskContext.normalizeTask({id:'test',name:' Campaign ',link:'https://example.com/work',status:'todo'}).name,'Campaign');
 assert.equal(JSON.stringify(taskContext.normalizeTask({id:'test',name:'Campaign',status:'todo',tags:[' US ','Comedy','us']}).tags),'["US","Comedy"]');
 assert.equal(JSON.stringify(taskContext.normalizeTask({id:'test',name:'Campaign',status:'todo'}).tags),'[]');
 assert.throws(()=>taskContext.normalizeTask({id:'test',name:'Campaign',status:'todo',tags:['x'.repeat(41)]}));
 assert.throws(()=>taskContext.normalizeTask({id:'test',name:'Campaign',link:'javascript:alert(1)',status:'todo'}));
 assert.throws(()=>taskContext.normalizeTask({id:'test',name:'Campaign',link:'https://user:pass@example.com/work',status:'todo'}));
 const metaHelper=js.slice(js.indexOf('function projectPublication('),js.indexOf('function withInitialViews('));
 const matrixHelper=js.slice(js.indexOf('function matrixDates('),js.indexOf('function renderChannelMatrix('));
 const keyDate=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-'),keyTime=d=>[d.getHours(),d.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':');
 const publishContext=vm.createContext({Date,Number,Map,Set,dateKey:keyDate,timeKey:keyTime,fold:s=>String(s).trim().toLowerCase()});
 vm.runInContext(metaHelper+matrixHelper,publishContext);
 const corrected=publishContext.withMetadata({date:'2026-12-31',time:'18:00',timeSource:'recorded'},{publishedAt:'2026-12-29T08:30:00Z',publicationSource:'api'});
 assert.equal(corrected.publishedAt,'2026-12-29T08:30:00.000Z');assert.equal(corrected.timeSource,'youtube-api');assert.equal(corrected.date,keyDate(new Date(corrected.publishedAt)));assert.equal(corrected.time,keyTime(new Date(corrected.publishedAt)));
 assert.equal(publishContext.withMetadata(corrected,{publishedAt:'2026-12-31'}).publishedAt,corrected.publishedAt);
 const dates=publishContext.matrixDates('2026-12-31',7);assert.equal(dates[0],'2026-12-25');assert.equal(dates[6],'2026-12-31');
 const groups=publishContext.matrixGroups([{channel:'Example',date:'2026-12-29',timeSource:'youtube-api'},{channel:'EXAMPLE',date:'2026-12-29',timeSource:'youtube'},{channel:'Example',date:'2026-12-29',timeSource:'logged'}],dates);
 assert.equal(groups.get('example|2026-12-29').length,2);
 const initialHelper=js.slice(js.indexOf('function firstDayObservations('),js.indexOf("$('videoForm').onsubmit"));
 const initialContext=vm.createContext({Date,Number,withMetadata:(r,i)=>({...r,title:i.title||r.title})});
 vm.runInContext(initialHelper,initialContext);
 const baseline=initialContext.withInitialViews({title:'',views:null},{title:'Video',views:500});assert.equal(baseline.views,500);assert.equal(baseline.delta,null);assert.equal(baseline.unavailable,false);assert.ok(baseline.updated);
 const zero=initialContext.withInitialViews({}, {views:0});assert.equal(zero.views,0);assert.equal(zero.unavailable,false);
 const missing=initialContext.withInitialViews({},null);assert.equal(missing.views,null);assert.equal(missing.unavailable,true);assert.equal(missing.updated,null);
 const sampleStart=Date.parse('2026-12-30T08:30:00Z'),sampleRecord={videoId:'sample',channel:'Art',date:'2026-12-30',time:'14:00',timeSource:'youtube-api',publishedAt:new Date(sampleStart).toISOString(),views:0,updated:new Date(sampleStart+60000).toISOString()};
 const firstObs=initialContext.observeViews(sampleRecord,sampleRecord,new Date(sampleStart+3600000).toISOString(),100);
 const secondObs=initialContext.observeViews(firstObs,firstObs,new Date(sampleStart+3700000).toISOString(),130);
 const late=initialContext.observeViews(secondObs,secondObs,new Date(sampleStart+86400000).toISOString(),500);
 assert.equal(JSON.stringify(late.viewHistory),JSON.stringify([[sampleStart+60000,0],[sampleStart+3700000,130]]));
 assert.equal(late.views,500);
 assert.equal(initialContext.firstDayObservations({...sampleRecord,timeSource:'logged'}).length,0);
 const graphHelper=js.slice(js.indexOf('function trackerGraphData('),js.indexOf('function graphMetric('));
 vm.runInContext(graphHelper,publishContext);
 const graph=publishContext.trackerGraphData([{...late,delta:370},{...sampleRecord,videoId:'unknown',views:null,updated:null,unavailable:true},{...sampleRecord,videoId:'logged',timeSource:'logged',views:999}],['2026-12-30','2026-12-31']);
 assert.equal(graph.daily[0].count,2);assert.equal(graph.daily[0].views,500);assert.equal(graph.daily[0].known,1);assert.equal(graph.daily[1].views,null);
 assert.equal(graph.refresh[0].delta,370);assert.equal(graph.refresh[0].previous,130);assert.equal(graph.refresh[1].delta,null);assert.equal(graph.refresh[1].previous,null);
 assert.equal(taskContext.normalizeTask({id:'task',name:'Campaign',channel:' Channel ',note:' Short note ',tags:['US','Comedy'],status:'todo'}).channel,'Channel');
 assert.equal(taskContext.normalizeTask({id:'task',name:'Campaign',note:' Short note ',status:'todo'}).note,'Short note');
 assert.throws(()=>taskContext.normalizeTask({id:'task',name:'Campaign',note:'x'.repeat(251),status:'todo'}));
 // Exercise the actual graph tab click/render paths using the existing DOM fixture.
 const analyticsNodes=new Map();
 const drawCalls=[];
 const fakeCanvas={scale(){},beginPath(){},moveTo(x,y){drawCalls.push(['move',x,y])},lineTo(x,y){drawCalls.push(['line',x,y])},stroke(){},fillText(){},setLineDash(){},arc(){},fill(){}};
 const analyticsEl=(tag='div',cls='',txt='')=>({...el(tag,cls,txt),style:{},clientWidth:860,getContext(){return fakeCanvas},getBoundingClientRect(){return {left:0,width:860}}});
 const analyticsGet=id=>{if(!analyticsNodes.has(id))analyticsNodes.set(id,analyticsEl());return analyticsNodes.get(id)};
 analyticsGet('matrixRange').value='7';analyticsGet('matrixAnalytics').hidden=true;
 const graphContext=vm.createContext({$:analyticsGet,make:analyticsEl,records:[{...late,delta:370}],matrixEnd:'2026-12-31',lastRun:{at:'2026-12-31T10:00:00Z'},dateKey:keyDate,dateText:s=>s,timeText:s=>s,stamp:s=>s,formatNum:n=>String(n),Date,Number,Map,Set});
 vm.runInContext(matrixHelper+metaHelper+js.slice(js.indexOf("let analyticsMode='daily'"),js.indexOf('function shiftMatrix(')),graphContext);
 analyticsGet('matrixGraphToggle').onclick();assert.equal(analyticsGet('matrixAnalytics').hidden,false);assert.match(JSON.stringify(analyticsGet('analyticsContent').children),/Views by publication day/);
 assert.equal(analyticsNodes.has('analyticsFirst'),false);assert.doesNotMatch(dailyHtml,/id="analyticsFirst"/);
 assert.ok(drawCalls.some(p=>p[0]==='line'));
 const findNode=(node,predicate)=>predicate(node)?node:(node.children||[]).map(n=>findNode(n,predicate)).find(Boolean);
 let dailyCanvas=findNode(analyticsGet('analyticsContent'),node=>node.tag==='canvas');
 dailyCanvas.onclick({clientX:834});assert.match(JSON.stringify(analyticsGet('analyticsContent').children),/Videos · 2026-12-31/);
 assert.equal(graphContext.trendBounds([{values:[-20,null,10]}]).min,-20);
 
 analyticsGet('analyticsRefresh').onclick();assert.match(JSON.stringify(analyticsGet('analyticsContent').children),/Latest saved views per video/);assert.match(JSON.stringify(analyticsGet('analyticsContent').children),/370 since refresh/);assert.match(JSON.stringify(analyticsGet('analyticsContent').children),/Previous views/);
 const changeButton=findNode(analyticsGet('analyticsContent'),node=>node.tag==='button'&&node.textContent==='View change');changeButton.onclick();assert.match(JSON.stringify(analyticsGet('analyticsContent').children),/View change per video/);assert.doesNotMatch(JSON.stringify(analyticsGet('analyticsContent').children),/Previous views/);
 analyticsGet('analyticsClose').onclick();assert.equal(analyticsGet('matrixAnalytics').hidden,true);
 console.log('PASS: campaign channel/notes/tags round-trip, preserved first-day history, two line-chart modes, actual canvas drawing and date selection, previous/latest totals.');
 const tagHelpers=js.slice(js.indexOf('const fold='),js.indexOf('for(const r of records)'));
 const tagContext=vm.createContext({channelTags:[],Map,Set,String,Error});
 vm.runInContext(tagHelpers,tagContext);
 assert.equal(vm.runInContext("JSON.stringify(parseTags('US, us, Comedy, , Editor 1'))",tagContext),'["US","Comedy","Editor 1"]');
 assert.equal(vm.runInContext("setChannelTags('My Channel',parseTags('US, Comedy'));matchesTag(tagsForChannel('my channel'),'comedy')",tagContext),true);
 assert.throws(()=>vm.runInContext("parseTags('x'.repeat(41))",tagContext));
 vm.runInContext(js.slice(js.indexOf('function filterChannelNames('),js.indexOf('function render(){const today=')),tagContext);
 const names=['Comedy Clips','Studio North','Daily Stories'],channelTagEntries=[{channel:'Comedy Clips',tags:['US']}],videoTagEntries=[{channel:'Studio North',tags:['US']}];
 const filter=(query,tag)=>JSON.parse(JSON.stringify(tagContext.filterChannelNames(names,query,tag,channelTagEntries,videoTagEntries)));
 assert.deepEqual(filter('  comedy  ',''),['Comedy Clips']);
 assert.deepEqual(filter('','us'),['Comedy Clips','Studio North']);
 assert.deepEqual(filter('studio','us'),['Studio North']);
 assert.deepEqual(filter('daily','us'),[]);
 assert.match(dailyHtml,/id="channelSearch"/);

 const refreshWrapper=js.slice(js.indexOf('async function refreshFromWorkspace()'),js.indexOf('async function refreshAll()'));
 const order=[],tracker={inert:false},wrapperContext=vm.createContext({records:[{videoId:'old'}],refreshing:false,reloading:false,deleting:false,adding:false,cloudReady:true,saving:false,pending:null,conflict:false,accountEmail:'first@example.com',$:()=>tracker,setRefresh(){},toast(){},status(){},render(){},fetch:async()=>({ok:true,json:async()=>({data:{records:[{videoId:'new'}]}})}),applyState(obj){order.push('database');wrapperContext.records=obj.data.records},refreshAll:async()=>{order.push(wrapperContext.records[0].videoId)}});
 vm.runInContext(refreshWrapper,wrapperContext);await wrapperContext.refreshFromWorkspace();assert.deepEqual(order,['database','new']);assert.equal(tracker.inert,false);
 wrapperContext.pending={};await wrapperContext.refreshFromWorkspace();assert.deepEqual(order,['database','new']);
 const fn=js.slice(js.indexOf('async function refreshAll()'),js.indexOf("for(const b of document.querySelectorAll('.refresh'))b.onclick=refreshFromWorkspace;"));
 const context=vm.createContext({records:[{videoId:'a',views:100,tags:['Campaign A']},{videoId:'b',views:null},{videoId:'c',views:200},{videoId:'d',views:10}],refreshing:false,lastRefresh:null,lastRun:null,setRefresh(){},toast(){},persist(){},render(){},request:async()=>[{id:'a',views:150},{id:'b',views:500},{id:'d',views:8}],withMetadata:r=>r,Date,Number,Map,Set,JSON});
 vm.runInContext(initialHelper+fn,context);await context.refreshAll();assert.equal(context.lastRun.delta,48);assert.equal(context.lastRun.compared,2);assert.equal(context.lastRun.baseline,1);assert.equal(context.lastRun.failed,1);assert.equal(context.records[2].views,200);assert.deepEqual(context.records[0].tags,['Campaign A']);
 console.log('PASS: admin password reset, re-authentication, session invalidation, account state preservation, private tasks, safe user links, task retention and account isolation, initial view retrieval and baseline, user/admin channel deletion, stale write rejection, channel isolation, admin login, user access denial, admin session revocation, overview totals, admin filter, password isolation, custom tags, input validation, tag persistence, account isolation, signup, password hashing, login, logout, session revocation, isolated state, cross-tab account change, legacy import, revision conflict, origin rejection, view metadata and refresh delta (mock DB).');
 process.exit(0);
}catch(e){console.error(e);process.exit(1)}
