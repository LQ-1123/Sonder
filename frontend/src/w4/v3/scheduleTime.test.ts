import {expect,it} from 'vitest';
import {formatScheduleRange,roleDayLabel} from './scheduleTime';

it('shows the same instant in the viewer timezone rather than role timezone',()=>{
 const result=formatScheduleRange({start_at:'2026-11-16T00:00:00Z',end_at:'2026-11-16T01:00:00Z'},'Asia/Shanghai');
 expect(result).toContain('08:00');expect(result).toContain('09:00');
 expect(result).toContain('11月16日');
});
it('keeps viewer calendar dates visible across midnight and year boundaries',()=>{
 const result=formatScheduleRange({start_at:'2026-12-31T15:30:00Z',end_at:'2026-12-31T17:00:00Z'},'Asia/Shanghai');
 expect(result).toContain('2026年12月31日');expect(result).toContain('2027年1月1日');expect(result).toContain('23:30');expect(result).toContain('01:00');
});
it('uses actual DST rules instead of a fixed offset',()=>{
 expect(formatScheduleRange({start_at:'2026-07-01T13:00:00Z',end_at:'2026-07-01T14:00:00Z'},'America/New_York')).toContain('09:00');
 expect(formatScheduleRange({start_at:'2026-12-01T13:00:00Z',end_at:'2026-12-01T14:00:00Z'},'America/New_York')).toContain('08:00');
});
it('labels the role calendar separately from the viewer display zone',()=>{
 expect(roleDayLabel('2026-11-16','Osaka','Asia/Tokyo')).toContain('Osaka');
 expect(roleDayLabel('2026-11-16','Osaka','Asia/Tokyo')).toContain('TA 当地');
});
