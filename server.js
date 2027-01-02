import express from 'express';
import mysql from 'mysql2/promise';
import { createHash, createHmac, timingSafeEqual, randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import youtube from './youtube.js';

const app=express(),root=dirname(fileURLToPath(import.meta.url));
const password=process.env.ADMIN_PASSWORD;
const databaseUrl=process.env.DATABASE_URL;
const adminEmail=(process.env.ADMIN_PANEL_EMAIL||'').trim().toLowerCase(),adminPassword=process.env.ADMIN_PANEL_PASSWORD||'';
const adminConfigured=()=>validEmail(adminEmail)&&adminPassword.length>=12&&adminPassword.length<=256;
const legacyConfigured=typeof password==='string'&&password.length>=12;
const emptyState=()=>({records:[],channels:[],channelTags:[],tasks:[],dailyTasks:[],channelDailyTasks:[],lastRefresh:null,lastRun:null});
const dbConfigured=!!(databaseUrl||(process.env.DB_NAME&&process.env.DB_USER&&process.env.DB_PASSWORD!==undefined));
let pool,dbInit;
async function init(){
 if(!dbConfigured)throw new Error('Database environment variables are missing or incomplete.');
 if(!pool)pool=mysql.createPool(databaseUrl||{host:process.env.DB_HOST||'127.0.0.1',port:Number(process.env.DB_PORT||3306),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD,connectionLimit:5,waitForConnections:true});
 if(!dbInit)dbInit=(async()=>{
  await pool.query('CREATE TABLE IF NOT EXISTS upload_ledger_state (id TINYINT UNSIGNED NOT NULL PRIMARY KEY, revision INT UNSIGNED NOT NULL DEFAULT 0, payload LONGTEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS ledger_users (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, email VARCHAR(254) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL UNIQUE, password_hash VARCHAR(160) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS ledger_user_state (user_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, revision INT UNSIGNED NOT NULL DEFAULT 0, payload LONGTEXT NOT NULL, FOREIGN KEY (user_id) REFERENCES ledger_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS ledger_admin_sessions (token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, expires_at DATETIME NOT NULL, INDEX (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS ledger_sessions (token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, user_id BIGINT UNSIGNED NOT NULL, expires_at DATETIME NOT NULL, INDEX (expires_at), FOREIGN KEY (user_id) REFERENCES ledger_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
 })().catch(e=>{dbInit=null;throw e});
 return dbInit;
}
const digest=s=>createHash('sha256').update(s).digest(),tokenHash=s=>digest(s).toString('hex');
const scrypt=promisify(scryptCallback);
// A 64-byte key encoded as hex made the old hash 161 characters, one more
// than the existing VARCHAR(160). New 32-byte keys retain 256-bit strength
// and fit in 97 characters without a database schema change.
const SCRYPT_OPTIONS={N:32768,r:8,p:1,maxmem:64*1024*1024};
async function hashPassword(value,salt=randomBytes(16).toString('hex'),keyLength=32){
 const key=await scrypt(value,salt,keyLength,SCRYPT_OPTIONS);
 return salt+':'+key.toString('hex');
}
async function checkPassword(value,stored){
 // Recognize only the exact known formats. The old database can have removed
 // the final hex digit; verify all remaining 508 bits and upgrade on login.
 const match=typeof stored==='string'&&/^([a-f0-9]{32}):([a-f0-9]{64}|[a-f0-9]{127,128})$/.exec(stored);
 const salt=match?match[1]:'00000000000000000000000000000000';
 const key=match?match[2]:'00'.repeat(32);
 const computed=(await hashPassword(value,salt,key.length===64?32:64)).split(':')[1];
 const valid=timingSafeEqual(Buffer.from(computed.slice(0,key.length),'ascii'),Buffer.from(key,'ascii'));
 return Boolean(match&&valid);
}
app.disable('x-powered-by');
// Hostinger terminates TLS at its proxy. The application is intended for HTTPS only.
app.set('trust proxy',1);
app.use((req,res,next)=>{res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://i.ytimg.com data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"});next()});
app.get('/live',(req,res)=>res.json({status:'running'}));
app.get('/health',async(req,res)=>{try{await init();res.json({status:'ok'})}catch(e){console.error('Health check database unavailable:',e.code||e.name);res.status(503).json({status:'unavailable'})}});
app.use('/api',express.json({limit:'8mb'}));
app.use('/api',(req,res,next)=>{
 if(['POST','PUT','DELETE','PATCH'].includes(req.method)){
  if(!req.is('application/json'))return res.status(415).json({error:'JSON required'});
  if(req.get('sec-fetch-site')==='cross-site')return res.status(403).json({error:'Cross-site requests are not allowed'});
  const origin=req.get('origin'),allowed=process.env.APP_ORIGIN||('https://'+req.get('host'));
  if(origin&&origin!==allowed&&!(process.env.NODE_ENV!=='production'&&origin==='http://'+req.get('host')))return res.status(403).json({error:'Invalid request origin'});
 }
 next();
});
// Session tokens are random, stored only as SHA-256 digests, and sent via HttpOnly cookies.
const COOKIE='ledger_session',SESSION_DAYS=30;
const cookieOpts={httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'lax',path:'/'};
const attempts=new Map();
function rateLimit(req,res,next){
 const now=Date.now(),key=req.ip||'unknown';let old=attempts.get(key);
 if(attempts.size>=5000)for(const [k,v] of attempts)if(v.until<=now)attempts.delete(k);
 if(!old||old.until<=now){if(attempts.size>=5000&&!attempts.has(key))return res.status(429).json({error:'Too many attempts. Try again later.'});old={count:0,until:now+15*60000};attempts.set(key,old)}
 if(++old.count>12)return res.status(429).json({error:'Too many attempts. Try again in 15 minutes.'});
 next();
}
const normalizeEmail=v=>typeof v==='string'?v.trim().toLowerCase():'';
const validEmail=v=>v.length<=254&&/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(v);
const validPassword=v=>typeof v==='string'&&v.length>=8&&v.length<=128;
function sessionToken(req){const match=(req.get('cookie')||'').match(/(?:^|;\s*)ledger_session=([a-f0-9]{64})(?:;|$)/);return match?.[1]||null}
async function issueSession(req,res,user,replacementHash=null){
 const token=randomBytes(32).toString('hex');
 const connection=await pool.getConnection();
 try{
  await connection.beginTransaction();
  const [rows]=await connection.execute('SELECT password_hash FROM ledger_users WHERE id=? FOR UPDATE',[user.id]);
  if(!rows.length||rows[0].password_hash!==user.password_hash){
   await connection.rollback();return res.status(401).json({error:'Password changed. Sign in again.'});
  }
  if(replacementHash){
   await connection.execute('UPDATE ledger_users SET password_hash=? WHERE id=?',[replacementHash,user.id]);
   const [saved]=await connection.execute('SELECT password_hash FROM ledger_users WHERE id=? FOR UPDATE',[user.id]);
   if(saved[0]?.password_hash!==replacementHash)throw Error('Password hash storage mismatch');
  }
  const old=sessionToken(req);if(old)await connection.execute('DELETE FROM ledger_sessions WHERE token_hash=?',[tokenHash(old)]);
  await connection.execute('DELETE FROM ledger_sessions WHERE expires_at <= UTC_TIMESTAMP()');
  await connection.execute('INSERT INTO ledger_sessions (token_hash,user_id,expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 DAY))',[tokenHash(token),user.id]);
  await connection.commit();
 }catch(e){await connection.rollback().catch(()=>{});throw e}finally{connection.release()}
 res.cookie(COOKIE,token,{...cookieOpts,maxAge:SESSION_DAYS*86400000});
 res.json({email:user.email});
}
async function requireUser(req,res,next){
 const token=sessionToken(req);if(!token)return res.status(401).json({error:'Sign in to continue'});
 try{await init();const [rows]=await pool.execute('SELECT u.id,u.email FROM ledger_sessions s JOIN ledger_users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP()',[tokenHash(token)]);
 if(!rows.length){res.clearCookie(COOKIE,cookieOpts);return res.status(401).json({error:'Session expired. Sign in again.'})}
 req.user=rows[0];next();
 }catch(e){console.error('Session lookup failed:',e.code||e.name);res.status(503).json({error:'Database unavailable'})}
}
app.post('/api/auth/signup',rateLimit,async(req,res)=>{
 const email=normalizeEmail(req.body?.email),pass=req.body?.password;
 if(!validEmail(email)||!validPassword(pass))return res.status(400).json({error:'Enter a valid email and a password of 8–128 characters.'});
 let connection;
 try{await init();const hash=await hashPassword(pass);connection=await pool.getConnection();await connection.beginTransaction();
 const [user]=await connection.execute('INSERT INTO ledger_users (email,password_hash) VALUES (?,?)',[email,hash]);
 const [saved]=await connection.execute('SELECT password_hash FROM ledger_users WHERE id=? FOR UPDATE',[user.insertId]);if(saved[0]?.password_hash!==hash)throw Error('Password hash storage mismatch');
 await connection.execute('INSERT INTO ledger_user_state (user_id,revision,payload) VALUES (?,0,?)',[user.insertId,JSON.stringify(emptyState())]);await connection.commit();connection.release();connection=null;
 await issueSession(req,res,{id:user.insertId,email,password_hash:hash});
 }catch(e){if(connection)await connection.rollback().catch(()=>{});if(e.code==='ER_DUP_ENTRY')return res.status(409).json({error:'Unable to create this account. Try signing in.'});console.error('Signup failed:',e.code||e.name);res.status(503).json({error:'Unable to create account. Try again later.'})}finally{connection?.release()}
});
app.post('/api/auth/login',rateLimit,async(req,res)=>{
 const email=normalizeEmail(req.body?.email),pass=req.body?.password;
 if(!validEmail(email)||!validPassword(pass))return res.status(401).json({error:'Invalid email or password.'});
 try{await init();const [users]=await pool.execute('SELECT id,email,password_hash FROM ledger_users WHERE email=?',[email]);const user=users[0];
 const valid=await checkPassword(pass,user?.password_hash);
 if(!user||!valid)return res.status(401).json({error:'Invalid email or password.'});
 const replacementHash=user.password_hash.length===97?null:await hashPassword(pass);
 await issueSession(req,res,user,replacementHash);
 }catch(e){console.error('Login failed:',e.code||e.name);res.status(503).json({error:'Unable to sign in. Try again later.'})}
});
app.get('/api/auth/me',requireUser,(req,res)=>res.json({email:req.user.email,legacyImportAvailable:legacyConfigured}));
app.post('/api/auth/logout',async(req,res)=>{
 try{const token=sessionToken(req);if(token){await init();await pool.execute('DELETE FROM ledger_sessions WHERE token_hash=?',[tokenHash(token)])}res.clearCookie(COOKIE,cookieOpts);res.json({ok:true})}
 catch(e){res.status(503).json({error:'Unable to sign out. Try again.'})}
});
// Administrator authentication is independent of user accounts. An unverified email
// registered through the public signup cannot acquire administrator privileges.
const ADMIN_COOKIE='ledger_admin_session';
const adminCookieOpts={...cookieOpts,sameSite:'strict',path:'/api/admin'};
const adminToken=req=>(req.get('cookie')||'').match(/(?:^|;\s*)ledger_admin_session=([a-f0-9]{64})(?:;|$)/)?.[1]||null;
const adminTokenHash=token=>createHmac('sha256',adminPassword).update(adminEmail+':'+token).digest('hex');
const adminAttempts=new Map();
function adminRateLimit(req,res,next){
 const key=req.ip||'unknown',now=Date.now();
 if(adminAttempts.size>=5000)for(const [k,v] of adminAttempts)if(v.until<=now)adminAttempts.delete(k);
 let entry=adminAttempts.get(key);
 if(!entry||entry.until<=now){if(adminAttempts.size>=5000&&!adminAttempts.has(key))return res.status(429).json({error:'Try again later.'});entry={count:0,until:now+15*60000};adminAttempts.set(key,entry)}
 if(++entry.count>8)return res.status(429).json({error:'Too many administrator authentication attempts. Try again in 15 minutes.'});
 next();
}
app.post('/api/admin/login',adminRateLimit,async(req,res)=>{
 if(!adminConfigured())return res.status(503).json({error:'Admin access is not configured. Set ADMIN_PANEL_EMAIL and ADMIN_PANEL_PASSWORD in Hostinger.'});
 const email=normalizeEmail(req.body?.email),pass=req.body?.password;
 if(typeof pass!=='string'||pass.length>256)return res.status(401).json({error:'Invalid administrator credentials.'});
 const valid=timingSafeEqual(digest(email),digest(adminEmail))&&timingSafeEqual(digest(pass),digest(adminPassword));
 if(!valid)return res.status(401).json({error:'Invalid administrator credentials.'});
 try{
  await init();const previous=adminToken(req);
  if(previous)await pool.execute('DELETE FROM ledger_admin_sessions WHERE token_hash=?',[adminTokenHash(previous)]);
  await pool.execute('DELETE FROM ledger_admin_sessions WHERE expires_at<=UTC_TIMESTAMP()');
  const token=randomBytes(32).toString('hex');
  await pool.execute('INSERT INTO ledger_admin_sessions (token_hash,expires_at) VALUES (?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR))',[adminTokenHash(token)]);
  res.cookie(ADMIN_COOKIE,token,{...adminCookieOpts,maxAge:8*3600000});res.json({email:adminEmail});
 }catch(e){console.error('Admin login failed:',e.code||e.name);res.status(503).json({error:'Database unavailable'})}
});
async function requireAdmin(req,res,next){
 if(!adminConfigured())return res.status(503).json({error:'Admin access is not configured.'});
 const token=adminToken(req);if(!token)return res.status(401).json({error:'Administrator sign in required.'});
 try{await init();const [sessions]=await pool.execute('SELECT token_hash FROM ledger_admin_sessions WHERE token_hash=? AND expires_at>UTC_TIMESTAMP()',[adminTokenHash(token)]);
  if(!sessions.length){res.clearCookie(ADMIN_COOKIE,adminCookieOpts);return res.status(401).json({error:'Admin session expired. Sign in again.'})}
  next();
 }catch(e){console.error('Admin session lookup failed:',e.code||e.name);res.status(503).json({error:'Database unavailable'})}
}
app.use('/api/admin',requireAdmin);
app.get('/api/admin/me',(req,res)=>res.json({email:adminEmail}));
app.post('/api/admin/logout',async(req,res)=>{
 try{await pool.execute('DELETE FROM ledger_admin_sessions WHERE token_hash=?',[adminTokenHash(adminToken(req))]);res.clearCookie(ADMIN_COOKIE,adminCookieOpts);res.json({ok:true})}
 catch(e){res.status(503).json({error:'Could not sign out. Try again.'})}
});
function adminState(payload){try{return payload?cleanState(JSON.parse(payload)):null}catch{return null}}
function summarizeUser(row,data){
 const records=data?.records||[],known=records.filter(r=>Number.isSafeInteger(r.views)&&r.views>=0);
 return {id:String(row.id),email:row.email,createdAt:row.created_at?new Date(row.created_at).toISOString():null,channels:data?.channels.length||0,videos:records.length,knownVideos:known.length,views:known.reduce((sum,r)=>sum+r.views,0),lastRefresh:data?.lastRefresh||null,lastRun:data?.lastRun||null,dataUnavailable:!data};
}
app.get('/api/admin/overview',async(req,res)=>{
 const search=typeof req.query.search==='string'?req.query.search.trim().toLowerCase().slice(0,100):'';
 const page=Math.max(1,Math.min(100000,Number.parseInt(req.query.page,10)||1)),pageSize=25,offset=(page-1)*pageSize;
 const totals={users:0,channels:0,videos:0,knownVideos:0,views:0,unavailableUsers:0},users=[];let matched=0,cursor=null;
 try{
  // Scan bounded batches rather than loading every account payload into memory.
  while(true){
   const [rows]=await pool.execute('SELECT u.id,u.email,u.created_at,s.payload FROM ledger_users u LEFT JOIN ledger_user_state s ON s.user_id=u.id '+(cursor===null?'':'WHERE u.id<? ')+'ORDER BY u.id DESC LIMIT 25',cursor===null?[]:[cursor]);
   if(!rows.length)break;
   for(const row of rows){
    const data=adminState(row.payload),summary=summarizeUser(row,data);totals.users++;
    for(const key of ['channels','videos','knownVideos','views'])totals[key]+=summary[key];
    if(summary.dataUnavailable)totals.unavailableUsers++;
    if(!search||row.email.toLowerCase().includes(search)||data?.channels.some(c=>c.toLowerCase().includes(search))){
     if(matched>=offset&&users.length<pageSize)users.push(summary);matched++;
    }
   }
   cursor=rows.at(-1).id;if(rows.length<25)break;
  }
  res.json({totals,users,matched,page,pageSize,asOf:new Date().toISOString()});
 }catch(e){console.error('Admin overview failed:',e.code||e.name);res.status(503).json({error:'Could not load administrator overview.'})}
});
app.get('/api/admin/users/:id',async(req,res)=>{
 if(!/^[1-9]\d{0,19}$/.test(req.params.id))return res.status(400).json({error:'Invalid user ID.'});
 try{
  const [rows]=await pool.execute('SELECT u.id,u.email,u.created_at,s.payload,s.revision FROM ledger_users u LEFT JOIN ledger_user_state s ON s.user_id=u.id WHERE u.id=?',[req.params.id]);
  if(!rows.length)return res.status(404).json({error:'User not found.'});
  const data=adminState(rows[0].payload),user=summarizeUser(rows[0],data);
  res.json({user,data:data?{...data,tasks:undefined,dailyTasks:undefined,channelDailyTasks:undefined}:null,revision:rows[0].revision??null});
 }catch(e){console.error('Admin user details failed:',e.code||e.name);res.status(503).json({error:'Could not load user details.'})}
});
// Administrator channel deletion is scoped to one selected account.
app.delete('/api/admin/users/:id/channels',async(req,res)=>{
 if(!/^[1-9]\d{0,19}$/.test(req.params.id))return res.status(400).json({error:'Invalid user ID.'});
 await deleteTrackedChannel(req,res,req.params.id,true);
});
// Password resets require a valid admin session and fresh administrator re-authentication.
app.post('/api/admin/users/:id/password',adminRateLimit,async(req,res)=>{
 const id=req.params.id,{newPassword,confirmPassword,administratorPassword}=req.body||{};
 if(!/^[1-9]\d{0,19}$/.test(id))return res.status(400).json({error:'Invalid user ID.'});
 if(!validPassword(newPassword)||newPassword!==confirmPassword)return res.status(400).json({error:'Enter matching passwords of 8–128 characters.'});
 if(typeof administratorPassword!=='string'||administratorPassword.length>256||!timingSafeEqual(digest(administratorPassword),digest(adminPassword)))return res.status(403).json({error:'Incorrect administrator password.'});
 if(timingSafeEqual(digest(newPassword),digest(adminPassword)))return res.status(400).json({error:'Choose a password different from the administrator password.'});
 let connection;
 try{
  const hash=await hashPassword(newPassword);
  connection=await pool.getConnection();await connection.beginTransaction();
  const [result]=await connection.execute('UPDATE ledger_users SET password_hash=? WHERE id=?',[hash,id]);
  if(!result.affectedRows){await connection.rollback();return res.status(404).json({error:'User not found.'})}
  const [saved]=await connection.execute('SELECT password_hash FROM ledger_users WHERE id=? FOR UPDATE',[id]);
  if(saved[0]?.password_hash!==hash)throw Error('Password hash storage mismatch');
  await connection.execute('DELETE FROM ledger_sessions WHERE user_id=?',[id]);
  await connection.commit();
  console.info('Administrator password reset for user ID',id);
  res.json({ok:true});
 }catch(e){if(connection)await connection.rollback().catch(()=>{});console.error('Admin password reset failed:',e.code||e.name);res.status(503).json({error:'Could not reset password. Try again later.'})}
 finally{connection?.release()}
});
app.use('/api/admin',(req,res)=>res.status(404).json({error:'Admin endpoint not found.'}));
app.get('/admin',(req,res)=>res.sendFile(resolve(root,'public','admin.html'),{cacheControl:false}));
app.use('/api',requireUser,(req,res,next)=>{
 if(req.get('x-ledger-account')!==req.user.email)return res.status(409).json({error:'Account changed in another tab. Reload before continuing.'});
 next();
});
const finiteCount=v=>Number.isSafeInteger(v)&&v>=0;
const text=(v,n)=>typeof v==='string'?v.slice(0,n):'';
const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T12:00:00Z'));
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))?new Date(v).toISOString():null;
function cleanTags(value){
 if(value===undefined||value===null)return [];
 if(!Array.isArray(value)||value.length>12)throw Error('A maximum of 12 tags is allowed');
 const result=[],seen=new Set();
 for(const tag of value){
  if(typeof tag!=='string'||tag.trim().length>40||/[\x00-\x1f\x7f,]/.test(tag))throw Error('Invalid tag (maximum 40 characters)');
  const label=tag.trim();if(!label)continue;const key=label.toLowerCase();
  if(!seen.has(key)){seen.add(key);result.push(label)}
 }
 return result;
}
function cleanTasks(value){
 if(value===undefined)return [];
 if(!Array.isArray(value)||value.length>500)throw Error('Maximum 500 campaign tasks allowed');
 const tasks=[],ids=new Set();
 for(const task of value){
  if(!task||typeof task.id!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(task.id)||ids.has(task.id)||typeof task.name!=='string'||!task.name.trim()||task.name.trim().length>120||!['todo','doing','done'].includes(task.status))throw Error('Invalid campaign task');
  let link='';
  if(task.link!==undefined&&task.link!==''){
   if(typeof task.link!=='string'||task.link.length>2048)throw Error('Invalid campaign link');
   try{const url=new URL(task.link.trim());if(!['http:','https:'].includes(url.protocol)||url.username||url.password||!url.hostname)throw Error();link=url.href;if(link.length>2048)throw Error()}catch{throw Error('Enter a valid HTTP or HTTPS campaign link')}
  }
  for(const [field,max] of [['channel',100],['note',250]])if(task[field]!==undefined&&(typeof task[field]!=='string'||task[field].length>max))throw Error('Invalid task '+field);
  const channel=(task.channel||'').trim(),note=(task.note||'').trim();
  ids.add(task.id);tasks.push({id:task.id,name:task.name.trim(),link,tags:cleanTags(task.tags),status:task.status,created:finiteCount(task.created)?task.created:Date.now(),...(channel?{channel}:{}),...(note?{note}:{})});
 }
 return tasks;
}
// Daily checklist stores only explicitly checked items; missed days are derived
// from the calendar, so crossing midnight requires no database write.
function cleanDailyTasks(value){
 if(value===undefined||value===null)return [];
 if(!Array.isArray(value)||value.length>3660)throw Error('Invalid daily checklist');
 const seen=new Set(),result=[];
 for(const item of value){
  if(!item||typeof item.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(item.date)||!Number.isFinite(Date.parse(item.date+'T00:00:00Z'))||new Date(item.date+'T00:00:00Z').toISOString().slice(0,10)!==item.date||typeof item.made!=='boolean'||typeof item.uploaded!=='boolean'||seen.has(item.date))throw Error('Invalid daily checklist entry');
  seen.add(item.date);
  if(item.made||item.uploaded)result.push({date:item.date,made:item.made,uploaded:item.uploaded});
 }
 return result.sort((a,b)=>a.date.localeCompare(b.date));
}
function cleanChannelDailyTasks(value,channels){
 if(value===undefined||value===null)return [];
 if(!Array.isArray(value)||value.length>10000)throw Error('Invalid channel daily checklist');
 const canonical=new Map(channels.map(name=>[name.trim().toLowerCase(),name])),seen=new Set(),result=[];
 for(const item of value){
  if(!item||typeof item.channel!=='string')throw Error('Invalid checklist channel');
  const channel=canonical.get(item.channel.trim().toLowerCase());
  if(!channel)throw Error('Checklist channel does not exist');
  const checked=cleanDailyTasks([{date:item.date,made:item.made,uploaded:item.uploaded}]);
  const key=JSON.stringify([channel.toLowerCase(),item.date]);
  if(seen.has(key))throw Error('Duplicate channel checklist date');
  if(item.note!==undefined&&(typeof item.note!=='string'||item.note.length>250))throw Error('Checklist note must be 250 characters or fewer');
  const note=(item.note||'').trim();
  seen.add(key);if(checked.length||note)result.push({channel,date:item.date,made:item.made,uploaded:item.uploaded,...(note?{note}:{})});
 }
 return result.sort((a,b)=>a.date.localeCompare(b.date)||a.channel.localeCompare(b.channel));
}
// One latest observation per hour of a video's confirmed first 24 hours.
function cleanViewHistory(value,publishedAt,timeSource){
 if(value===undefined)return [];
 if(!Array.isArray(value)||value.length>25)throw Error('Invalid video view history');
 const start=Date.parse(publishedAt),byHour=new Map();
 for(const sample of value){
  if(!Array.isArray(sample)||sample.length!==2||!finiteCount(sample[0])||!finiteCount(sample[1]))throw Error('Invalid view observation');
  if(!['youtube','youtube-api'].includes(timeSource)||!Number.isFinite(start)||sample[0]<start||sample[0]>=start+86400000)continue;
  const hour=Math.floor((sample[0]-start)/3600000),old=byHour.get(hour);
  if(!old||sample[0]>=old[0])byHour.set(hour,sample);
 }
 return [...byHour.values()].sort((a,b)=>a[0]-b[0]);
}
function cleanState(value){
 if(!value||typeof value!=='object'||!Array.isArray(value.records)||!Array.isArray(value.channels)||value.records.length>5000||value.channels.length>500)throw Error('Invalid tracker data');
 const channels=[...new Set(value.channels.map(c=>text(c,100).trim()).filter(Boolean))],records=[],ids=new Set(),videos=new Set();
 for(const r of value.records){
  if(!r||typeof r!=='object'||!/^[-_A-Za-z0-9]{11}$/.test(r.videoId||'')||!validDate(r.date)||!text(r.channel,100).trim()||!text(r.id,128)||ids.has(r.id)||videos.has(r.videoId))throw Error('Invalid or duplicate video record');
  ids.add(r.id);videos.add(r.videoId);
  const channel=text(r.channel,100).trim();if(!channels.some(c=>c.toLowerCase()===channel.toLowerCase()))channels.push(channel);
  if(channels.length>500)throw Error('Too many channels');
  const history=cleanViewHistory(r.viewHistory,iso(r.publishedAt),r.timeSource);
  records.push({id:text(r.id,128),videoId:r.videoId,channel,tags:cleanTags(r.tags),title:text(r.title,300),date:r.date,time:/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(r.time||'')?r.time:'',timeSource:['youtube','youtube-api','youtube-date','logged','recorded'].includes(r.timeSource)?r.timeSource:'recorded',publishedAt:iso(r.publishedAt),created:finiteCount(r.created)?r.created:Date.now(),views:finiteCount(r.views)?r.views:null,updated:iso(r.updated),delta:Number.isSafeInteger(r.delta)?r.delta:null,unavailable:!!r.unavailable,...(history.length?{viewHistory:history}:{})});
 }
 let lastRun=null;const run=value.lastRun;
 if(run&&iso(run.at)&&['compared','baseline','refreshed','failed'].every(k=>finiteCount(run[k]))&&Number.isSafeInteger(run.delta))lastRun={at:iso(run.at),compared:run.compared,baseline:run.baseline,refreshed:run.refreshed,failed:run.failed,delta:run.delta};
 const channelTags=[];
 if(value.channelTags!==undefined){
  if(!Array.isArray(value.channelTags)||value.channelTags.length>500)throw Error('Invalid channel tags');
  const seen=new Set();
  for(const entry of value.channelTags){
   if(!entry||typeof entry.channel!=='string')throw Error('Invalid channel tag entry');
   const channel=channels.find(c=>c.toLowerCase()===entry.channel.trim().toLowerCase());if(!channel||seen.has(channel.toLowerCase()))throw Error('Invalid or duplicate tagged channel');
   seen.add(channel.toLowerCase());const tags=cleanTags(entry.tags);if(tags.length)channelTags.push({channel,tags});
  }
 }
 return {channels,channelTags,records,tasks:cleanTasks(value.tasks),dailyTasks:cleanDailyTasks(value.dailyTasks),channelDailyTasks:cleanChannelDailyTasks(value.channelDailyTasks,channels),lastRefresh:iso(value.lastRefresh),lastRun};
}
async function deleteTrackedChannel(req,res,userId,byAdmin=false){
 const channel=req.body?.channel,revision=req.body?.revision;
 if(typeof channel!=='string'||!channel.trim()||channel.length>100||!finiteCount(revision)||revision>=4294967295)return res.status(400).json({error:'Invalid channel or revision.'});
 try{
  await init();const [rows]=await pool.execute('SELECT revision,payload FROM ledger_user_state WHERE user_id=?',[userId]);
  if(!rows.length)return res.status(404).json({error:'Account records not found.'});
  if(rows[0].revision!==revision)return res.status(409).json({error:'Records changed. Refresh before confirming deletion again.'});
  const data=cleanState(JSON.parse(rows[0].payload)),key=channel.trim().toLowerCase();
  const matches=name=>name.trim().toLowerCase()===key;
  if(!data.channels.some(matches))return res.status(404).json({error:'Channel no longer exists.'});
  const before=data.records.length;data.channels=data.channels.filter(name=>!matches(name));data.records=data.records.filter(record=>!matches(record.channel));data.channelTags=data.channelTags.filter(entry=>!matches(entry.channel));data.channelDailyTasks=data.channelDailyTasks.filter(entry=>!matches(entry.channel));
  // A prior whole-account refresh result may include the deleted videos.
  data.lastRun=null;data.lastRefresh=data.records.reduce((latest,r)=>r.updated&&(!latest||r.updated>latest)?r.updated:latest,null);
  const [result]=await pool.execute('UPDATE ledger_user_state SET revision=revision+1,payload=? WHERE user_id=? AND revision=?',[JSON.stringify(data),userId,revision]);
  if(!result.affectedRows)return res.status(409).json({error:'Records changed. Refresh before confirming deletion again.'});
  const deletedVideos=before-data.records.length;
  if(byAdmin)console.info('Admin channel removal: user ID '+userId+', video records removed '+deletedVideos);
  res.json({revision:revision+1,data:byAdmin?{...data,tasks:undefined,dailyTasks:undefined,channelDailyTasks:undefined}:data,deletedVideos});
 }catch(e){console.error('Channel removal failed:',e.code||e.name);res.status(503).json({error:'Could not delete channel. No confirmed deletion; refresh and check before retrying.'})}
}
app.delete('/api/channels',(req,res)=>deleteTrackedChannel(req,res,req.user.id));
app.get('/api/state',async(req,res)=>{
 try{await init();const [rows]=await pool.execute('SELECT revision,payload FROM ledger_user_state WHERE user_id=?',[req.user.id]);res.json({revision:rows[0].revision,data:JSON.parse(rows[0].payload)})}catch(e){console.error('State read failed:',e.code||e.name);res.status(503).json({error:'Database unavailable'})}
});
app.put('/api/state',async(req,res)=>{
 let data,revision=req.body?.revision;
 if(!finiteCount(revision)||revision>=4294967295)return res.status(400).json({error:'Invalid revision'});
 try{data=cleanState(req.body.data)}catch(e){return res.status(400).json({error:e.message})}
 try{await init();const [result]=await pool.execute('UPDATE ledger_user_state SET revision=revision+1,payload=? WHERE user_id=? AND revision=?',[JSON.stringify(data),req.user.id,revision]);if(!result.affectedRows)return res.status(409).json({error:'Records changed on another device. Export a backup and reload before saving again.'});res.json({revision:revision+1})}catch(e){console.error('State write failed:',e.code||e.name);res.status(503).json({error:'Database unavailable'})}
});
app.post('/api/legacy/import',rateLimit,async(req,res)=>{
 if(!legacyConfigured||typeof req.body?.password!=='string'||req.body.password.length>256||!timingSafeEqual(digest(req.body.password),digest(password)))return res.status(403).json({error:'Original administrator password is incorrect or unavailable.'});
 try{await init();const [old]=await pool.execute('SELECT payload FROM upload_ledger_state WHERE id=1');if(!old.length)return res.status(404).json({error:'No previous tracker records found.'});
 const data=cleanState(JSON.parse(old[0].payload));
 const [result]=await pool.execute('UPDATE ledger_user_state SET revision=revision+1,payload=? WHERE user_id=? AND revision=0',[JSON.stringify(data),req.user.id]);
 if(!result.affectedRows)return res.status(409).json({error:'This account already has saved records. Import a backup instead.'});
 res.json({ok:true});
 }catch(e){console.error('Legacy import failed:',e.code||e.name);res.status(503).json({error:'Could not import previous records.'})}
});
app.post('/api/views',async(req,res)=>{
 try{const request=new Request('https://tracker.internal/api/views',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(req.body)});const result=await youtube.fetch(request);res.status(result.status).type('application/json').send(await result.text())}catch{res.status(503).json({error:'YouTube metadata unavailable'})}
});
app.use(express.static(resolve(root,'public'),{etag:false,cacheControl:false,maxAge:0}));
app.use((err,req,res,next)=>{console.error('Request failed:',err.type||err.name);res.status(err.type==='entity.too.large'?413:400).json({error:'Request could not be processed'})});
const port=Number(process.env.PORT||3000);
console.log('Upload Ledger booting; Node '+process.version);
app.listen(port,'0.0.0.0',()=>{
 console.log('Upload Ledger listening on '+port);

 if(!dbConfigured)console.error('Database configuration missing. Set DATABASE_URL or complete DB_NAME, DB_USER and DB_PASSWORD.');
 else init().then(()=>console.log('Database initialized successfully')).catch(err=>console.error('Database initialization failed:',err.code||err.name));
});
