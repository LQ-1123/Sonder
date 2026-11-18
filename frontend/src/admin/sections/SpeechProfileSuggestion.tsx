"use client";

import {Button} from '../ui';
import {speechDimensionLabel,speechValueLabel,type SpeechDnaValue} from '../speechDna';
import type {SpeechProfile} from '../speechProfile';

export function SpeechProfileSuggestion({suggestion,current,onApply,onDiscard,disabled}:{
  suggestion:SpeechProfile;current:SpeechDnaValue;onApply:()=>void;onDiscard:()=>void;disabled?:boolean;
}){
  return <section className="admin-card" aria-label="说话维度侧写建议" style={{marginBottom:16}}>
    <h3 className="admin-card-title">按人设生成的说话侧写</h3>
    <p>{suggestion.summary}</p>
    <p className="admin-muted">尚未保存。采用后仍可逐项调整；口头禅、禁用词、标点习惯和备注保留当前内容。</p>
    <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>维度</th><th>当前</th><th>建议</th><th>依据</th></tr></thead><tbody>
      {Object.entries(suggestion.speech_dna).map(([key,value])=><tr key={key}><td>{speechDimensionLabel(key)}</td><td>{typeof current[key]==='string'?speechValueLabel(key,String(current[key])):'词库默认'}</td><td>{speechValueLabel(key,value)}</td><td>{suggestion.reasons[key]||'参照角色整体人设。'}</td></tr>)}
    </tbody></table></div>
    <div className="admin-row"><Button variant="primary" disabled={disabled} onClick={onApply}>采用侧写到表单</Button><Button disabled={disabled} onClick={onDiscard}>保留当前设置</Button></div>
  </section>;
}
