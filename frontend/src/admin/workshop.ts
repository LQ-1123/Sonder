export interface WorkshopVoice { reference_id: string; name?: string; language?: string; languages?: string[]; gender?: string; tags?: string[]; gender_source?: string; assigned?: number; verified?: boolean }
export const identityFields=['nickname','occupation','country','city','timezone','birthday','language','gender'] as const;
export function hasIdentityGaps(values:Partial<Record<typeof identityFields[number],unknown>>):boolean {
  return identityFields.some(key=>typeof values[key]!=='string'||!(values[key] as string).trim());
}
export function mergeIdentityFill<T extends Record<string,unknown>>(current:T,generated:Partial<T>):T {
  const next={...current};
  for(const [key,value] of Object.entries(generated))if(typeof next[key]!=='string'||!(next[key] as string).trim())(next as Record<string,unknown>)[key]=value;
  // Residence determines timezone, even when the previous default was UTC.
  if(generated.timezone)(next as Record<string,unknown>).timezone=generated.timezone;
  return next;
}
export function filterWorkshopVoices<T extends WorkshopVoice>(voices:T[],filters:{roleGender?:string;gender?:string;language?:string;tag?:string;search?:string;availability?:string}):T[] {
  const gender=['male','female'].includes(filters.roleGender||'')?filters.roleGender:filters.gender;
  const search=filters.search?.trim().toLowerCase();
  return voices.filter(voice=>(!gender||voice.gender===gender)
    &&(!filters.language||voiceLanguageMatch(voice,filters.language))
    &&(!filters.tag||voice.tags?.includes(filters.tag))
    &&(!search||[voice.name,voice.reference_id,...voice.tags||[],voice.language,...voice.languages||[]].join(' ').toLowerCase().includes(search))
    &&(filters.availability!=='free'||!voice.assigned)
    &&(filters.availability!=='used'||Boolean(voice.assigned)));
}
export function fishModelVoice(row:{id:string;title?:string;name?:string;gender?:string;languages?:string[];tags?:string[];assigned?:number}):WorkshopVoice {
  const tags=row.tags||[],lower=tags.map(tag=>tag.toLowerCase());
  const female=lower.some(tag=>['female','woman','女','女性'].includes(tag));
  const male=lower.some(tag=>['male','man','男','男性'].includes(tag));
  return {reference_id:row.id,name:row.title||row.name||row.id,gender:['male','female'].includes(row.gender||'')?row.gender:female&&!male?'female':male&&!female?'male':'',languages:row.languages||[],tags,assigned:row.assigned};
}
export function voiceLanguageMatch(voice:WorkshopVoice,language?:string):boolean{
  const known=[voice.language,...(voice.languages??[])].filter((x):x is string=>Boolean(x?.trim())).map(x=>x.toLowerCase().split(/[-_]/)[0]);
  return !language||!known.length||known.includes(language.toLowerCase().split(/[-_]/)[0]);
}
export function voiceGenderMismatch(voice:WorkshopVoice|undefined,gender?:string):boolean{
  return Boolean(voice?.gender&&['male','female'].includes(voice.gender)&&['male','female'].includes(gender??'')&&voice.gender!==gender);
}
const errors:Record<string,string>={identity_already_complete:'身份信息已完整，可继续修改或保存。',identity_suggestion_invalid:'生成的身份信息不完整或无效，请重试或先修正已填写的信息。',draft_not_found:'这份草稿已不存在，请重新新建或打开草稿。',nickname_required:'请填写昵称。',occupation_required:'请填写职业。',timezone_required:'请选择角色时区。',birthday_required:'请填写生日。',language_required:'请选择角色母语。',gender_required:'请选择性别。',invalid_timezone:'时区无效，请填写有效的时区，例如 Asia/Shanghai。',invalid_birthday:'生日无效，请选择不晚于今天的日期。',bio_and_personality_required:'请填写简介和个性。',invalid_interests:'请填写有效的兴趣标签。',speech_dna_required:'请先设置表达风格。',voice_required:'请选择音色。',voice_not_verified:'所选音色尚未验证，请先验证。',voice_already_assigned:'音色已被另一位活跃角色使用，请选择其他音色。',voice_verification_failed:'音色验证未通过，请检查音色是否可用。',preview_required:'请重新预览日程，再确认激活。',complete_previous_step:'请先保存前一步。',draft_changed_retry:'草稿已更新，请重新打开后再试。',draft_already_activated:'这份草稿已激活，请从已有角色重新编辑。',suggestion_timeout:'生成建议超时，请稍后重试。',suggestion_unavailable:'暂时无法生成建议，请检查文本模型服务或手动填写。',suggestion_invalid:'生成结果不完整，请重试或手动填写。',schedule_gap_or_overlap:'活动时间须连续衔接，结束时间须晚于开始时间。',invalid_schedule_entries:'请保留完整的每日活动安排。',invalid_schedule_time:'活动时间无效，请重新选择。',invalid_schedule_activity:'请填写活动名称并选择有效类别。',invalid_sleep_window:'休息须从 23–01 点开始，07–08 点结束，并持续 7–9 小时。',sleep_required:'请保留每天开始和结束的休息安排。',schedule_day_boundary_changed:'请保留整天安排的起止边界。',duplicate_schedule_id:'活动编号重复，请重新预览后编辑。'};
export function workshopError(cause:unknown):string{
  const message=cause instanceof Error?cause.message:String(cause);
  const current:Record<string,string>={identity_already_complete:'身份信息已完整，可继续修改或保存。',identity_suggestion_invalid:'生成的身份信息不完整或无效，请重试，或先修正已填写的信息。',draft_not_found:'这份草稿已不存在，请重新新建或打开草稿。',voice_gender_mismatch:'所选音色与角色性别不符，请重新选择。',voice_gender_unknown:'音色性别尚未确认，请先在音色库补齐资料，再选择与角色性别一致的音色。'};
  const schedule:Record<string,string>={schedule_model_unavailable:'模型暂不可用，请检查 LLM 号池后重试；当前日程会保留。',schedule_generation_timeout:'日程生成超时，请稍后重试；当前安排未更改。',schedule_generation_invalid:'模型未返回完整日程，请重新生成；当前安排未更改。',schedule_generation_generic:'生成的安排仍过于笼统，请补充简介、个性和兴趣后重试。',schedule_day_changed_retry:'角色当地日期已变化，请重新生成今天的安排。',schedule_changed_retry:'角色日程已被更新，请重新预览再确认；当前安排未更改。'};
  const initial:Record<string,string>={initial_schedule_required:'新角色须先完成个性化日程生成，或保存人工定制日程，再激活。',schedule_budget_exhausted:'资料已保存，后台模型额度已用完；请调整额度后重试生成日程。',schedule_generation_unavailable:'资料已保存，模型暂时不可用，请稍后重试生成日程。'};
  const speech:Record<string,string>={speech_profile_unavailable:'暂时无法生成说话侧写，请检查 LLM 服务后重试。',speech_profile_timeout:'侧写生成超时，请重试；当前设置未更改。',speech_profile_invalid:'模型返回的说话维度不完整或无效，请重试；当前设置未更改。',speech_profile_schema_unavailable:'说话维度词库不可用，请先检查表达 DNA 词库。',speech_profile_options_changed:'说话维度词库已更新，请刷新后重新侧写。',speech_profile_persona_required:'请先填写角色简介和个性，再生成说话侧写。',speech_profile_budget_exhausted:'后台模型额度已用完，请调整额度后重试侧写。'};
  return message.split('；').map(item=>current[item]??speech[item]??initial[item]??schedule[item]??errors[item]??(/^[a-z_]+$/.test(item)?'操作未完成，请检查填写内容后重试。':item)).join('；');
}
