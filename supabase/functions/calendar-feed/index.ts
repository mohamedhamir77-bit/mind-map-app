// Authenticated, restricted iCalendar feed reader. No database or service-role key.
// Deploy with the legacy JWT gateway check disabled ONLY because this handler
// independently verifies every caller with Supabase Auth before fetching a feed.
const MAX_FEED_BYTES=512*1024, MAX_REQUEST_BYTES=8192;
const attempts=new Map<string,{start:number,count:number}>();
const appOrigin="https://mohamedhamir77-bit.github.io";
function domain(host:string) {
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host)
    && !/(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|onion|arpa)$/i.test(host);
}
function validOrigin(origin:string|null) {
  if(!origin)return true; // Non-browser clients still require authentication.
  if(origin===appOrigin)return true;
  try{
    const u=new URL(origin);
    if(u.protocol==="http:"&&["localhost","127.0.0.1"].includes(u.hostname)&&u.origin===origin)return true;
  }catch{}
  return (Deno.env.get("CALENDAR_ALLOWED_ORIGINS")||"").split(",").map(s=>s.trim()).includes(origin);
}
function cors(origin:string|null) {
  const h:Record<string,string>={"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",
    "Access-Control-Allow-Methods":"POST, OPTIONS","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info",
    "Vary":"Origin"};
  if(origin&&validOrigin(origin))h["Access-Control-Allow-Origin"]=origin;
  return h;
}
function reply(origin:string|null,status:number,value:object) {
  return new Response(JSON.stringify(value),{status,headers:cors(origin)});
}
class FeedError extends Error {
  status:number;
  constructor(status:number,message:string){super(message);this.status=status;}
}
function trustedURL(raw:string):URL {
  if(typeof raw!=="string"||raw.length>4096)throw new FeedError(400,"Enter a valid calendar URL.");
  let u:URL;
  try{u=new URL(raw.trim().replace(/^webcal:/i,"https:"));}catch{throw new FeedError(400,"Enter a valid calendar URL.");}
  if(u.protocol!=="https:"||u.username||u.password||u.port||!domain(u.hostname))
    throw new FeedError(400,"Only HTTPS calendar links on public domains are supported.");
  u.hash="";
  const host=u.hostname.toLowerCase(), path=u.pathname;
  // Restrict the relay to calendar-specific paths. Never accept a caller-supplied
  // allowlist or forward credentials to the destination.
  const google=host==="calendar.google.com"&&/^\/calendar\/ical\/.+\/basic\.ics$/i.test(path);
  const outlook=["outlook.office365.com","outlook.office.com","outlook.live.com"].includes(host)&&/^\/owa\/calendar\/.+\/calendar\.ics$/i.test(path);
  const apple=/^p\d{1,3}-caldav\.icloud\.com$/i.test(host)&&/^\/published\/2\/.+/.test(path);
  // A project owner may explicitly allow another trusted public feed hostname
  // through Edge Function secrets. Never add arbitrary caller-controlled hosts.
  const extra=(Deno.env.get("CALENDAR_EXTRA_FEED_HOSTS")||"").split(",").map(s=>s.trim().toLowerCase()).filter(domain);
  if(!google&&!outlook&&!apple&&!extra.includes(host))
    throw new FeedError(403,"This feed host is not enabled in the secure relay. Add its trusted hostname to the function settings or use an ICS file.");
  return u;
}
async function boundedText(response:Request|Response,limit:number):Promise<string> {
  const length=Number(response.headers.get("content-length"));
  if(length>limit)throw new FeedError(413,"Calendar data exceeds the supported size.");
  const reader=response.body?.getReader();
  if(!reader)return "";
  let size=0,text="";
  const decoder=new TextDecoder();
  try{
    while(true){
      const {value,done}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>limit)throw new FeedError(413,"Calendar data exceeds the supported size.");
      text+=decoder.decode(value,{stream:true});
    }
    return text+decoder.decode();
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
function publicKey():string {
  const legacy=Deno.env.get("SUPABASE_ANON_KEY");
  if(legacy)return legacy;
  try{
    const keys=JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS")||"{}");
    return typeof keys.default==="string"?keys.default:"";
  }catch{return "";}
}
async function verifiedUser(req:Request,signal:AbortSignal):Promise<string> {
  const token=req.headers.get("authorization")||"";
  if(!/^Bearer [A-Za-z0-9._~-]{20,4096}$/i.test(token))throw new FeedError(401,"Sign in before refreshing calendars.");
  const base=Deno.env.get("SUPABASE_URL"),key=publicKey();
  if(!base||!key)throw new FeedError(503,"Calendar relay authentication is not configured.");
  const response=await fetch(base+"/auth/v1/user",{headers:{authorization:token,apikey:key},signal,redirect:"error"});
  if(!response.ok)throw new FeedError(401,"Sign in before refreshing calendars.");
  const user=await response.json();
  if(typeof user.id!=="string"||!user.id)throw new FeedError(401,"Sign in before refreshing calendars.");
  return user.id;
}
function limitUser(id:string) {
  const now=Date.now();
  for(const [key,value] of attempts)if(now-value.start>60000)attempts.delete(key);
  if(attempts.size>5000&&!attempts.has(id))throw new FeedError(429,"Calendar relay is busy. Try again shortly.");
  let value=attempts.get(id);
  if(!value){value={start:now,count:0};attempts.set(id,value);}
  if(++value.count>20)throw new FeedError(429,"Too many refreshes. Wait a minute and try again.");
}
async function readFeed(url:URL,signal:AbortSignal) {
  for(let hop=0;hop<=3;hop++){
    // A fresh trust check at every hop prevents redirects to untrusted hosts.
    url=trustedURL(url.href);
    const response=await fetch(url,{signal,redirect:"manual",headers:{accept:"text/calendar, text/plain;q=0.9, */*;q=0.1"}});
    if([301,302,303,307,308].includes(response.status)){
      const next=response.headers.get("location");
      await response.body?.cancel().catch(()=>{});
      if(!next||hop===3)throw new FeedError(502,"Calendar link redirected too many times.");
      url=trustedURL(new URL(next,url).href);
      continue;
    }
    if(!response.ok){await response.body?.cancel().catch(()=>{});throw new FeedError(502,"The calendar provider did not return a readable feed. Check the subscription link.");}
    const ics=(await boundedText(response,MAX_FEED_BYTES)).replace(/^\uFEFF/,"").trim();
    if(!/^BEGIN:VCALENDAR(?:\r?\n|\r)/i.test(ics)||!/END:VCALENDAR$/i.test(ics))
      throw new FeedError(422,"The link did not return an iCalendar feed. Use the private or public ICS subscription link, not a calendar web page.");
    return ics;
  }
  throw new FeedError(502,"Calendar feed could not be retrieved.");
}
Deno.serve(async(req:Request)=>{
  const origin=req.headers.get("origin");
  if(!validOrigin(origin))return reply(origin,403,{error:"App origin is not enabled for this function."});
  if(req.method==="OPTIONS")return new Response(null,{status:204,headers:cors(origin)});
  if(req.method!=="POST")return reply(origin,405,{error:"Use POST."});
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),18000);
  try{
    const user=await verifiedUser(req,controller.signal);
    limitUser(user);
    let body;
    try{body=JSON.parse(await boundedText(req,MAX_REQUEST_BYTES));}
    catch(e){if(e instanceof FeedError)throw e;throw new FeedError(400,"Invalid calendar request.");}
    const url=trustedURL(body?.url);
    const ics=await readFeed(url,controller.signal);
    return reply(origin,200,{ics});
  }catch(error){
    if(error instanceof FeedError)return reply(origin,error.status,{error:error.message});
    if(controller.signal.aborted)return reply(origin,504,{error:"Calendar provider timed out. Try again later."});
    // Never log or return upstream URL, credentials, request body or response.
    return reply(origin,502,{error:"Calendar provider could not be reached. Try again later."});
  }finally{clearTimeout(timer);}
});
