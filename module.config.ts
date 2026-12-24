export const moduleConfig = {
  "manifestVersion": 1,
  "version": "0.1.0",
  "requires": {
    "kernel.lifecycle": "^1.1.0",
    "web.pages": "^1.0.0",
    "kernel.update": "^1.0.0",
    "kernel.modules": "^1.0.0"
  },
  "name": "store",
  "description": "Browse the official Chrona application catalog and request installation.",
  "entry": "index.ts",
  "register": true,
  "registrationKeys": {
    "web.page-set": [
      "main",
      "library"
    ]
  },
  "keepAlive": true,
  "content": true,
  "admin": true,
  "uses": [
    "timers.set",
    "modules.compatibility",
    "web.page-set",
    "settings.kernel-update",
    "modules.list",
    "modules.submit",
    "modules.receipt",
    "modules.enable",
    "modules.remove",
    "modules.admit",
    "modules.source",
    "secrets.get"
  ],
  "secrets": [
    {
      "name": "store_github_read",
      "label": "GitHub private repository access",
      "fields": [
        {
          "name": "pat",
          "label": "Read-only GitHub token"
        }
      ]
    },
    {
      "name": "store_github",
      "label": "GitHub install and publish access",
      "fields": [
        {
          "name": "pat",
          "label": "GitHub token"
        }
      ]
    }
  ],
  "data": {
    "schema": 1
  },
  "tools": [
    {
      "name": "kernel-update",
      "description": "Review and confirm the checked Chrona kernel build",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "status",
              "check",
              "download",
              "apply",
              "cancel"
            ]
          },
          "digest": {
            "type": "string"
          }
        },
        "required": [
          "action"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "settings",
      "description": "Configure GitHub credentials",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "read",
              "save"
            ]
          },
          "input": {
            "type": "object",
            "properties": {}
          }
        }
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "preview-github",
      "description": "Inspect the exact default GitHub commit and module",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "url": {
            "type": "string"
          }
        },
        "required": [
          "url"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "install-github",
      "description": "Submit the confirmed GitHub commit for installation",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "url": {
            "type": "string"
          },
          "commit": {
            "type": "string"
          }
        },
        "required": [
          "url",
          "commit"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "preview-publish",
      "description": "Preview the approved local source commit and files",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "moduleId": {
            "type": "string"
          },
          "activeHash": {
            "type": "string"
          }
        },
        "required": [
          "name",
          "moduleId",
          "activeHash"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "publish",
      "description": "Push the approved commit to a new or configured GitHub repository",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "moduleId": {
            "type": "string"
          },
          "activeHash": {
            "type": "string"
          },
          "commit": {
            "type": "string"
          },
          "repositoryName": {
            "type": "string"
          },
          "private": {
            "type": "boolean"
          },
          "url": {
            "type": "string"
          },
          "branch": {
            "type": "string"
          },
          "before": {
            "type": "string"
          }
        },
        "required": [
          "name",
          "moduleId",
          "activeHash",
          "commit"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "catalog",
      "description": "Read the official catalog or installed applications. Set baseOnly to skip submission and update status lookups.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "library": {
            "type": "boolean"
          },
          "official": {
            "type": "boolean"
          },
          "baseOnly": {
            "type": "boolean"
          }
        }
      },
      "output": {
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "type": "object"
            }
          }
        },
        "required": [
          "items"
        ]
      }
    },
    {
      "name": "install-selected",
      "description": "Queue confirmed optional apps for background installation",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "name": {
                  "type": "string"
                },
                "commit": {
                  "type": "string"
                }
              },
              "required": [
                "name",
                "commit"
              ],
              "additionalProperties": false
            }
          }
        },
        "required": [
          "items"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "accepted": {
            "type": "boolean"
          }
        },
        "required": [
          "accepted"
        ]
      }
    },
    {
      "name": "install",
      "description": "Submit a selected official repository commit for Chrona's installation checks and approval.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "commit": {
            "type": "string"
          },
          "retryReceiptId": {
            "type": "string"
          }
        },
        "required": [
          "name",
          "commit"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "item": {
            "type": "object"
          }
        },
        "required": [
          "item"
        ]
      }
    },
    {
      "name": "uninstall",
      "description": "Uninstall an application and keep its data.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "moduleId": {
            "type": "string"
          }
        },
        "required": [
          "moduleId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "moduleId": {
            "type": "string"
          }
        },
        "required": [
          "moduleId"
        ]
      }
    },
    {
      "name": "check-update",
      "description": "Fetch the official Git branch and inspect the installed commit and workspace for one app.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          }
        },
        "required": [
          "name"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "update",
      "description": "Submit an official update against a verified installed baseline.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "commit": {
            "type": "string"
          },
          "moduleId": {
            "type": "string"
          },
          "activeHash": {
            "type": "string"
          },
          "prepare": {
            "type": "object",
            "description": "Approve material without activation. For pages set web to the approved target Web hash.",
            "properties": { "web": { "type": "string" } },
            "additionalProperties": false
          },
          "retryReceiptId": {
            "type": "string"
          }
        },
        "required": [
          "name",
          "commit",
          "moduleId",
          "activeHash"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "update-notes",
      "description": "Read the Git commit messages between the installed version and the checked official update.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "commit": {
            "type": "string"
          },
          "moduleId": {
            "type": "string"
          },
          "activeHash": {
            "type": "string"
          }
        },
        "required": [
          "name",
          "commit",
          "moduleId",
          "activeHash"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "compare",
      "description": "Compare the installed source commit with the checked official commit in the app Git workspace.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "commit": {
            "type": "string"
          },
          "moduleId": {
            "type": "string"
          },
          "activeHash": {
            "type": "string"
          }
        },
        "required": [
          "name",
          "commit",
          "moduleId",
          "activeHash"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "workspace",
      "description": "Open an installed application's canonical Git workspace at the selected active version.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "moduleId": {
            "type": "string"
          },
          "activeHash": {
            "type": "string"
          }
        },
        "required": [
          "name",
          "moduleId",
          "activeHash"
        ]
      },
      "output": {
        "type": "object"
      }
    },
    {
      "name": "export",
      "description": "Export the exact installed material into a new private host directory.",
      "visibility": [
        "owner"
      ],
      "agentCallable": false,
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "moduleId": {
            "type": "string"
          },
          "activeHash": {
            "type": "string"
          }
        },
        "required": [
          "name",
          "moduleId",
          "activeHash"
        ]
      },
      "output": {
        "type": "object"
      }
    }
  ],
  "metadata": {
    "schema": 1,
    "title": "App Store",
    "titleZh": "应用商店",
    "description": "浏览 Chrona 官方应用目录并申请安装。",
    "descriptionEn": "Browse the official Chrona catalog and request installations.",
    "category": "Core",
    "categoryZh": "核心组件",
    "icon": "store"
  }
};
