import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listTrackedFiles } from "./collect-diff.mjs";

const SECRET_READ_PATTERNS = [
  "**/.env",
  "**/.env.*",
  "**/*auth*.json",
  "**/*auth*.jsonc",
  "**/.npmrc",
  "**/.netrc",
  "**/.git-credentials",
  "**/id_*",
  "**/*.pem",
  "**/*.key",
  "**/.ssh/**",
  "**/.aws/**",
];

/**
 * @param {string} relativePath
 * @returns {boolean}
 */
export function isSensitivePath(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  if (
    segments.some((segment) =>
      [".git", ".github", ".opencode", "node_modules", ".ssh", ".aws"].includes(
        segment,
      ),
    )
  ) {
    return true;
  }
  const lower = normalized.toLowerCase();
  const base = segments.at(-1) ?? "";
  const lowerBase = base.toLowerCase();
  if (
    [
      "opencode.json",
      "opencode.jsonc",
      "agents.md",
      "claude.md",
      ".npmrc",
      ".netrc",
      ".git-credentials",
    ].includes(lowerBase)
  ) {
    return true;
  }
  if (
    lowerBase.startsWith("id_") ||
    lowerBase.endsWith(".pem") ||
    lowerBase.endsWith(".key")
  )
    return true;
  if (
    lowerBase.includes("auth") &&
    (lowerBase.endsWith(".json") || lowerBase.endsWith(".jsonc"))
  )
    return true;
  if (lowerBase.startsWith(".env") && lowerBase !== ".env.example") return true;
  if (lowerBase === ".env.example") return false;
  if (lower.includes("/.env") || lower.startsWith(".env")) return true;
  return false;
}

/**
 * Copy tracked files from a checkout into a sanitized directory.
 * @param {{source: string, destination: string}} options
 * @returns {{copied: number, skipped: number}}
 */
export function sanitizeWorkspace(options) {
  const { source, destination } = options;
  fs.mkdirSync(destination, { recursive: true });
  const files = listTrackedFiles(source);
  let copied = 0;
  let skipped = 0;

  for (const relative of files) {
    if (isSensitivePath(relative)) {
      skipped += 1;
      continue;
    }
    const from = path.join(source, relative);
    let stat;
    try {
      stat = fs.lstatSync(from);
    } catch {
      skipped += 1;
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      skipped += 1;
      continue;
    }
    const to = path.join(destination, relative);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    fs.chmodSync(to, stat.mode & 0o777);
    copied += 1;
  }

  return { copied, skipped };
}

/** Where the reviewer sees its files, inside the bubblewrap sandbox. */
export const INSIDE = {
  workspace: "/workspace",
  home: "/home/reviewer",
  opencode: "/opt/opencode",
};

/**
 * Build the inline OpenCode config. Project config is disabled separately.
 * @param {{workspace: string, model: string, codeMode?: boolean}} options
 * @returns {string}
 */
export function buildOpenCodeConfig(options) {
  const workspace = path.resolve(options.workspace);
  const workspaceEntries = [workspace, `${workspace}/*`];
  /** @type {Array<{action: string, resource: string, effect: string}>} */
  const permissions = [{ action: "*", resource: "*", effect: "deny" }];

  for (const resource of workspaceEntries) {
    permissions.push({
      action: "external_directory",
      resource,
      effect: "allow",
    });
  }
  for (const resource of workspaceEntries) {
    permissions.push({ action: "read", resource, effect: "allow" });
  }
  // Only the sanitized copy is mounted, so search cannot reach the runner.
  for (const action of ["glob", "grep", "websearch"]) {
    permissions.push({ action, resource: "*", effect: "allow" });
  }
  permissions.push({
    action: "webfetch",
    resource: "https://*",
    effect: "allow",
  });
  if (options.codeMode) {
    permissions.push({ action: "execute", resource: "*", effect: "allow" });
    permissions.push({ action: "shell", resource: "rg *", effect: "allow" });
  }
  for (const pattern of SECRET_READ_PATTERNS) {
    permissions.push({ action: "read", resource: pattern, effect: "deny" });
  }
  permissions.push({
    action: "read",
    resource: "**/.env.example",
    effect: "allow",
  });
  for (const action of [
    ...(options.codeMode ? [] : ["shell", "execute"]),
    "edit",
    "subagent",
    "question",
    "skill",
    "browser",
  ]) {
    permissions.push({ action, resource: "*", effect: "deny" });
  }

  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    model: options.model,
    default_agent: "pr-reviewer",
    update: "disable",
    instructions: [],
    plugins: [],
    permissions,
    // Exa's hosted search needs no key. The OpenCode Console provider needs a
    // Console login, which a Go API key is not.
    websearch: { provider: "exa" },
    ...(options.codeMode ? { experimental: { full_codemode: true } } : {}),
    agents: {
      "pr-reviewer": {
        description: "Read-only pull request reviewer",
        mode: "primary",
        prompt:
          "You are a code review agent. Follow the user message. Return only the requested JSON.",
      },
    },
  });
}

/**
 * Create an isolated working tree and config for one review. The root sits in
 * RUNNER_TEMP, which the runner empties before every job, so even a review
 * killed outright leaves nothing behind for long.
 * @param {{workspace: string, model: string, codeMode?: boolean}} options
 */
export function createSandbox(options) {
  const root = fs.mkdtempSync(
    path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "opencode-pr-review-"),
  );
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const copy = sanitizeWorkspace({
    source: options.workspace,
    destination: workspace,
  });
  const configContent = buildOpenCodeConfig({
    workspace: INSIDE.workspace,
    model: options.model,
    codeMode: options.codeMode,
  });

  return {
    root,
    workspace,
    home,
    configContent,
    copied: copy.copied,
    skipped: copy.skipped,
  };
}

/**
 * Find an executable on PATH.
 * @param {string} name
 * @param {string} [searchPath]
 * @returns {string | undefined}
 */
export function findExecutable(name, searchPath = process.env.PATH ?? "") {
  for (const directory of searchPath.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

const SYSTEM_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64"];
const SYSTEM_FILES = [
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
];

/**
 * Arguments for bubblewrap: a fresh root with read-only system dirs, the
 * OpenCode install, and the sanitized workspace, plus one writable home. The
 * runner's home, its work tree, other runners, and credentials are absent.
 * @param {{workspace: string, home: string, opencode: string}} host
 * @returns {string[]}
 */
export function bwrapArgs(host) {
  const args = [
    "--unshare-all",
    "--share-net",
    "--die-with-parent",
    "--new-session",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];
  for (const dir of SYSTEM_DIRS) {
    let stat;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink())
      args.push("--symlink", fs.readlinkSync(dir), dir);
    else args.push("--ro-bind", dir, dir);
  }
  for (const file of SYSTEM_FILES) args.push("--ro-bind-try", file, file);
  args.push(
    "--ro-bind",
    host.opencode,
    INSIDE.opencode,
    "--ro-bind",
    host.workspace,
    INSIDE.workspace,
    "--bind",
    host.home,
    INSIDE.home,
    "--chdir",
    INSIDE.workspace,
  );
  return args;
}

/**
 * @param {string} root
 */
export function cleanupSandbox(root) {
  fs.rmSync(root, { recursive: true, force: true });
}
