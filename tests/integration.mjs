import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
let stored={revision:0,payload:JSON.stringify({records:[],channels:[],lastRefresh:null,lastRun:null})};
mock.module('mysql2/promise',{defaultExport:{createPool:()=>({query:async()=>[[]],execute:async(sql,args)=>{if(sql.startsWith('INSERT IGNORE'))return [{affectedRows:1}];if(sql.startsWith('SELECT'))return [[{...stored}]];if(sql.startsWith('UPDATE')){if(stored.revision!==args[1])return [{affectedRows:0}];stored={payload:args[0],revision:stored.revision+1};return [{affectedRows:1}]}throw Error('Unexpected SQL')}})}});
process.env.ADMIN_USERNAME='tester';process.env.ADMIN_PASSWORD='test-only-example-password';process.env.DATABASE_URL='mysql://test:test@127.0.0.1/test';process.env.NODE_ENV='development';process.env.PORT='31001';process.env.APP_ORIGIN='http://127.0.0.1:31001';
const realFetch=globalThis.fetch;
globalThis.fetch=async (input,options)=>{if(String(input).startsWith('https://www.youtube.com/watch'))return new Response('var ytInitialPlayerResponse = '+JSON.stringify({playabilityStatus:{status:'OK'},videoDetails:{videoId:'abcdefghijk',title:'Test video',viewCount:'500'},microformat:{playerMicroformatRenderer:{publishDate:'2026-12-30T08:30:00Z'}}})+';');if(String(input).startsWith('https://www.youtube.com/oembed'))return Response.json({title:'Test video'});return realFetch(input,options)};
try{
 await import('../server.js');
 const url='http://127.0.0.1:31001',auth='Basic '+Buffer.from('tester:test-only-example-password').toString('base64');
 for(let n=0;n<20;n++){try{if((await realFetch(url+'/health')).ok)break}catch{}await new Promise(r=>setTimeout(r,50))}
 assert.equal((await realFetch(url+'/')).status,401);
 const app=await realFetch(url+'/',{headers:{Authorization:auth}});assert.equal(app.status,200);assert.ok((await app.text()).includes('Views since last refresh'));
 const data={channels:['Example'],records:[{id:'example-id',videoId:'abcdefghijk',channel:'Example',title:'Test video',date:'2026-12-30',time:'14:00',timeSource:'youtube',created:Date.now(),views:400}],lastRefresh:null,lastRun:null};
 const put=(revision,origin=url)=>realFetch(url+'/api/state',{method:'PUT',headers:{Authorization:auth,'Content-Type':'application/json',Origin:origin},body:JSON.stringify({revision,data})});
 assert.equal((await put(0,'https://unrelated.test')).status,403);
 assert.equal((await put(0)).status,200);
 assert.equal((await put(0)).status,409);
 const response=await realFetch(url+'/api/state',{headers:{Authorization:auth}});const saved=await response.json();assert.equal(saved.revision,1);assert.equal(saved.data.records[0].views,400);
 const view=await realFetch(url+'/api/views',{method:'POST',headers:{Authorization:auth,'Content-Type':'application/json',Origin:url},body:JSON.stringify({ids:['abcdefghijk'],mode:'views'})});
 assert.equal((await view.json()).items[0].views,500);
 const js=await readFile('public/app.js','utf8'),fn=js.slice(js.indexOf('async function refreshAll()'),js.indexOf("for(const b of document.querySelectorAll('.refresh'))b.onclick=refreshAll;"));
 const context=vm.createContext({records:[{videoId:'a',views:100},{videoId:'b',views:null},{videoId:'c',views:200},{videoId:'d',views:10}],refreshing:false,lastRefresh:null,lastRun:null,setRefresh(){},toast(){},persist(){},render(){},request:async()=>[{id:'a',views:150},{id:'b',views:500},{id:'d',views:8}],withMetadata:r=>r,Date,Number,Map,Set,JSON});
 vm.runInContext(fn,context);await context.refreshAll();assert.equal(context.lastRun.delta,48);assert.equal(context.lastRun.compared,2);assert.equal(context.lastRun.baseline,1);assert.equal(context.lastRun.failed,1);assert.equal(context.records[2].views,200);
 console.log('PASS: password auth, database round-trip with mock, revision conflict, cross-origin rejection, public metadata mock, refresh delta and unavailable views.');
 process.exit(0);
}catch(e){console.error(e);process.exit(1)}
