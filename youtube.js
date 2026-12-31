const ID=/^[A-Za-z0-9_-]{11}$/;
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'}});
function readObject(html, marker){
  const start=html.indexOf(marker); if(start===-1)return null;
  const eq=html.indexOf('=',start+marker.length);if(eq===-1||eq-start>80)return null;
  let i=eq+1;while(/\s/.test(html[i]||'')&&i<html.length)i++;
  if(html[i]!=='{')return null;
  const first=i;let depth=0,inString=false,escaped=false;
  for(;i<html.length;i++){const c=html[i];if(inString){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')inString=false;}else if(c==='"')inString=true;else if(c==='{')depth++;else if(c==='}'&&--depth===0){try{return JSON.parse(html.slice(first,i+1))}catch{return null}}}
  return null;
}
function publishValue(raw){
  if(typeof raw!=='string')return undefined;
  if(/^\d{4}-\d{2}-\d{2}$/.test(raw)&&!Number.isNaN(Date.parse(raw)))return raw;
  if(/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)&&!Number.isNaN(Date.parse(raw)))return raw;
}
function exactCount(raw){
 if(typeof raw!=='string'&&typeof raw!=='number')return undefined;
 const value=String(raw).trim();
 if(!/^\d+$/.test(value))return undefined;
 const n=Number(value);return Number.isSafeInteger(n)&&n>=0?n:undefined;
}
function metaValue(html,property){
 for(const tag of html.matchAll(/<meta\b[^>]*>/gi)){
  const attrs=Object.fromEntries([...tag[0].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(m=>[m[1].toLowerCase(),m[2]??m[3]]));
  if(attrs.itemprop===property)return attrs.content;
 }
}
function renderedCount(data){
 // Only the primary video count renderer, never suggested-video counts.
 const contents=data?.contents?.twoColumnWatchNextResults?.results?.results?.contents;
 if(!Array.isArray(contents))return undefined;
 const renderer=contents.find(x=>x.videoPrimaryInfoRenderer)?.videoPrimaryInfoRenderer?.viewCount?.videoViewCountRenderer;
 if(!renderer||renderer.isLive)return undefined;
 const text=renderer.viewCount?.simpleText??renderer.viewCount?.runs?.map(x=>x.text||'').join('');
 if(typeof text!=='string')return undefined;
 const m=/^((?:\d{1,3}(?:,\d{3})+|\d+))\s+views?$/i.exec(text.trim());
 return m?exactCount(m[1].replaceAll(',','')):undefined;
}
export function parseVideo(html,id){
 const player=readObject(html,'ytInitialPlayerResponse');
 if(player?.playabilityStatus?.status&&player.playabilityStatus.status!=='OK')return null;
 const details=player?.videoDetails;
 const canonical=html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})["'][^>]*>/i);
 if(details?.videoId&&details.videoId!==id)return null;
 if(details?.videoId!==id&&metaValue(html,'videoId')!==id&&canonical?.[1]!==id)return null;
 const result={id,title:typeof details?.title==='string'?details.title:''};
 const pub=publishValue(player?.microformat?.playerMicroformatRenderer?.publishDate)||publishValue(metaValue(html,'datePublished'));
 if(pub)result.publishedAt=pub;
 const views=exactCount(details?.viewCount)??exactCount(metaValue(html,'interactionCount'))??renderedCount(readObject(html,'ytInitialData'));
 if(views!==undefined)result.views=views;
 else result.error='YouTube did not expose an exact view count';
 return result;
}
async function watchMetadata(id){
 const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),12000);
 try{
 const res=await fetch('https://www.youtube.com/watch?v='+id,{headers:{accept:'text/html','accept-language':'en-US,en;q=0.8'},signal:controller.signal,redirect:'error'});
 if(!res.ok)return {id,error:'YouTube watch page returned HTTP '+res.status};
 const html=await res.text();return parseVideo(html,id)||{id,error:'Public video metadata unavailable'};
 }catch{return {id,error:'YouTube request unavailable'}}finally{clearTimeout(timeout)}
}
async function embedMetadata(id){
 const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),7000);
 try{
  const url=new URL('https://www.youtube.com/oembed');url.search=new URLSearchParams({url:'https://www.youtube.com/watch?v='+id,format:'json'}).toString();
  const res=await fetch(url,{headers:{accept:'application/json'},signal:controller.signal,redirect:'error'});
  if(!res.ok)return {};
  const data=await res.json();return {title:typeof data.title==='string'?data.title:''};
 }catch{return {}}finally{clearTimeout(timeout)}
}
async function getVideo(id,mode){
 if(mode==='metadata'){
  const [watch,embed]=await Promise.all([watchMetadata(id),embedMetadata(id)]);
  return {id,title:watch.title||embed.title||'',publishedAt:watch.publishedAt,views:watch.views,error:watch.error};
 }
 return watchMetadata(id);
}
// Optional official API: one request per batch, with the key kept server-side.
// Without a key, the manual refresh continues to read public watch-page data.
async function apiVideos(ids,key){
 const url=new URL('https://youtube.googleapis.com/youtube/v3/videos');
 url.search=new URLSearchParams({part:'snippet,statistics,status',id:ids.join(','),key}).toString();
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);
 try{
  const response=await fetch(url,{headers:{accept:'application/json'},redirect:'error',signal:controller.signal});
  if(!response.ok){console.warn('YouTube Data API returned HTTP',response.status);return null}
  const data=await response.json();
  if(!Array.isArray(data.items))return null;
  return new Map(data.items.filter(item=>ids.includes(item.id)).map(item=>{
   const views=exactCount(item.statistics?.viewCount),publishedAt=item.status?.privacyStatus==='public'?publishValue(item.snippet?.publishedAt):undefined;
   return [item.id,{id:item.id,title:typeof item.snippet?.title==='string'?item.snippet.title:'',publishedAt,publicationSource:publishedAt?'api':undefined,views,...(views===undefined?{error:'YouTube did not expose a public view count'}:{})}];
  }));
 }catch{console.warn('YouTube Data API request unavailable');return null}finally{clearTimeout(timer)}
}
export default {async fetch(request){
 const url=new URL(request.url);
 if(url.pathname!=='/api/views')return new Response('Not found',{status:404});
 if(request.method!=='POST')return json({error:'Method not allowed'},405);
 try{
  const origin=request.headers.get('origin');if(origin&&origin!==url.origin)return json({error:'Invalid origin'},403);
  const body=await request.json(),ids=body.ids;
  if(!Array.isArray(ids)||!ids.length||ids.length>5||!ids.every(x=>typeof x==='string'&&ID.test(x)))return json({error:'Send 1–5 valid video IDs'},400);
  const unique=[...new Set(ids)],key=process.env.YOUTUBE_API_KEY?.trim(),mode=body.mode==='metadata'?'metadata':'views';
  const official=key?await apiVideos(unique,key):null;
  const items=official?unique.map(id=>official.get(id)||{id,error:'Video unavailable through YouTube Data API'}):await Promise.all(unique.map(id=>getVideo(id,mode)));
  return json({items,source:official?'youtube-data-api':'public-page'});
 }catch{return json({error:'Invalid request'},400)}
}};
