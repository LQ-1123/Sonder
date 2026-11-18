import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import {ScheduleTimeline} from './ScheduleTimeline';
vi.stubGlobal('React',React);
it('renders role-local plan date separately and converts visible entry range into the user zone',()=>{
 const entry={kind:'work',title:'备课与授课',start_at:'2026-11-16T00:00:00Z',end_at:'2026-11-16T01:00:00Z',status:'current' as const};
 const html=renderToStaticMarkup(<ScheduleTimeline city="Osaka" displayZone="Asia/Shanghai" schedule={{local_date:'2026-11-16',timezone:'Asia/Tokyo',entries:[entry],current:entry}}/>);
 expect(html).toContain('TA 当地 2026-11-16');expect(html).toContain('Osaka（Asia/Tokyo）');
 expect(html).toContain('你的当地时间（Asia/Shanghai）');expect(html).toContain('08:00–09:00');expect(html).toContain('正在：备课与授课');
});
