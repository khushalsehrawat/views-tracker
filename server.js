import express from 'express';
import mysql from 'mysql2/promise';
import { createHash, timingSafeEqual, randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import youtube from './youtube.js';

const app=express(),root=dirname(fileURLToPath(import.meta.url));
const password=process.env.ADMIN_PASSWORD;
const databaseUrl=process.env.DATABASE_URL;
const legacyConfigured=typeof password==='string'&&password.length>=12;
const emptyState=()=>({records:[],channels:[],channelTags:[],lastRefresh:null,lastRun:null});
const dbConfigured=!!(databaseUrl||(process.env.DB_NAME&&process.env.DB_USER&&process.env.DB_PASSWORD!==undefined));
let pool,dbInit;
async function init(){
 if(!dbConfigured)throw new Error('Database environment variables are missing or incomplete.');
 if(!pool)pool=mysql.createPool(databaseUrl||{host:process.env.DB_HOST||'127.0.0.1',port:Number(process.env.DB_PORT||3306),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD,connectionLimit:5,waitForConnections:true});
 if(!dbInit)dbInit=(async()=>{
  await pool.query('CREATE TABLE IF NOT EXISTS upload_ledger_state (id TINYINT UNSIGNED NOT NULL PRIMARY KEY, revision INT UNSIGNED NOT NULL DEFAULT 0, payload LONGTEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS ledger_users (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, email VARCHAR(254) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL UNIQUE, password_hash VARCHAR(160) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS ledger_user_state (user_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, revision INT UNSIGNED NOT NULL DEFAULT 0, payload LONGTEXT NOT NULL, FOREIGN KEY (user_id) REFERENCES ledger_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS ledger_sessions (token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, user_id BIGINT UNSIGNED NOT NULL, expires_at DATETIME NOT NULL, INDEX (expires_at), FOREIGN KEY (user_id) REFERENCES ledger_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
 })().catch(e=>{dbInit=null;throw e});
 return dbInit;
}
const digest=s=>createHash('sha256').update(s).digest(),tokenHash=s=>digest(s).toString('hex');
const scrypt=promisify(scryptCallback);
async function hashPassword(value,salt=randomBytes(16).toString('hex')){
 const key=await scrypt(value,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});
 return salt+':'+key.toString('hex');
}
async function checkPassword(value,stored){
 const [salt,key]=stored.split(':');const computed=await hashPassword(value,salt);
 return timingSafeEqual(Buffer.from(computed.split(':')[1],'hex'),Buffer.from(key,'hex'));
}
app.disable('x-powered-by');
// Hostinger terminates TLS at its proxy. The application is intended for HTTPS only.
app.set('trust proxy',1);
app.use((req,res,next)=>{res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://i.ytimg.com data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"});next()});
app.get('/live',(req,res)=>res.json({status:'running'}));
app.get('/health',async(req,res)=>{try{await init();res.json({status:'ok'})}catch(e){console.error('Health check database unavailable:',e.code||e.name);res.status(503).json({status:'unavailable'})}});
app.use('/api',express.json({limit:'2mb'}));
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
const validPassword=v=>typeof v==='string'&&v.length>=12&&v.length<=128;
function sessionToken(req){const match=(req.get('cookie')||'').match(/(?:^|;\s*)ledger_session=([a-f0-9]{64})(?:;|$)/);return match?.[1]||null}
async function issueSession(req,res,user){
 const token=randomBytes(32).toString('hex');
 const old=sessionToken(req);if(old)await pool.execute('DELETE FROM ledger_sessions WHERE token_hash=?',[tokenHash(old)]);
 await pool.execute('DELETE FROM ledger_sessions WHERE expires_at <= UTC_TIMESTAMP()');
 await pool.execute('INSERT INTO ledger_sessions (token_hash,user_id,expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 DAY))',[tokenHash(token),user.id]);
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
 if(!validEmail(email)||!validPassword(pass))return res.status(400).json({error:'Enter a valid email and a password of 12–128 characters.'});
 let connection;
 try{await init();const hash=await hashPassword(pass);connection=await pool.getConnection();await connection.beginTransaction();
 const [user]=await connection.execute('INSERT INTO ledger_users (email,password_hash) VALUES (?,?)',[email,hash]);
 await connection.execute('INSERT INTO ledger_user_state (user_id,revision,payload) VALUES (?,0,?)',[user.insertId,JSON.stringify(emptyState())]);await connection.commit();connection.release();connection=null;
 await issueSession(req,res,{id:user.insertId,email});
 }catch(e){if(connection)await connection.rollback().catch(()=>{});if(e.code==='ER_DUP_ENTRY')return res.status(409).json({error:'Unable to create this account. Try signing in.'});console.error('Signup failed:',e.code||e.name);res.status(503).json({error:'Unable to create account. Try again later.'})}finally{connection?.release()}
});
app.post('/api/auth/login',rateLimit,async(req,res)=>{
 const email=normalizeEmail(req.body?.email),pass=req.body?.password;
 if(!validEmail(email)||!validPassword(pass))return res.status(401).json({error:'Invalid email or password.'});
 try{await init();const [users]=await pool.execute('SELECT id,email,password_hash FROM ledger_users WHERE email=?',[email]);const user=users[0];
 const valid=await checkPassword(pass,user?.password_hash||'00000000000000000000000000000000:'+ '00'.repeat(64));
 if(!user||!valid)return res.status(401).json({error:'Invalid email or password.'});await issueSession(req,res,user);
 }catch(e){console.error('Login failed:',e.code||e.name);res.status(503).json({error:'Unable to sign in. Try again later.'})}
});
app.get('/api/auth/me',requireUser,(req,res)=>res.json({email:req.user.email,legacyImportAvailable:legacyConfigured}));
app.post('/api/auth/logout',async(req,res)=>{
 try{const token=sessionToken(req);if(token){await init();await pool.execute('DELETE FROM ledger_sessions WHERE token_hash=?',[tokenHash(token)])}res.clearCookie(COOKIE,cookieOpts);res.json({ok:true})}
 catch(e){res.status(503).json({error:'Unable to sign out. Try again.'})}
});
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
function cleanState(value){
 if(!value||typeof value!=='object'||!Array.isArray(value.records)||!Array.isArray(value.channels)||value.records.length>5000||value.channels.length>500)throw Error('Invalid tracker data');
 const channels=[...new Set(value.channels.map(c=>text(c,100).trim()).filter(Boolean))],records=[],ids=new Set(),videos=new Set();
 for(const r of value.records){
  if(!r||typeof r!=='object'||!/^[-_A-Za-z0-9]{11}$/.test(r.videoId||'')||!validDate(r.date)||!text(r.channel,100).trim()||!text(r.id,128)||ids.has(r.id)||videos.has(r.videoId))throw Error('Invalid or duplicate video record');
  ids.add(r.id);videos.add(r.videoId);
  const channel=text(r.channel,100).trim();if(!channels.some(c=>c.toLowerCase()===channel.toLowerCase()))channels.push(channel);
  if(channels.length>500)throw Error('Too many channels');
  records.push({id:text(r.id,128),videoId:r.videoId,channel,tags:cleanTags(r.tags),title:text(r.title,300),date:r.date,time:/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(r.time||'')?r.time:'',timeSource:['youtube','youtube-date','logged','recorded'].includes(r.timeSource)?r.timeSource:'recorded',created:finiteCount(r.created)?r.created:Date.now(),views:finiteCount(r.views)?r.views:null,updated:iso(r.updated),delta:Number.isSafeInteger(r.delta)?r.delta:null,unavailable:!!r.unavailable});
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
 return {channels,channelTags,records,lastRefresh:iso(value.lastRefresh),lastRun};
}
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
app.use(express.static(resolve(root,'public'),{etag:false,maxAge:0}));
app.use((err,req,res,next)=>{console.error('Request failed:',err.type||err.name);res.status(err.type==='entity.too.large'?413:400).json({error:'Request could not be processed'})});
const port=Number(process.env.PORT||3000);
console.log('Upload Ledger booting; Node '+process.version);
app.listen(port,'0.0.0.0',()=>{
 console.log('Upload Ledger listening on '+port);

 if(!dbConfigured)console.error('Database configuration missing. Set DATABASE_URL or complete DB_NAME, DB_USER and DB_PASSWORD.');
 else init().then(()=>console.log('Database initialized successfully')).catch(err=>console.error('Database initialization failed:',err.code||err.name));
});
