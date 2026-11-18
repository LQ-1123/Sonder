"use client";
import type {PersonaProfile} from './api';
import {formatScheduleRange,roleDayLabel,viewerTimezone} from './scheduleTime';

export function ScheduleTimeline({schedule,city,displayZone=viewerTimezone()}:{schedule:NonNullable<PersonaProfile['schedule']>;city:string;displayZone?:string}) {
 return <section className="disc-about" aria-label="TA 的每日安排">
  <div className="disc-section-head"><h2 className="disc-section-title">TA 的一天</h2></div>
  <p className="disc-about-label">{roleDayLabel(schedule.local_date,city,schedule.timezone)}</p>
  <p className="disc-about-label">以下时间已换算为你的当地时间（{displayZone}）</p>
  {schedule.entries.length?<>
   <p className="disc-about-value">{schedule.current?`正在：${schedule.current.title}`:'安排之间，稍作休息'}</p>
   {(['current','planned','completed'] as const).map(status=>{
    const entries=schedule.entries.filter(entry=>entry.status===status);
    return entries.length?<div className="disc-about-row" key={status}><span className="disc-about-label">{{current:'正在进行',planned:'接下来',completed:'已完成'}[status]}</span>
     <div className="disc-about-value">{entries.map(entry=><p key={entry.start_at} style={{margin:'0 0 8px'}}><time dateTime={entry.start_at}>{formatScheduleRange(entry,displayZone)}</time> · {entry.title}</p>)}</div>
    </div>:null;
   })}
  </>:<p className="disc-about-value">今天的安排正在准备中</p>}
 </section>;
}
