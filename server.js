import express from 'express';
import mysql from 'mysql2/promise';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import youtube from './youtube.js';

const app=express(),root=dirname(fileURLToPath(import.meta.url));
const username=process.env.ADMIN_USERNAME||'admin',password=process.env.ADMIN_PASSWORD;
const databaseUrl=process.env.DATABASE_URL;
const authConfigured=typeof password==='string'&&password.length>=12;
const dbConfigured=!!(databaseUrl||(process.env.DB_NAME&&process.env.DB_USER&&process.env.DB_PASSWORD!==undefined));
let pool,dbInit;
async function init(){
 if(!dbConfigured)throw new Error('Database environment variables are missing or incomplete.');
 if(!pool)pool=mysql.createPool(databaseUrl||{host:process.env.DB_HOST||'127.0.0.1',port:Number(process.env.DB_PORT||3306),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD,connectionLimit:5,waitForConnections:true});
 if(!dbInit)dbInit=(async()=>{await pool.query('CREATE TABLE IF NOT EXISTS upload_ledger_state (id TINYINT UNSIGNED NOT NULL PRIMARY KEY, revision INT UNSIGNED NOT NULL DEFAULT 0, payload LONGTEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');await pool.execute('INSERT IGNORE INTO upload_ledger_state (id, revision, payload) VALUES (1,0,?)',[JSON.stringify({records:[],channels:[],lastRefresh:null,lastRun:null})])})().catch(e=>{dbInit=null;throw e});
 return dbInit;
}
const digest=s=>createHash('sha256').update(s).digest(),expected=authConfigured?digest(username+':'+password):null;
app.disable('x-powered-by');
// Hostinger terminates TLS at its proxy. The application is intended for HTTPS only.
app.set('trust proxy',1);
app.use((req,res,next)=>{res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://i.ytimg.com data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"});next()});
app.get('/live',(req,res)=>res.json({status:'running'}));
app.get('/health',async(req,res)=>{if(!authConfigured)return res.status(503).json({status:'unavailable'});try{await init();res.json({status:'ok'})}catch(e){console.error('Health check database unavailable:',e.code||e.name);res.status(503).json({status:'unavailable'})}});
const attempts=new Map();
app.use((req,res,next)=>{
 if(!authConfigured)return res.status(503).send('Dashboard temporarily unavailable. Contact the administrator.');
 const key=req.ip||'unknown',now=Date.now(),old=attempts.get(key);
 if(old&&old.until>now&&old.count>=20)return res.status(429).send('Too many failed authentication attempts. Try again later.');
 const raw=req.get('authorization')||'';let valid=false;
 if(raw.startsWith('Basic ')){try{valid=timingSafeEqual(digest(Buffer.from(raw.slice(6),'base64').toString('utf8')),expected)}catch{}}
 if(valid){attempts.delete(key);return next()}
 if(attempts.size>1000)for(const [k,v] of attempts)if(v.until<=now)attempts.delete(k);
 if(attempts.size<5000||attempts.has(key))attempts.set(key,old&&old.until>now?{count:old.count+1,until:old.until}:{count:1,until:now+600000});
 res.set('WWW-Authenticate','Basic realm="Upload Ledger", charset="UTF-8"');res.status(401).send('Sign in to Upload Ledger.');
});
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
const finiteCount=v=>Number.isSafeInteger(v)&&v>=0;
const text=(v,n)=>typeof v==='string'?v.slice(0,n):'';
const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T12:00:00Z'));
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))?new Date(v).toISOString():null;
function cleanState(value){
 if(!value||typeof value!=='object'||!Array.isArray(value.records)||!Array.isArray(value.channels)||value.records.length>5000||value.channels.length>500)throw Error('Invalid tracker data');
 const channels=[...new Set(value.channels.map(c=>text(c,100).trim()).filter(Boolean))],records=[],ids=new Set(),videos=new Set();
 for(const r of value.records){
  if(!r||typeof r!=='object'||!/^[-_A-Za-z0-9]{11}$/.test(r.videoId||'')||!validDate(r.date)||!text(r.channel,100).trim()||!text(r.id,128)||ids.has(r.id)||videos.has(r.videoId))throw Error('Invalid or duplicate video record');
  ids.add(r.id);videos.add(r.videoId);
  const channel=text(r.channel,100).trim();if(!channels.some(c=>c.toLowerCase()===channel.toLowerCase()))channels.push(channel);
  if(channels.length>500)throw Error('Too many channels');
  records.push({id:text(r.id,128),videoId:r.videoId,channel,title:text(r.title,300),date:r.date,time:/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(r.time||'')?r.time:'',timeSource:['youtube','youtube-date','logged','recorded'].includes(r.timeSource)?r.timeSource:'recorded',created:finiteCount(r.created)?r.created:Date.now(),views:finiteCount(r.views)?r.views:null,updated:iso(r.updated),delta:Number.isSafeInteger(r.delta)?r.delta:null,unavailable:!!r.unavailable});
 }
 let lastRun=null;const run=value.lastRun;
 if(run&&iso(run.at)&&['compared','baseline','refreshed','failed'].every(k=>finiteCount(run[k]))&&Number.isSafeInteger(run.delta))lastRun={at:iso(run.at),compared:run.compared,baseline:run.baseline,refreshed:run.refreshed,failed:run.failed,delta:run.delta};
 return {channels,records,lastRefresh:iso(value.lastRefresh),lastRun};
}
app.get('/api/state',async(req,res)=>{
 try{await init();const [rows]=await pool.execute('SELECT revision,payload FROM upload_ledger_state WHERE id=1');res.json({revision:rows[0].revision,data:JSON.parse(rows[0].payload)})}catch(e){console.error('State read failed:',e.code||e.name);res.status(503).json({error:'Database unavailable'})}
});
app.put('/api/state',async(req,res)=>{
 let data,revision=req.body?.revision;
 if(!finiteCount(revision)||revision>=4294967295)return res.status(400).json({error:'Invalid revision'});
 try{data=cleanState(req.body.data)}catch(e){return res.status(400).json({error:e.message})}
 try{await init();const [result]=await pool.execute('UPDATE upload_ledger_state SET revision=revision+1,payload=? WHERE id=1 AND revision=?',[JSON.stringify(data),revision]);if(!result.affectedRows)return res.status(409).json({error:'Records changed on another device. Export a backup and reload before saving again.'});res.json({revision:revision+1})}catch(e){console.error('State write failed:',e.code||e.name);res.status(503).json({error:'Database unavailable'})}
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
 if(!authConfigured)console.error('ADMIN_PASSWORD is missing or shorter than 12 characters. Dashboard remains locked.');
 if(!dbConfigured)console.error('Database configuration missing. Set DATABASE_URL or complete DB_NAME, DB_USER and DB_PASSWORD.');
 else init().then(()=>console.log('Database initialized successfully')).catch(err=>console.error('Database initialization failed:',err.code||err.name));
});
