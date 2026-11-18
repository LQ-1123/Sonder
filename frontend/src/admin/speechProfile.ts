import type {SpeechDnaValue} from './speechDna';

export interface SpeechProfile {
  speech_dna:Record<string,string>;
  summary:string;
  reasons:Record<string,string>;
}

/** The model suggests dimension enums only; operator-owned extras stay intact. */
export function applySpeechProfile(current:SpeechDnaValue,suggestion:SpeechProfile):SpeechDnaValue{
  const next={...current};
  const extras=new Set(['signature_phrases','banned_phrases','punctuation_habit','note']);
  for(const [key,value] of Object.entries(suggestion.speech_dna)){
    if(!extras.has(key)&&typeof value==='string')next[key]=value;
  }
  return next;
}
