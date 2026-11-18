import {expect,it} from 'vitest';
import {applySpeechProfile} from './speechProfile';

it('applies inferred dimension values while preserving operator phrases, bans, punctuation and notes',()=>{
  const current={verbosity:'short',directness:'blunt',signature_phrases:['Keep this'],banned_phrases:['Never'],punctuation_habit:'No exclamation marks',note:'Operator note'};
  const next=applySpeechProfile(current,{speech_dna:{verbosity:'medium',directness:'diplomatic',signature_phrases:'must-not-replace',note:'must-not-replace'},summary:'Quiet, precise speech',reasons:{}});
  expect(next).toEqual({...current,verbosity:'medium',directness:'diplomatic'});
  expect(current.verbosity).toBe('short');
});
