# Daily post JSON repair

Goal: restore daily post generation for four reported characters without bypassing content review or publishing duplicates.

Production safe traces show all four failed on call2, the reviewer stage, and cached invalid_json as a terminal semantic decision. The reviewer allows1000tokens while the configured DeepSeek model enables reasoning.

1. Reproduce reviewer JSON failure with synthetic public content using the normal configured client; count requests under the existing model budget.
2. Test request-scoped non-reasoning JSON calls at the common LLM client boundary, using the actual leased provider endpoint. Keep model routing, provider quota/cancellation and global chat configuration. Remove the now-redundant collection client copy, keeping shared transport ownership intact.
3. Classify invalid_json as a retryable technical failure. Ignore legacy cached invalid_json decisions while preserving genuine declines and invalid-content decisions. Add regression covering the existing failed daily source and successful retry without duplicates.
4. Run quality engine, role routing, public writing, daily/world collection and provider adapter regressions. Obtain independent review; deploy only changed backend files with hash guards, health checks and backups. Verify real model generation and the four failed sources, then report actual outcomes.

Completed2026-11-17. Actual-public-context reproduction confirmed writer2400token JSONvalid, reviewer1000token responseempty/invalid_json; identical context with reasoningdisabled returnedaccepted. OfficialDeepSeek JSON payload now disables reasoning without mutating globalconfig or copying the shared transport. Otherproviders and streaming retain their settings. Legacy parsefailures retry; the first genuine terminal result replaces only the legacy technical cache row.

Validation:142related backend tests passed. Independent reviewer60tests passed, no outstanding findings. Deploymentlife-json-20261117-155040 health/hash/integrity checks passed, coredata counts unchanged.

Live retryjob8f53118488444f56af62f34c4ea01792 completed with4drafts and no errors. All4reported roles' daily runs aredone; all4queue entries subsequently reachedpublished through the normal publisher. Modelbudget123/300, searchbudget30/30 preserved. Evidence:.tmp/life-json-release/verification.json. No frontend/APK change.
