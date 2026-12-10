# Chrona App Store

Open **Apps → My apps** to see installed apps, launch their pages, and manage updates and Git source. Open **Apps → App Store** to browse the official catalog or install from a GitHub URL. Existing `/p/store/main` bookmarks and pinned shortcuts open the standalone catalog.

Store reads `catalog.json` from its module. Each entry names an official GitHub repository and the exact commit to install. The catalog opens without contacting GitHub. Entries whose current public source is incompatible can still show installed status and a reason why a fresh install is unavailable.

Private entries are listed offline. To install or check updates for Antigravity, open **App Store → Settings**, find `store_github_read` under **Credentials**, and save the token in the `pat` field. Use a GitHub fine-grained token restricted to `chrona-core/chrona-module-antigravity` with read-only Contents permission. Store sends it only to the catalog's exact HTTPS repository during Git fetches.

Store fetches the pinned commit and its history into a temporary bare repository and submits the full commit ID. Chrona retains it in the application's canonical Git workspace, builds its declared runtime files, and applies the existing approval and activation rules. The catalog preserves the original approval and submission identifiers. When recovering a lost reply, use the precise Chrona receipt ID or the admission ID and request key shown in Store. Those identifiers also survive a Store self-update. If Store restarts before dispatching a saved request, use the same Install or Update action to resume with the original key.

**Check updates** fetches each app's verified catalog branch or configured HTTPS upstream into a Store-owned ref. The check compares commits and examines the working tree. A clean workspace that can follow the checked branch can offer an update. The update dialog shows up to 20 commit messages. Store rechecks the exact head and active hash when the owner requests the update. Chrona builds the selected commit and requires owner approval before switching the installed version. The editable branch and local files stay in place.

Chrona verifies an official upstream from the host's exact `.git-sources.json` record. Store can also verify a source from its own exact Git submission and approved version. Store identifies these sources separately in the workspace details. When it first opens a verified workspace, Store sets up the ordinary `upstream` remote if one is missing. It reports a different existing remote and preserves its settings. Checks use the verified URL and branch or the catalog's official branch for an unverified app.

For an earlier material install, Store can ask Chrona to validate a historical Git seed when prior Store data identifies an exact matching version. A preinstalled Store can also look for its exact retained source in the most recent 32 commits of the official branch. Chrona validates the match before associating the material install with that commit. When no match is found, Chrona opens a local Git baseline from retained source. Store reports missing retained source and keeps the **No matching official release** label when it cannot verify the origin. Opening the workspace preserves the active hash, data, and receipts.

The app details compare the installed commit with the checked official commit, list changed files with bounded text previews, and export the exact installed material to a new private directory on the Chrona host. **Open Git workspace** shows the canonical path and commit IDs. For dirty or diverged source, share those values with an Agent in your existing conversation. The Agent can inspect `git status` and `git log`, preserve local work, merge the selected official commit, and submit the reviewed commit through Chrona. See the [SDK Git contract](../Chrona/packages/app-sdk/build-contract.md#git-source-and-installation).

For a GitHub URL install, preview the default branch and full commit, then request installation. For private GitHub repos and uploads, configure **GitHub access token** in Store settings. Its access must cover the repository and requested operation. For a local app, **Publish to GitHub** previews the approved commit and its tracked files, defaults the new repository to private, and binds `origin` after the push. The repository receives that commit and its Git history. For an app with a GitHub remote, **Push to GitHub** appears when its clean, approved workspace commit can fast-forward the checked branch.

Installed apps have an Uninstall action. Chrona requests standard removal approval and backs up the app and its data before an approved deletion. If the pinned release is still installable, the app can be installed again from the catalog.

Build with `bun run build` from an Author workspace with the shared Web SDK, or from this sibling checkout. Run Store on a Chrona host that supports `modules.submit` with `intent.requireApproval`, and a Web release that supports `apps.home`.

Official modules own the display fields in their root `meta.json`. From a sibling checkout of Store and the catalog modules, run `bun scripts/sync-meta.ts --write` to update the bundled catalog, or `bun scripts/sync-meta.ts` to check it. The script also verifies that each official icon has the same Lucide mapping in Store and Web. Release pins and installation conditions stay in `catalog.json`.

Before releasing Store, build Web and Store and run the browser test from this directory with the sibling dependencies installed. The self-update case submits from the previous active Store, retains its awaiting-approval receipt, approves the candidate, and verifies that both My apps and App Store show the updated Store after activation.

```sh
CHRONA_TEST_CHROME=/path/to/chrome bun --bun ../chrona-module-web/node_modules/playwright/cli.js test
```
