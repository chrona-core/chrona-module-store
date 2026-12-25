import { defineModule } from "chrona";
import { z } from "zod";

const metadata = {
  schema: 1,
  title: "App Store",
  titleZh: "应用商店",
  description: "浏览 Chrona 官方应用目录并申请安装。",
  descriptionEn: "Browse the official Chrona catalog and request installations.",
  category: "Core",
  categoryZh: "核心组件",
  icon: "store"
} as const;

export default defineModule({
  name: "store",
  version: "0.1.0",
  description: "Browse the official Chrona application catalog and request installation.",

  dependencies: {
    "web.pages": { version: "^1.0.0" },
    "kernel.update": { version: "^1.0.0" },
    "kernel.modules": { version: "^1.0.0" },
    "author.workspace": { version: "^1.0.0", optional: true, feature: "Build Git releases", uses: ["author.build"] },
  },

  runtime: { keepAlive: true },

  permissions: {
    admin: true,
    uses: [
      "timers.set",
      "modules.compatibility",
      "settings.kernel-update",
      "modules.list",
      "modules.submit",
      "modules.receipt",
      "modules.enable",
      "modules.remove",
      "modules.admit",
      "modules.source",
      "secrets.get",
    ],
  },

  data: { schema: 1, storage: { submissions: { kind: "sqlite" }, workspace: { kind: "tree", area: "content" } } },

  secrets: {
    store_github_read: { title: "GitHub private repository access", fields: { pat: { label: "Read-only GitHub token" } } },
    store_github: { title: "GitHub install and publish access", fields: { pat: { label: "GitHub token" } } },
  },

  tools: {
    "kernel-update": {
      agent: "never",
      description: "Review and confirm the checked Chrona kernel build",
      input: z.strictObject({ action: z.enum(["status", "check", "download", "apply", "cancel"]), digest: z.string().optional() }),
      output: z.looseObject({}),
    },
    settings: {
      agent: "never",
      description: "Configure GitHub credentials",
      input: z.strictObject({ action: z.enum(["read", "save"]).optional(), input: z.strictObject({}).optional() }),
      output: z.looseObject({}),
    },
    "preview-github": {
      agent: "never",
      description: "Inspect the exact default GitHub commit and module",
      readOnly: true,
      input: z.strictObject({ url: z.string() }),
      output: z.looseObject({}),
    },
    "install-github": {
      agent: "never",
      description: "Submit the confirmed GitHub commit for installation",
      input: z.strictObject({ url: z.string(), commit: z.string() }),
      output: z.looseObject({}),
    },
    "preview-publish": {
      agent: "never",
      description: "Preview the approved local source commit and files",
      readOnly: true,
      input: z.strictObject({ name: z.string(), moduleId: z.string(), activeHash: z.string() }),
      output: z.looseObject({}),
    },
    publish: {
      agent: "never",
      description: "Push the approved commit to a new or configured GitHub repository",
      input: z.strictObject({
        name: z.string(),
        moduleId: z.string(),
        activeHash: z.string(),
        commit: z.string(),
        repositoryName: z.string().optional(),
        private: z.boolean().optional(),
        url: z.string().optional(),
        branch: z.string().optional(),
        before: z.string().optional(),
      }),
      output: z.looseObject({}),
    },
    catalog: {
      agent: "never",
      description: "Read the official catalog or installed applications. Set baseOnly to skip submission and update status lookups.",
      readOnly: true,
      input: z.strictObject({
        library: z.boolean().optional(),
        official: z.boolean().optional(),
        baseOnly: z.boolean().optional(),
      }),
      output: z.looseObject({ items: z.array(z.looseObject({})) }),
    },
    "install-selected": {
      agent: "never",
      description: "Queue confirmed optional apps for background installation",
      idempotent: true,
      input: z.strictObject({ items: z.array(z.strictObject({ name: z.string(), commit: z.string() })) }),
      output: z.looseObject({ accepted: z.boolean() }),
    },
    install: {
      agent: "never",
      description: "Submit a selected official repository commit for Chrona's installation checks and approval.",
      idempotent: true,
      input: z.strictObject({ name: z.string(), commit: z.string(), retryReceiptId: z.string().optional() }),
      output: z.looseObject({ item: z.looseObject({}) }),
    },
    uninstall: {
      agent: "never",
      description: "Uninstall an application and keep its data.",
      input: z.strictObject({ moduleId: z.string() }),
      output: z.looseObject({ moduleId: z.string() }),
    },
    "check-update": {
      agent: "never",
      description: "Fetch the official Git branch and inspect the installed commit and workspace for one app.",
      input: z.strictObject({ name: z.string() }),
      output: z.looseObject({}),
    },
    update: {
      agent: "never",
      description: "Submit an official update against a verified installed baseline.",
      input: z.strictObject({
        name: z.string(),
        commit: z.string(),
        moduleId: z.string(),
        activeHash: z.string(),
        prepare: z.strictObject({ web: z.string().optional() }).describe("Approve material without activation. For pages set web to the approved target Web hash.").optional(),
        retryReceiptId: z.string().optional(),
      }),
      output: z.looseObject({}),
    },
    "update-notes": {
      agent: "never",
      description: "Read the Git commit messages between the installed version and the checked official update.",
      idempotent: true,
      input: z.strictObject({ name: z.string(), commit: z.string(), moduleId: z.string(), activeHash: z.string() }),
      output: z.looseObject({}),
    },
    compare: {
      agent: "never",
      description: "Compare the installed source commit with the checked official commit in the app Git workspace.",
      input: z.strictObject({ name: z.string(), commit: z.string(), moduleId: z.string(), activeHash: z.string() }),
      output: z.looseObject({}),
    },
    workspace: {
      agent: "never",
      description: "Open an installed application's canonical Git workspace at the selected active version.",
      input: z.strictObject({ name: z.string(), moduleId: z.string(), activeHash: z.string() }),
      output: z.looseObject({}),
    },
    export: {
      agent: "never",
      description: "Export the exact installed material into a new private host directory.",
      input: z.strictObject({ name: z.string(), moduleId: z.string(), activeHash: z.string() }),
      output: z.looseObject({}),
    },
  },

  page: {
    entry: "src/App.tsx",
    styles: ["src/store.css"],
    title: metadata.title,
    localizations: { "zh-CN": { title: metadata.titleZh, description: metadata.description } },
    layout: "document",
    tools: [
      "install-selected",
      "kernel-update",
      "catalog",
      "install",
      "uninstall",
      "check-update",
      "update",
      "update-notes",
      "compare",
      "export",
      "workspace",
      "preview-github",
      "install-github",
      "preview-publish",
      "publish",
    ],
    registrations: {
      main: {
        description: metadata.descriptionEn,
        icon: metadata.icon,
        match: { slot: "apps.tab" },
        props: { showAppStatus: true },
      },
      library: {
        title: "My apps",
        localizations: { "zh-CN": { title: "我的应用" } },
        match: { slot: "apps.home" },
        props: { library: true, showAppStatus: true },
      },
    },
  },

  build: {
    assets: [
      "LICENSE",
      "catalog.json",
    ],
  },

  metadata,
});
