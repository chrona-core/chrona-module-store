export const buildConfig = {
  "steps": [
    {
      "type": "bun",
      "target": "linux-x64",
      "toolchain": "1.4.5",
      "entry": "index.ts",
      "inputs": [
        "bun.lock",
        "index.ts",
        "package.json",
        "src/access.ts",
        "src/catalog.ts",
        "src/github.ts",
        "src/repository.ts",
        "src/submissions.ts",
        "src/updates.ts"
      ],
      "outputs": ["index.ts"]
    },
    {
      "type": "page",
      "target": "browser",
      "toolchain": "1.4.5",
      "entry": "src/App.tsx",
      "inputs": [
        "bun.lock",
        "package.json",
        "src/App.tsx",
        "src/KernelUpdate.tsx",
        "src/icons.ts",
        "src/store.css"
      ],
      "outputs": [
        "dist/page.js",
        "dist/page.css"
      ],
      "styles": ["src/store.css"],
      "sha256": "39f8f76b7eeb6e0237117c8af563b48ed3dab648546980a467b249186416d5a8"
    }
  ],
  "assets": [
    {
      "path": "LICENSE",
      "sha256": "ec698798d97e2fdf85077e23eca23ec4ab31f3c205d7d84ffb8b686a4b4069e7"
    },
    {
      "path": "catalog.json",
      "sha256": "420f6b6270a620fddea474ea7c4be85718ea83ce217b522abbae7e0bb23fc74c"
    }
  ]
};
