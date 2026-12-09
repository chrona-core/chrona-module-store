# Chrona App Store

Store reads `catalog.json` from its module. Each entry names an official GitHub repository and the exact commit to install. The catalog opens without contacting GitHub. Entries whose current public source is incompatible can still show installed status and a reason why a fresh install is unavailable.

On install, Store fetches the pinned commit via Git and stages the tracked files listed in `chrona-material.json`. Include the build outputs in that commit when the module needs them. Store passes the staged material digest to `modules.submit`. The kernel validates the material and applies its existing approval and activation rules. On refresh the page reads the original candidate receipt, or checks the original submission if no receipt was created.

Build with `bun run build` from an Author workspace with the shared Web SDK, or from this sibling checkout. Git must be available to the Chrona host when installing from the catalog.

With Web and Store built and the sibling dependencies installed, run the browser test from this directory:

```sh
CHRONA_TEST_CHROME=/path/to/chrome bun --bun ../chrona-module-web/node_modules/playwright/cli.js test
```
