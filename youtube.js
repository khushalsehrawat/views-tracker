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
function parseVideo(html,id){
  const player=readObject(html,'ytInitialPlayerResponse');
  if(player?.playabilityStatus?.status&&player.playabilityStatus.status!=='OK')return null;
  const details=player?.videoDetails;
  if(details?.videoId===id){
    const result={id,title:typeof details.title==='string'?details.title:''};
    const publishedAt=publishValue(player?.microformat?.playerMicroformatRenderer?.publishDate);
    if(publishedAt)result.publishedAt=publishedAt;
    if(/^\d+$/.test(String(details.viewCount??''))&&Number.isSafeInteger(Number(details.viewCount)))result.views=Number(details.viewCount);
    return result;
  }
  const meta=html.match(/<meta\b[^>]*\bitemprop=["']videoId["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i);
  const canon=html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})["'][^>]*>/i);
  if(meta?.[1]!==id&&canon?.[1]!==id)return null;
  const result={id};
  const count=html.match(/<meta\b[^>]*\bitemprop=["']interactionCount["'][^>]*\bcontent=["'](\d+)["'][^>]*>/i);
  if(count&&Number.isSafeInteger(Number(count[1])))result.views=Number(count[1]);
  const pub=html.match(/<meta\b[^>]*\bitemprop=["']datePublished["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i);
  if(pub){const date=publishValue(pub[1]);if(date)result.publishedAt=date}
  return result;
}
async function watchMetadata(id){
 const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),12000);
 try{
 const res=await fetch('https://www.youtube.com/watch?v='+id,{headers:{accept:'text/html','accept-language':'en-US,en;q=0.8'},signal:controller.signal,redirect:'error'});
 if(!res.ok)return {id,error:'YouTube request unavailable'};
 const html=await res.text();return parseVideo(html,id)||{id,error:'Public metadata unavailable'};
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
export default {async fetch(request){
  const url=new URL(request.url);
  if(url.pathname==='/api/views'){
    if(request.method!=='POST')return json({error:'Method not allowed'},405);
    try{const origin=request.headers.get('origin');if(origin&&origin!==url.origin)return json({error:'Invalid origin'},403);const body=await request.json();const ids=body.ids;if(!Array.isArray(ids)||!ids.length||ids.length>5||!ids.every(x=>typeof x==='string'&&ID.test(x)))return json({error:'Send 1–5 valid video IDs'},400);const items=await Promise.all([...new Set(ids)].map(id=>getVideo(id,body.mode==='metadata'?'metadata':'views')));return json({items})}catch{return json({error:'Invalid request'},400)}
  }
  return new Response('Not found',{status:404});
}};
