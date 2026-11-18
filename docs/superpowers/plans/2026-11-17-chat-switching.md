# Concurrent conversations repair

Goal: switching from a waiting AI conversation to another must allow both messages to complete in their own threads.

Diagnosis: ChatAdmission currently rejects every overlapping turn for the same user, regardless of friend. Thread reconciliation can also mark an active optimistic send failed; send cleanup is not in finally, and the send API discards the successful receipt if the following thread refresh fails.

1. Add failing tests for two friends sharing one user, same-thread exclusion, bounded per-user/global capacity and cancellation cleanup. Extend admission with a conversation identity and a bounded per-user cap; carry the real friend ID through text/voice/image/call/wake/audio paths.
2. Add frontend regressions for active sends surviving thread reconciliation, correct per-thread pending cleanup and receipt recovery when GET fails. Keep request ownership outside the mounted chat pane; always release pending IDs in finally.
3. Run targeted backend/frontend suites and a synthetic browser scenario: send A, switch to B before A replies, send B, visit both and verify distinct replies and no duplicate messages. Obtain independent review.
4. Build/deploy the scoped backend and web patch. Since Android bundles the client assets, build signed4.6.3/463 with the same certificate and publish it through the existing update system. Verify public hashes, health and downloadable APK metadata; preserve prior hotfixes and live account data.

Completed2026-11-17. Per-user/friend admission permits bounded independent threads (default3) while rejecting overlapping same-thread work. Legacy unscoped gates keep their exclusive behavior. Foreground thread identity is carried through text/voice/image/wake/audio/sleep paths; normal owner checks and global provider limits remain. Client text requests retain their own pendingIDs, reconcile active sends safely and preserve POST receipts even when a following GET fails.

Validation:81related backend tests and233frontend tests passed; production build and signed Android assemble succeeded. Independent review36backend/11frontend tests passed. Actual browser with AppProvider/navigation and synthetic delayed replies verified: Ablocked, Bcompleted whileAwaited, Abackgroundcomplete/unread1, Bcurrent/unread0, returnedA retainedreply. Screenshot:.tmp/chat-switch-verified.png.

Deployment:chat-switch-20261117-162613; coredata counts unchanged and integrityok. Android4.6.3/463 publishednonforce with originalcertificate.144APKassetsverified, downloadSHA256a3ee19fce24fe9d394a2bea23694f4f1454404289b2e09b60c55fe0109f9e3bd. Publicwebsitechunk8702.1dc227bec2e6c766.js, backendhashes, publichealth, downloadedAPK and isolatedserveradmission verified. Evidence:.tmp/chat-switch-release/.
