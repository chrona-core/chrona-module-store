# Chrona App Store

Open **Apps → My apps** to see installed apps, launch their pages, and manage updates and Git source. Open **Apps → App Store** to browse the official catalog or install from a GitHub URL. Existing `/p/store/main` bookmarks and pinned shortcuts open the standalone catalog.

When a named package catalog is configured, Store lists the packages selected by Chrona. The source name and archive SHA-256 identify the selected package. Chrona downloads and verifies the archive before installation. Updates require approval. If the catalog or archive is unavailable, Store reports the failure and keeps the installed version.

Without a configured catalog, Store reads `catalog.json` from its module. Each entry names an official GitHub repository and the exact commit to install. The catalog opens without contacting GitHub. A pin that lacks `module.config.ts` is marked unavailable until a compatible commit is published. A host-provided or bundled runtime package can still be installed through normal approval. It has no Git workspace. When updating a pin, verify its declarations and remove the unavailability notice.

Antigravity installs and checks for updates from its public repository without a GitHub token. Running it still requires a signed-in local Antigravity CLI.

Store verifies outstanding update receipts after its own upgrade. If activation failed after approval, check for updates and request a fresh approval. An unresolved receipt can only be verified.

If an update fails, open **Details** to distinguish a submission error, a build or validation failure before approval, or an unsuccessful approval. The installed version stays active. Check for updates again when a corrected commit is available.

Store fetches the pinned commit and its history into a temporary bare repository and submits the full commit ID. Chrona retains it in the application's canonical Git workspace, builds its declared runtime files, and applies the existing approval and activation rules. The catalog preserves the original approval and submission identifiers. When recovering a lost reply, use the precise Chrona receipt ID or the admission ID and request key shown in Store. Those identifiers also survive a Store self-update. If Store restarts before dispatching a saved request, use the same Install or Update action to resume with the original key.

**Update all** checks installed apps across filters and shows the selected commits and skipped apps before you confirm. Store requests each eligible update in order. Approvals remain separate. Apps that require a prerequisite or lack a safe individual update path are skipped. Update all cannot switch a coordinated group. If a receipt is uncertain, check the app details before retrying. Kernel updates use their own confirmation.

For coordinated updates, the owner can pass `prepare: {}` to `store.update` for Web, then `prepare: {web: "<approved Web hash>"}` for each Git page. Keep the checked `moduleId`, `activeHash` and `commit`. Approval alone leaves the current versions running. Use the approved `submission.hash` values in the configuration for one complete generation. Review the plan and use the existing `chrona config build` and `chrona config switch` workflow for maintenance.

**Check updates** checks up to eight apps at once, starting another as each finishes. Local apps without an upstream skip network access. Store uses `git ls-remote` for the verified catalog branch or configured upstream and fetches only when the tip differs from both the installed commit and the retained Store ref. Regular checks reuse known GitHub visibility without a REST request. A GitHub label without a visibility badge means visibility is unknown. The check compares commits and examines the working tree. A clean workspace that can follow the checked branch can offer an update. The update dialog shows up to 20 commit messages. Store rechecks the exact head and active hash when the owner requests the update. Chrona builds the selected commit and requires owner approval before switching the installed version. The editable branch and local files stay in place.

Chrona verifies an official upstream from the host's exact `.git-sources.json` record. Store can also verify a source from its own exact Git submission and approved version. Store identifies these sources separately in the workspace details. When it first opens a verified workspace, Store sets up the ordinary `upstream` remote if one is missing. It reports a different existing remote and preserves its settings. Checks use the verified URL and branch or the catalog's official branch for an unverified app. An official catalog entry can register `historyMigration: { from, to }` for a repository history rewrite. Store offers the pinned update when both the active source and clean workspace HEAD equal `from` and the pin is `to` or its descendant. Approval and successful activation allow subsequent fast-forward updates even if the clean checkout still points at `from`.

A standalone package can be exported. Opening a Git workspace requires an installed version with a recorded source commit.

The app details compare the installed commit with the checked official commit, list changed files with bounded text previews, and export the exact installed material to a new private directory on the Chrona host. **Open Git workspace** shows the canonical path and commit IDs. For dirty or diverged source, share those values with an Agent in your existing conversation. The Agent can inspect `git status` and `git log`, preserve local work, merge the selected official commit, and submit the reviewed commit through Chrona. See the [SDK Git contract](../Chrona/packages/app-sdk/build-contract.md#git-source-and-installation).

For a GitHub URL install, preview the default branch and full commit, then request installation. For private GitHub repos and uploads, configure **GitHub access token** in Store settings. Its access must cover the repository and requested operation. For a local app, **Publish to GitHub** previews the approved commit and its tracked files, defaults the new repository to private, and binds `origin` after the push. The repository receives that commit and its Git history. For an app with a GitHub remote, **Push to GitHub** appears when its clean, approved workspace commit can fast-forward the checked branch.

**My apps** lists installed apps and offers Uninstall even when the software source is unavailable. Uninstalling removes the app from the active generation and keeps its data. If the pinned release is still installable, the app can be installed again from the catalog.

Use `chrona package prepare . --cache ../cache`, then `chrona package build . ../release/store --cache ../cache --web-sdk ../release/web/sdk/build-page.js`. Run `bun run typecheck` in the source workspace with the SDK declarations available.

Official modules own the display fields in `moduleConfig.metadata`. From a sibling checkout of Store and the catalog modules, run `bun scripts/sync-meta.ts --write` to update the bundled catalog, or `bun scripts/sync-meta.ts` to check it. The script also verifies that each official icon has the same Lucide mapping in Store and Web. Release pins and installation conditions stay in `catalog.json`.

Before releasing Store, build Web and Store and run the browser test from this directory with the sibling dependencies installed. The self-update case submits from the previous active Store, retains its awaiting-approval receipt, approves the candidate, and verifies that both My apps and App Store show the updated Store after activation.

```sh
CHRONA_TEST_CHROME=/path/to/chrome bun --bun ../chrona-module-web/node_modules/playwright/cli.js test
```
