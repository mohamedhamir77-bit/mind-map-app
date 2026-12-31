import ICAL from "./vendor/ical/module.js";

export const MAX_FILE_BYTES=512*1024;
export const MAX_TOTAL_BYTES=1024*1024;
export const byteCount=text=>new TextEncoder().encode(text).length;
const textValue=(value,limit)=>typeof value==="string"?value.trim().slice(0,limit):"";
const ymd=(y,m,d)=>[String(y).padStart(4,"0"),String(m).padStart(2,"0"),String(d).padStart(2,"0")].join("-");
const localDay=d=>ymd(d.getFullYear(),d.getMonth()+1,d.getDate());
const localTime=d=>String(d.getHours()).padStart(2,"0")+":"+String(d.getMinutes()).padStart(2,"0");
const prevDay=date=>{
  const [y,m,d]=date.split("-").map(Number), p=new Date(Date.UTC(y,m-1,d-1));
  return ymd(p.getUTCFullYear(),p.getUTCMonth()+1,p.getUTCDate());
};
function componentFor(text){
  if(typeof text!=="string"||byteCount(text)>MAX_FILE_BYTES) throw Error("Calendar file exceeds 512 KB.");
  const parsed=ICAL.parse(text.replace(/^\uFEFF/,""));
  if(parsed[0]!=="vcalendar") throw Error("Choose a valid single-calendar .ics file.");
  return new ICAL.Component(parsed);
}
export function inspect(text,{allowEmpty=false}={}){
  const root=componentFor(text), components=root.getAllSubcomponents("vevent");
  if(!components.length&&!allowEmpty) throw Error("No events were found in this calendar.");
  if(components.length>3000) throw Error("This calendar has too many event records. Export a smaller date range.");
  const active=components.filter(c=>c.hasProperty("dtstart") && c.getFirstPropertyValue("status")!=="CANCELLED");
  if(!active.length&&(!allowEmpty||components.some(c=>!canceled(c)))) throw Error("No active calendar events were found.");
  return {name:textValue(root.getFirstPropertyValue("x-wr-calname"),80),count:components.length};
}
// Some exports omit VTIMEZONE but provide an IANA TZID. Resolve that wall time
// using Intl. Embedded timezones and UTC are handled by ICAL.js itself.
function namedTime(t,tzid){
  const formatter=new Intl.DateTimeFormat("en-GB",{timeZone:tzid,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
  const wanted=Date.UTC(t.year,t.month-1,t.day,t.hour,t.minute,t.second);
  let ms=wanted;
  for(let i=0;i<4;i++){
    const p=Object.fromEntries(formatter.formatToParts(new Date(ms)).map(x=>[x.type,x.value]));
    const represented=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);
    const gap=wanted-represented;
    if(!gap) return new Date(ms);
    ms+=gap;
  }
  return new Date(ms);
}
function moment(time,tzid,warnings){
  if(!time) throw Error("Missing event start.");
  if(time.isDate)return {date:ymd(time.year,time.month,time.day),time:"",allDay:true};
  let js;
  if(tzid && time.zone===ICAL.Timezone.localTimezone){
    try{js=namedTime(time,tzid);}
    catch{warnings.add("Some timezone definitions were unavailable; those times use this device's local time.");}
  }
  js=js||time.toJSDate();
  if(!Number.isFinite(js.getTime()))throw Error("Invalid event date.");
  return {date:localDay(js),time:localTime(js),allDay:false};
}
const canceled=c=>String(c.getFirstPropertyValue("status")||"").toUpperCase()==="CANCELLED";
function version(c){return Number(c.getFirstPropertyValue("sequence"))||0;}
function normalise(item,start,end,id,warnings){
  if(canceled(item.component)||!start)return null;
  const startZone=item.component.getFirstProperty("dtstart")?.getParameter("tzid");
  const endZone=item.component.getFirstProperty("dtend")?.getParameter("tzid")||startZone;
  const from=moment(start,startZone,warnings),to=end?moment(end,endZone,warnings):from;
  let endDate=to.date, endTime=to.time, actualEndDate="",actualEndTime="";
  if(from.allDay){
    // iCalendar DATE DTEND is exclusive; the app's endDate is inclusive.
    if(endDate>from.date)endDate=prevDay(endDate);
    endTime="";
  }else if(endDate>from.date&&endTime==="00:00"){
    actualEndDate=endDate;actualEndTime=endTime;endDate=prevDay(endDate);endTime="";
  }
  if(endDate<from.date)endDate=from.date;
  return {id,title:textValue(item.summary,200)||"Untitled event",date:from.date,endDate,
    start:from.time,end:endTime,actualEndDate,actualEndTime,notes:textValue(item.description,5000),
    location:textValue(item.location,500)};
}
function recurrenceKey(time){return time?.toString()||"";}
export function eventsForRange(text,firstDate,lastDate){
  const root=componentFor(text), warnings=new Set(), result=[], groups=new Map(), seen=new Set();
  let iterations=0, limited=false;
  for(const [i,c] of root.getAllSubcomponents("vevent").entries()){
    const uid=String(c.getFirstPropertyValue("uid")||"missing-"+i);
    if(!groups.has(uid))groups.set(uid,{master:null,exceptions:new Map()});
    const group=groups.get(uid),rid=c.getFirstPropertyValue("recurrence-id");
    if(rid){const key=recurrenceKey(rid),old=group.exceptions.get(key);
      if(!old||version(c)>=version(old))group.exceptions.set(key,c);
    }else if(!group.master||version(c)>=version(group.master))group.master=c;
  }
  const push=(item,start,end,key)=>{
    if(seen.has(key))return;seen.add(key);
    const event=normalise(item,start,end,key,warnings);
    if(event&&event.date<=lastDate&&event.endDate>=firstDate){
      if(result.length<4000)result.push(event);else limited=true;
    }
  };
  for(const [uid,group] of groups){
    if(group.master && canceled(group.master))continue;
    try{
      const exceptions=[...group.exceptions.values()];
      const validExceptions=exceptions.filter(c=>!canceled(c)&&c.hasProperty("dtstart"));
      const master=group.master&&group.master.hasProperty("dtstart")?new ICAL.Event(group.master,{exceptions:validExceptions,strictExceptions:true}):null;
      const used=new Set();
      if(master){
        if(master.isRecurring()){
          const iterator=master.iterator();
          let occurrence;
          while((occurrence=iterator.next())){
            if(++iterations>100000){limited=true;break;}
            const rid=recurrenceKey(occurrence);
            // A moved occurrence is inspected separately below if its original
            // date is outside the viewport. Allow timezone boundary slack.
            const nominal=ymd(occurrence.year,occurrence.month,occurrence.day);
            const [y,m,d]=lastDate.split("-").map(Number);
            const limit=new Date(Date.UTC(y,m-1,d+2));
            if(nominal>ymd(limit.getUTCFullYear(),limit.getUTCMonth()+1,limit.getUTCDate()))break;
            const exception=group.exceptions.get(rid);
            if(exception&&canceled(exception)){used.add(exception);continue;}
            const detail=master.getOccurrenceDetails(occurrence);
            if(detail.item!==master)used.add(detail.item.component);
            push(detail.item,detail.startDate,detail.endDate,JSON.stringify([uid,rid]));
          }
        }else push(master,master.startDate,master.endDate,JSON.stringify([uid,""]));
      }
      // Detached or moved instances may occur within the view even if their
      // original recurrence date is outside it.
      for(const exception of exceptions){
        if(used.has(exception)||canceled(exception)||!exception.hasProperty("dtstart"))continue;
        const event=new ICAL.Event(exception,{exceptions:[]});
        push(event,event.startDate,event.endDate,JSON.stringify([uid,recurrenceKey(event.recurrenceId)]));
      }
    }catch{warnings.add("Some malformed event records could not be displayed.");}
  }
  if(limited)warnings.add("A very large recurrence was limited. Export a narrower date range for complete results.");
  return {events:result,warnings:[...warnings]};
}
