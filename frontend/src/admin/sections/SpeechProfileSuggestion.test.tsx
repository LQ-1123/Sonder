import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import {SpeechProfileSuggestion} from './SpeechProfileSuggestion';
vi.stubGlobal('React',React);

it('shows the profile rationale and translated dimension suggestions before the human applies them',()=>{
  const html=renderToStaticMarkup(<SpeechProfileSuggestion suggestion={{speech_dna:{verbosity:'short',humor_style:'dry'},summary:'内敛、简洁，带一点冷幽默。',reasons:{verbosity:'简介强调观察，表达更简洁。'}}} current={{verbosity:'long'}} onApply={()=>undefined} onDiscard={()=>undefined}/>);
  expect(html).toContain('话多话少');expect(html).toContain('简短');expect(html).toContain('长篇');expect(html).toContain('冷幽默');
  expect(html).toContain('简介强调观察');expect(html).toContain('采用侧写到表单');expect(html).toContain('尚未保存');
});
