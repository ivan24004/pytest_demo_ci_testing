#!/usr/bin/env node
// Classification, config and note logic for .github/workflows/ci-fixer.yml.
// Dependency-free so it runs before the target project's dependencies are installed.
//
// Usage:
//   classify.js config <config.yml>
//   classify.js classify <jobs.json> [--lint-job lint] [--lint-step "Run lint"]
//   classify.js existing-pr --repo R --branch B --base B --sha S
//   classify.js note --repo R --sha S --reason TEXT [--post] [--pr N] [--branch B]
//                    [--run-url U] [--fixer-run-url U] [--failed-jobs J] [--log-file F]
//                    [--devin-session URL]
//   classify.js find-pr --repo R --sha S [--branch B] [--pr N]
//
// `config`, `classify`, `existing-pr` and `note --post` print `key=value` lines for
// $GITHUB_OUTPUT.

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

const REQUIRED_CONFIG_KEYS = [
  "lint_job_name",
  "install_command",
  "lint_fix_command",
  "lint_verify_command",
];
const CONFIG_DEFAULTS = {
  lint_step_name: "",
  node_version: "22",
  devin_enabled: "false",
  devin_max_acu: "5",
};
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
const NOTE_LABEL = "ci-fixer";
// Notes are posted with GITHUB_TOKEN; only that identity's markers count as duplicates.
const BOT_LOGIN = process.env.CI_FIXER_BOT_LOGIN || "github-actions[bot]";
const LOG_EXCERPT_LINES = 60;
const MAX_LOG_EXCERPT_CHARS = 20000;

function parseConfig(text) {
  const config = { ...CONFIG_DEFAULTS };
  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) return;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!match) {
      throw new Error(`Invalid config line ${index + 1}: ${rawLine}`);
    }
    config[match[1]] = parseScalar(match[2]);
  });
  const missing = REQUIRED_CONFIG_KEYS.filter((key) => !config[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required config keys: ${missing.join(", ")}`);
  }
  return config;
}

function parseScalar(raw) {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const end = findClosingQuote(value);
    return JSON.parse(value.slice(0, end + 1));
  }
  if (value.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'/.exec(value);
    if (!match) throw new Error(`Unterminated quoted value: ${raw}`);
    return match[1].replace(/''/g, "'");
  }
  return value.replace(/\s+#.*$/, "").trim();
}

function findClosingQuote(value) {
  for (let i = 1; i < value.length; i += 1) {
    if (value[i] === "\\") {
      i += 1;
    } else if (value[i] === '"') {
      return i;
    }
  }
  throw new Error(`Unterminated quoted value: ${value}`);
}

// Accepts the jobs API response, an array of jobs, or NDJSON (one job per line,
// as produced by `gh api --paginate --jq '.jobs[]'`).
function parseJobs(text) {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed.jobs)) return parsed.jobs;
    return [parsed];
  } catch {
    return trimmed
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
  }
}

function matchesJobName(jobName, expected) {
  // Matrix jobs are named like "lint (22)".
  return jobName === expected || jobName.startsWith(`${expected} (`);
}

function classifyJobs(jobs, { lintJob = "lint", lintStep = "" } = {}) {
  const failedJobs = jobs.filter((job) =>
    FAILED_CONCLUSIONS.has(job.conclusion),
  );
  const failedJobNames = failedJobs.map((job) => job.name);

  if (failedJobs.length === 0) {
    return {
      category: "none",
      failedJobs: failedJobNames,
      reason:
        "The CI run failed but no failed jobs were found (e.g. invalid workflow file).",
    };
  }

  const nonLint = failedJobs.filter(
    (job) => !matchesJobName(job.name, lintJob),
  );
  if (nonLint.length > 0) {
    return {
      category: "non-lint",
      failedJobs: failedJobNames,
      reason: `Non-lint jobs failed: ${nonLint.map((job) => job.name).join(", ")}. Only failures of the \`${lintJob}\` job are auto-fixed.`,
    };
  }

  if (lintStep) {
    const failedSteps = failedJobs.flatMap((job) =>
      (job.steps || []).filter((step) =>
        FAILED_CONCLUSIONS.has(step.conclusion),
      ),
    );
    const otherSteps = failedSteps.filter((step) => step.name !== lintStep);
    if (otherSteps.length > 0) {
      return {
        category: "non-lint",
        failedJobs: failedJobNames,
        reason: `The \`${lintJob}\` job failed in step(s) ${otherSteps.map((step) => `\`${step.name}\``).join(", ")}, not in \`${lintStep}\`.`,
      };
    }
  }

  return {
    category: "lint",
    failedJobs: failedJobNames,
    reason: `Only the \`${lintJob}\` job failed.`,
  };
}

