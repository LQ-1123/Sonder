import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {expect,it,vi} from 'vitest';
import StudioSection from './StudioSection';
vi.stubGlobal('React',React);
it('offers separate draft and role deletion controls next to their edit actions',()=>{
 const client=new QueryClient({defaultOptions:{queries:{staleTime:Infinity,retry:false}}});
 client.setQueryData(['workshop','drafts'],{drafts:[{id:'wd1',revision:2,step:1,payload:{nickname:'Draft One'}}]});
 client.setQueryData(['workshop','roles'],{personas:[{id:'p1',nickname:'Existing One',occupation:'Teacher'}]});
 client.setQueryData(['workshop','voices'],{voices:[]});
 const html=renderToStaticMarkup(<QueryClientProvider client={client}><StudioSection/></QueryClientProvider>);
 expect(html).toContain('删除草稿');expect(html).toContain('删除角色');expect(html).toContain('继续编辑');expect(html).toContain('Existing One');
 client.clear();
});

it('provides one-click identity autofill while leaving a human save action',()=>{
 const client=new QueryClient({defaultOptions:{queries:{staleTime:Infinity,retry:false}}});
 client.setQueryData(['workshop','drafts'],{drafts:[]});
 client.setQueryData(['workshop','roles'],{personas:[]});
 client.setQueryData(['workshop','voices'],{voices:[]});
 const html=renderToStaticMarkup(<QueryClientProvider client={client}><StudioSection/></QueryClientProvider>);
 expect(html).toContain('AI 一键帮填');
 expect(html).toContain('生成后可手动修改');
 client.clear();
});
