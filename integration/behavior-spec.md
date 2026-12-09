# App Store behavior

| ID | Given | When | Then | Evidence |
| --- | --- | --- | --- | --- |
| STORE-001 | An official pinned repository commit and an authenticated owner | The owner selects Install and approves the candidate in Web | The store stages the declared files from the fixed Git commit, Chrona presents the candidate permissions, and the approved app activates without restarting Chrona | `store.browser-test.ts` |
| STORE-002 | Git cannot fetch the pinned commit | The owner selects Install | No candidate or approval is created. The page reports the failure and the same offer remains available for a retry | `store.browser-test.ts` |
| STORE-003 | The kernel recorded a submission failure before creating a candidate receipt | The owner returns to the catalog | The page shows the original failure and offers no second submission for that commit | `store.browser-test.ts` |