function cleanLogLine(line) {
  return (
    line
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
      .replace(/\t\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z ?/, "\t")
      .replace(/\t/g, " | ")
      .trimEnd()
  );
}

function logExcerpt(text, maxLines = LOG_EXCERPT_LINES) {
  if (!text) return "";
  const lines = text
    .split(/\r?\n/)
    .map(cleanLogLine)
    .filter((line) => line.trim() !== "");
  let excerpt = lines.slice(-maxLines).join("\n");
  if (excerpt.length > MAX_LOG_EXCERPT_CHARS) {
    excerpt = excerpt.slice(-MAX_LOG_EXCERPT_CHARS);
  }
  return excerpt.replace(/```/g, "'''");
}

function noteMarker(sha) {
  return `<!-- ci-fixer:sha=${sha} -->`;
}

function buildNoteBody({
  sha,
  reason,
  runUrl,
  fixerRunUrl,
  branch,
  failedJobs,
  log,
  devinSession = "",
}) {
  const lines = [
    noteMarker(sha),
    "### ci-fixer could not auto-fix this CI failure",
    "",
    `**Reason:** ${reason}`,
    "",
  ];
  if (runUrl) lines.push(`- Failing run: ${runUrl}`);
  if (fixerRunUrl) lines.push(`- ci-fixer run: ${fixerRunUrl}`);
  if (branch) lines.push(`- Branch: \`${branch}\``);
  lines.push(`- Commit: ${sha}`);
  if (failedJobs) lines.push(`- Failed jobs: ${failedJobs}`);
  const excerpt = logExcerpt(log);
  if (excerpt) {
    lines.push(
      "",
      "<details><summary>Log excerpt</summary>",
      "",
      "```text",
      excerpt,
      "```",
      "",
      "</details>",
    );
  }
  if (devinSession) {
    lines.push(
      "",
      `Devin is diagnosing this commit: ${devinSession}. It comments with a short summary of the problem and the quick fix and, only if it is confident, opens a small fix PR.`,
    );
  }
  lines.push("", "_This note was written by the ci-fixer workflow._");
  return `${lines.join("\n")}\n`;
}

function ghRunner(args, { input } = {}) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

function findPrForSha({ repo, sha, branch, gh = ghRunner }) {
  const prs = JSON.parse(
    gh([
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,headRefOid,headRefName",
    ]),
  );
  // Two branches can point at the same commit; prefer the PR for this run's branch.
  const pr = prs.find(
    (candidate) =>
      candidate.headRefOid === sha &&
      (!branch || candidate.headRefName === branch),
  );
  return pr ? String(pr.number) : "";
}

// Returns { kind: "pr" | "issue", number?, existing } and posts the note unless a
// note for the same commit already exists (CI often runs twice per commit:
// once for `push` and once for `pull_request`).
function botMarkerFilter(marker, botLogin) {
  return `.[] | select(.user.login == ${JSON.stringify(botLogin)} and ((.body // "") | contains(${JSON.stringify(marker)})))`;
}

function postNote({
  repo,
  sha,
  branch,
  prNumber,
  body,
  botLogin = BOT_LOGIN,
  gh = ghRunner,
}) {
  const marker = noteMarker(sha);
  const filter = botMarkerFilter(marker, botLogin);
  const pr = prNumber || findPrForSha({ repo, sha, branch, gh });

  if (pr) {
    const existingComments = gh([
      "api",
      "--paginate",
      `repos/${repo}/issues/${pr}/comments`,
      "--jq",
      `${filter} | .id`,
    ]);
    if (existingComments.trim() !== "") {
      return { kind: "pr", number: pr, existing: true };
    }
    gh(["pr", "comment", pr, "--repo", repo, "--body-file", "-"], {
      input: body,
    });
    return { kind: "pr", number: pr, existing: false };
  }

  const existingIssue = gh([
    "api",
    "--paginate",
    `repos/${repo}/issues?labels=${NOTE_LABEL}&state=open&per_page=100`,
    "--jq",
    `${filter} | select(.pull_request == null) | .number`,
  ])
    .trim()
    .split(/\s+/)[0];
  if (existingIssue) {
    return { kind: "issue", number: existingIssue, existing: true };
  }

  try {
    gh([
      "label",
      "create",
      NOTE_LABEL,
      "--repo",
      repo,
      "--color",
      "D93F0B",
      "--description",
      "Opened by the ci-fixer workflow",
    ]);
  } catch {
    // Label already exists.
  }
  const where = branch ? `${branch} ` : "";
  const url = gh(
    [
      "issue",
      "create",
      "--repo",
      repo,
      "--title",
      `ci-fixer: CI failed on ${where}(${sha.slice(0, 7)})`,
      "--label",
      NOTE_LABEL,
      "--body-file",
      "-",
    ],
    { input: body },
  ).trim();
  return { kind: "issue", number: url.split("/").pop(), existing: false };
}

