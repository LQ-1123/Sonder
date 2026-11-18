import {expect,it} from 'vitest';
import {voiceGenderMismatch,voiceLanguageMatch,workshopError,filterWorkshopVoices,hasIdentityGaps,mergeIdentityFill,fishModelVoice} from './workshop';
it('includes secondary language support and unknown metadata without hiding gender mismatches',()=>{
  const voice={reference_id:'voice',language:'ja',languages:['ja','en-US'],gender:'male'};
  expect(voiceLanguageMatch(voice,'en')).toBe(true);
  expect(voiceLanguageMatch(voice,'fr')).toBe(false);
  expect(voiceLanguageMatch({reference_id:'unknown'},'en')).toBe(true);
  expect(voiceGenderMismatch(voice,'female')).toBe(true);
  expect(voiceGenderMismatch({reference_id:'unknown'},'female')).toBe(false);
  expect(voiceGenderMismatch(voice,'nonbinary')).toBe(false);
});
it('renders actionable validation messages rather than raw codes',()=>{
  expect(workshopError(new Error('birthday_required'))).toBe('请填写生日。');
  expect(workshopError(new Error('some_new_validation'))).not.toContain('some_new_validation');
  expect(workshopError(new Error('identity_already_complete'))).toContain('完整');
  expect(workshopError(new Error('identity_suggestion_invalid'))).not.toContain('???');
  expect(workshopError(new Error('draft_not_found'))).toContain('草稿');
});
it('filters by locked role gender, secondary language, tags, search and availability',()=>{
 const voices=[{reference_id:'m1',name:'Warm man',gender:'male',languages:['en-US','de'],tags:['warm'],assigned:0},
 {reference_id:'m2',name:'Calm man',gender:'male',language:'de',tags:['calm'],assigned:1},
 {reference_id:'f1',name:'Warm woman',gender:'female',language:'en',tags:['warm']},{reference_id:'u',name:'Unknown',language:'en'}];
 expect(filterWorkshopVoices(voices,{roleGender:'male'}).map(v=>v.reference_id)).toEqual(['m1','m2']);
 expect(filterWorkshopVoices(voices,{roleGender:'male',language:'en',tag:'warm',search:'warm',availability:'free'}).map(v=>v.reference_id)).toEqual(['m1']);
 expect(filterWorkshopVoices(voices,{roleGender:'male',gender:'female'}).map(v=>v.reference_id)).toEqual(['m1','m2']);
 expect(filterWorkshopVoices(voices,{roleGender:'female'}).map(v=>v.reference_id)).toEqual(['f1']);
});
it('detects only actual blank identity fields so a repeated fill is a harmless no-op',()=>{
 expect(hasIdentityGaps({nickname:'Paul'})).toBe(true);
 expect(hasIdentityGaps({nickname:'Paul',occupation:'Teacher',country:'Germany',city:'Berlin',timezone:'Europe/Berlin',birthday:'1992-03-14',language:'de',gender:'male'})).toBe(false);
});
it('fills blank fields without replacing handwritten or previously generated values',()=>{
 const current={nickname:'My name',occupation:'',country:'Japan',city:'Osaka',timezone:'UTC'};
 expect(mergeIdentityFill(current,{nickname:'Other',occupation:'Teacher',country:'US',city:'New York',timezone:'Asia/Tokyo'})).toEqual({...current,occupation:'Teacher',timezone:'Asia/Tokyo'});
});
it('classifies remote Fish metadata conservatively from explicit tags',()=>{
 expect(fishModelVoice({id:'m',tags:['male','warm'],languages:['en']}).gender).toBe('male');
 expect(fishModelVoice({id:'f',tags:['female']}).gender).toBe('female');
 expect(fishModelVoice({id:'u',tags:['male','female']}).gender).toBe('');
});
