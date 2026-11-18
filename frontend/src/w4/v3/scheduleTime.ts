export interface TimedEntry {start_at:string;end_at:string}
export function viewerTimezone():string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
function date(value:Date,zone:string):string {
  return new Intl.DateTimeFormat('zh-CN',{timeZone:zone,year:'numeric',month:'long',day:'numeric'}).format(value);
}
export function formatScheduleRange(entry:TimedEntry,zone=viewerTimezone()):string {
  const start=new Date(entry.start_at),end=new Date(entry.end_at);
  const time=new Intl.DateTimeFormat('zh-CN',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const first=date(start,zone),last=date(end,zone);
  return first===last ? `${first} ${time.format(start)}–${time.format(end)}` : `${first} ${time.format(start)} – ${last} ${time.format(end)}`;
}
export function roleDayLabel(day:string,city:string,roleZone:string):string {
  return `TA 当地 ${day} 的安排 · ${city || roleZone}（${roleZone}）`;
}
