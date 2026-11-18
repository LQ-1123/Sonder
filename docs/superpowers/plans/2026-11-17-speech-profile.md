# Persona-based speech dimension suggestions

Goal: let the role workshop infer its configured speech dimensions from public biography, personality, work and interests; keep every result editable and explicitly adopted/saved.

1. Add an admin speech_profile module. Read enabled dimension enums from the same DNA lexicon as the editor. Send only whitelisted public persona fields and currently selected dimension values. Require all configured dimensions to have valid enabled values; return a short Chinese summary and per-dimension rationale, without generating private facts or optional catchphrases.
2. Add a draft suggest-speech endpoint with bounded requests, normal model budgets and revision/deletion checks. Inference never persists/activates or changes voices. Validate the lexicon again after the model finishes to catch concurrent option edits.
3. Add a one-click profile button in workshop step3, compact suggestion preview, apply/discard actions and clear failure messages. Applying merges only dimension keys, preserving operator-written phrases, bans, notes and voice selection. Subsequent editor changes remain possible; normal save persists the chosen settings.
4. Tests: public input isolation/unsaved profile context, complete/valid enums, malformed or disabled values, concurrent draft/lexicon changes, no writes, budget/errors, UI application and preserved optional fields. Run related backend/frontend suites and a synthetic browser flow; independently review. Deploy scoped backend/admin assets, verify health/auth/hashes and a tiny configured-model public-profile inference. No APK change.

Completed2026-11-18. Step3hasLLM按人设侧写说话维度,13dimensioncurrent/suggested/reasons preview,explicitapply/discardandmanualsave. Backendusesonlypublicpersonaandvalidcurrentenums,4500tokenboundedmodelrequest,liveenabledoptionvalidationanddraft/lexiconfences. Noautomaticpersistorvoicechanges. Applyingpreservesoperatorphrases/bans/punctuation/notes,thenordinaryeditorremainsusable.

Validation:186relatedbackendtestsand237frontendtestspassed,typecheck/buildpassed.Independent44backend+2frontendtestspassed,noscopedfindings. Realconfiguredmodelwasprobedwithanentirelysyntheticcuratorprofileonly,returning13validdimensionsand13reasons; productionroleprofileprobewasrejectedbyautomaticreviewandwasnotexecuted. Localbrowsergeneratedsuggestionwithoutsave,applied,changedverbositytomedium,andsaved;optionalextras/voicepreservedandautomaticinitialschedulecontinuestowork. Screenshot:.tmp/speech-profile-verified.png.

Deployment:speech-profile-20261118-001254. Newadminspeech_profilemodule,personasAPIandfreshstaticadminonly. Corecounts19roles/25drafts/5friends/14messagesunchanged;health/integritypassed. Publicationevidence:.tmp/speech-profile-release/result.json. NoAPKrequired.

Publicverification:health200/ok,unauthenticatedsuggest-speech403,chunk912.7957e693a14ce60a.jsmatcheslocalbuildhash. AdditionalSSHmodule-readbackcouldnotcompletebecauseSSHbannerconnectionsclosedafterdeployment;thedeploymentitselfcompletedsourcehash/integrity/healthgates. Publicverificationevidence:.tmp/speech-profile-release/public-verification.json.
