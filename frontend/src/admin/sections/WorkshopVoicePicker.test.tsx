import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import {WorkshopVoicePicker} from './WorkshopVoicePicker';
vi.stubGlobal('React',React);
it('opens a searchable voice dialog that only renders matching male voices and permits preview',()=>{
 const html=renderToStaticMarkup(<WorkshopVoicePicker gender="male" language="en" voices={[
  {reference_id:'male-id',name:'Male Voice',gender:'male',languages:['de','en'],tags:['warm']},
  {reference_id:'female-id',name:'Female Voice',gender:'female',language:'en'},
  {reference_id:'unknown-id',name:'Unknown Voice',language:'en'},
 ]} onSelect={()=>{}} onClose={()=>{}} onRefresh={()=>{}}/>);
 expect(html).toContain('role="dialog"');expect(html).toContain('Male Voice');
 expect(html).not.toContain('Female Voice');expect(html).not.toContain('Unknown Voice');
 expect(html).toContain('试听声音');expect(html).toContain('支持语言');expect(html).toContain('声音标签');
 expect(html).toContain('Fish 账号全部音色');
 expect(html).toMatch(/<select[^>]*disabled=""/);
});