function findExistingFixerPr({ repo, branch, base, sha, gh = ghRunner }) {
  const byBranch = JSON.parse(
    gh([
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      "url,isCrossRepository",
    ]),
  );
  // Only same-repository branches count: anyone can name a fork branch ci-fixer/*.
  const sameRepo = byBranch.find((pr) => !pr.isCrossRepository);
  if (sameRepo) return sameRepo.url;

  const marker = noteMarker(sha);
  const bySha = JSON.parse(
    gh([
      "pr",
      "list",
      "--repo",
      repo,
      "--base",
      base,
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "url,headRefName,body,isCrossRepository",
    ]),
  );
  const match = bySha.find(
    (pr) =>
      !pr.isCrossRepository &&
      pr.headRefName.startsWith("ci-fixer/") &&
      (pr.body || "").includes(marker),
  );
  return match ? match.url : "";
}

function toOutputs(values) {
  return Object.entries(values)
    .map(([key, value]) => {
      const text = String(value);
      if (/[\r\n]/.test(text)) {
        throw new Error(`Output ${key} must be a single line`);
      }
      return `${key}=${text}\n`;
    })
    .join("");
}

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        options[key] = true;
      } else {
        options[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

function requireOption(options, key) {
  if (!options[key] || options[key] === true) {
    throw new Error(`Missing required option --${key}`);
  }
  return options[key];
}

function readOptionalFile(path) {
  if (!path || path === true || !fs.existsSync(path)) return "";
  return fs.readFileSync(path, "utf8");
}

function main(argv) {
  const [command, ...rest] = argv;
  const { positional, options } = parseArgs(rest);

  switch (command) {
    case "config": {
      const config = parseConfig(fs.readFileSync(positional[0], "utf8"));
      process.stdout.write(toOutputs(config));
      return 0;
    }
    case "classify": {
      const jobs = parseJobs(fs.readFileSync(positional[0], "utf8"));
      const result = classifyJobs(jobs, {
        lintJob: options["lint-job"] || "lint",
        lintStep:
          typeof options["lint-step"] === "string" ? options["lint-step"] : "",
      });
      process.stdout.write(
        toOutputs({
          category: result.category,
          failed_jobs: result.failedJobs.join(", "),
          reason: result.reason,
        }),
      );
      return 0;
    }
    case "existing-pr": {
      const url = findExistingFixerPr({
        repo: requireOption(options, "repo"),
        branch: requireOption(options, "branch"),
        base: requireOption(options, "base"),
        sha: requireOption(options, "sha"),
      });
      process.stdout.write(toOutputs({ existing_pr: url }));
      return 0;
    }
    case "find-pr": {
      const pr =
        typeof options.pr === "string" && options.pr
          ? options.pr
          : findPrForSha({
              repo: requireOption(options, "repo"),
              sha: requireOption(options, "sha"),
              branch: typeof options.branch === "string" ? options.branch : "",
            });
      process.stdout.write(toOutputs({ pr_number: pr || "" }));
      return 0;
    }
    case "note": {
      const repo = requireOption(options, "repo");
      const sha = requireOption(options, "sha");
      const branch = typeof options.branch === "string" ? options.branch : "";
      const body = buildNoteBody({
        sha,
        reason: requireOption(options, "reason"),
        runUrl: options["run-url"],
        fixerRunUrl: options["fixer-run-url"],
        branch,
        failedJobs: options["failed-jobs"],
        log: readOptionalFile(options["log-file"]),
        devinSession:
          typeof options["devin-session"] === "string"
            ? options["devin-session"]
            : "",
      });
      if (!options.post) {
        process.stdout.write(body);
        return 0;
      }
      const result = postNote({
        repo,
        sha,
        branch,
        prNumber: typeof options.pr === "string" ? options.pr : "",
        body,
      });
      const target = `${result.kind === "pr" ? "PR" : "issue"} #${result.number}`;
      console.error(
        result.existing
          ? `A ci-fixer note for ${sha} already exists on ${target}; not posting again.`
          : `Posted ci-fixer note on ${target}.`,
      );
      process.stdout.write(
        toOutputs({
          note_kind: result.kind,
          note_number: result.number,
          note_new: !result.existing,
        }),
      );
      return 0;
    }
    default:
      console.error(`Unknown command: ${command || "(none)"}`);
      return 2;
  }
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`classify.js: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  BOT_LOGIN,
  buildNoteBody,
  classifyJobs,
  cleanLogLine,
  findExistingFixerPr,
  findPrForSha,
  ghRunner,
  logExcerpt,
  noteMarker,
  parseArgs,
  parseConfig,
  parseJobs,
  postNote,
  toOutputs,
};
