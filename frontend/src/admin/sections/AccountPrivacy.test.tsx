import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {afterEach,expect,it,vi} from 'vitest';
import UserDetailSection from './UserDetailSection';
import SafetySection from './SafetySection';
import {adminKeys} from '../queryKeys';

vi.stubGlobal('React',React);
const clients:QueryClient[]=[];
afterEach(()=>{clients.forEach(client=>client.clear());clients.length=0;});
function render(node:React.ReactNode,seed:(client:QueryClient)=>void){
  const client=new QueryClient({defaultOptions:{queries:{staleTime:Infinity,retry:false}}});clients.push(client);seed(client);
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

it('displays friend projections with unavailable legacy provenance and no unknown raw fields',()=>{
  const html=render(<UserDetailSection userId="u1"/>,client=>{
    client.setQueryData(adminKeys.user('u1'),{ok:true,user:{id:'u1'},friends:[],devices:[],counts:{},profile:{nickname:'Learner',fact_sheet:{private:'PRIVATE_MEMORY'}}});
    client.setQueryData(['admin','user','u1','candidates',''],{ok:true,items:[]});
    client.setQueryData(['admin','user','u1','memory-projection'],{items:[{friend_id:'f1',friend_name:'Role One',interests:['音乐'],learning:['时态练习'],follow_up:[],updated_at:0,raw:'PRIVATE_TRANSCRIPT'}]});
  });
  expect(html).toContain('Role One');expect(html).toContain('时态练习');expect(html).toContain('历史来源不明');
  expect(html).not.toContain('PRIVATE_TRANSCRIPT');
  expect(html).not.toContain('PRIVATE_MEMORY');
});

it('shows retrying automatic decisions and actual automatic actors without exposing input bodies',()=>{
  const html=render(<SafetySection/>,client=>{
    for(const key of ['reports','cases','appeals'])client.setQueryData(['admin','safety',key],{items:[]});
    client.setQueryData(['admin','safety','automatic'],{policy_version:'context-v1',counts:{retry:1},items:[{id:'m',user_id:'u1',source_type:'private_message',status:'retry',attempts:2,policy_version:'context-v1',last_error:'judge_TimeoutError',input:'PRIVATE_TRANSCRIPT'}],actions:[{id:'a',user_id:'u1',actor:'auto:context-v1',action:'confirm',reason:'Independent judgments'}]});
  });
  expect(html).toContain('judge_TimeoutError');expect(html).toContain('auto:context-v1');
  expect(html).toContain('不确定不计次');expect(html).not.toContain('PRIVATE_TRANSCRIPT');
});
