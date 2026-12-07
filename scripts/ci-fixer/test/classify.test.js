const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  buildNoteBody,
  classifyJobs,
  findExistingFixerPr,
  logExcerpt,
  noteMarker,
  parseConfig,
  parseJobs,
  postNote,
  toOutputs,
} = require("../classify");

const SHA = "0123456789abcdef0123456789abcdef01234567";

function job(name, conclusion, steps = []) {
  return { name, conclusion, steps };
}

function step(name, conclusion) {
  return { name, conclusion };
}

function fakeGh(responses) {
  const calls = [];
  const gh = (args, options = {}) => {
    calls.push({ args, input: options.input });
    const key = args.slice(0, 2).join(" ");
    const response = responses[key];
    if (response instanceof Error) throw response;
    if (typeof response === "function") return response(args);
    return response === undefined ? "" : response;
  };
  return { gh, calls };
}

test("parseConfig reads the repository config file", () => {
  const file = path.join(
    __dirname,
    "..",
    "..",
    "..",
    ".github",
    "ci-fixer.yml",
  );
  const config = parseConfig(fs.readFileSync(file, "utf8"));
  assert.equal(config.lint_job_name, "lint");
  assert.equal(config.lint_step_name, "Run lint");
  assert.equal(config.lint_fix_command, "ruff check --fix . && ruff format .");
  assert.equal(
    config.lint_verify_command,
    "ruff check . && ruff format --check .",
  );
  assert.equal(config.install_command, "pip install -r requirements-dev.txt");
  assert.equal(config.python_version, "3.12");
  assert.equal(config.devin_enabled, "true");
  assert.equal(config.devin_max_acu, "5");
});

test("parseConfig handles quotes, comments and defaults", () => {
  const config = parseConfig(
    [
      "# comment",
      "lint_job_name: 'py lint'",
      'install_command: "pip install ruff # not a comment"',
      "lint_fix_command: ruff check --fix . && ruff format .  # trailing",
      'lint_verify_command: test -z "$(gofmt -l .)"',
    ].join("\n"),
  );
  assert.equal(config.lint_job_name, "py lint");
  assert.equal(config.install_command, "pip install ruff # not a comment");
  assert.equal(config.lint_fix_command, "ruff check --fix . && ruff format .");
  assert.equal(config.lint_verify_command, 'test -z "$(gofmt -l .)"');
  assert.equal(config.lint_step_name, "");
  assert.equal(config.node_version, "22");
  assert.equal(config.devin_enabled, "false");
  assert.equal(config.devin_max_acu, "5");
});

test("parseConfig rejects missing keys and invalid lines", () => {
  assert.throws(
    () => parseConfig("lint_job_name: lint"),
    /Missing required config keys/,
  );
  assert.throws(() => parseConfig("- not a mapping"), /Invalid config line 1/);
});

test("parseJobs accepts API responses, arrays and NDJSON", () => {
  const jobs = [job("lint", "failure"), job("test", "success")];
  assert.deepEqual(parseJobs(JSON.stringify({ total_count: 2, jobs })), jobs);
  assert.deepEqual(parseJobs(JSON.stringify(jobs)), jobs);
  assert.deepEqual(
    parseJobs(jobs.map((j) => JSON.stringify(j)).join("\n")),
    jobs,
  );
  assert.deepEqual(parseJobs(""), []);
});

test("classifyJobs: only the lint job failing in the lint step is lint", () => {
  const result = classifyJobs(
    [
      job("lint", "failure", [
        step("Install dependencies", "success"),
        step("Run lint", "failure"),
      ]),
      job("test", "success"),
    ],
    { lintJob: "lint", lintStep: "Run lint" },
  );
  assert.equal(result.category, "lint");
  assert.deepEqual(result.failedJobs, ["lint"]);
});

test("classifyJobs: matrix lint jobs count as lint", () => {
  const result = classifyJobs([
    job("lint (22)", "failure"),
    job("lint (20)", "failure"),
  ]);
  assert.equal(result.category, "lint");
});

test("classifyJobs: lint plus another failed job is non-lint", () => {
  const result = classifyJobs([job("lint", "failure"), job("test", "failure")]);
  assert.equal(result.category, "non-lint");
  assert.match(result.reason, /Non-lint jobs failed: test/);
});

test("classifyJobs: a failed install step in the lint job is non-lint", () => {
  const result = classifyJobs(
    [
      job("lint", "failure", [
        step("Install dependencies", "failure"),
        step("Run lint", "skipped"),
      ]),
    ],
    { lintStep: "Run lint" },
  );
  assert.equal(result.category, "non-lint");
  assert.match(result.reason, /Install dependencies/);
});

test("classifyJobs: timed out jobs count as failures, cancelled and skipped do not", () => {
  assert.equal(classifyJobs([job("test", "timed_out")]).category, "non-lint");
  assert.equal(
    classifyJobs([
      job("lint", "failure"),
      job("test", "cancelled"),
      job("x", "skipped"),
    ]).category,
    "lint",
  );
});

test("classifyJobs: no failed jobs is none", () => {
  assert.equal(classifyJobs([job("lint", "success")]).category, "none");
});

test("logExcerpt strips ANSI codes and timestamps and keeps the tail", () => {
  const log = [
    "lint\tRun lint\t2026-12-07T13:00:00.0000000Z \u001b[31merror\u001b[0m  'x' is not defined  no-undef",
    "lint\tRun lint\t2026-12-07T13:00:01.0000000Z ```",
  ].join("\n");
  assert.equal(
    logExcerpt(log),
    "lint | Run lint | error  'x' is not defined  no-undef\nlint | Run lint | '''",
  );
  const many = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const excerpt = logExcerpt(many, 3);
  assert.equal(excerpt, "line 97\nline 98\nline 99");
});

test("buildNoteBody includes marker, reason, run URL and log excerpt", () => {
  const body = buildNoteBody({
    sha: SHA,
    reason: "Verification still failing",
    runUrl: "https://github.com/o/r/actions/runs/1",
    branch: "feature",
    failedJobs: "lint",
    log: "error  'x' is not defined  no-undef",
  });
  assert.ok(body.startsWith(noteMarker(SHA)));
  assert.match(body, /\*\*Reason:\*\* Verification still failing/);
  assert.match(
    body,
    /Failing run: https:\/\/github.com\/o\/r\/actions\/runs\/1/,
  );
  assert.match(body, /no-undef/);
  assert.match(body, /<details>/);
  assert.doesNotMatch(buildNoteBody({ sha: SHA, reason: "r" }), /<details>/);
  assert.doesNotMatch(body, /Devin/);
  assert.match(
    buildNoteBody({ sha: SHA, reason: "r", devin: true }),
    /Devin has been asked to diagnose/,
  );
  const linked = buildNoteBody({
    sha: SHA,
    reason: "r",
    devin: true,
    devinSession: "https://app.devin.ai/sessions/1",
  });
  assert.match(
    linked,
    /already diagnosing this commit: https:\/\/app.devin.ai\/sessions\/1/,
  );
  assert.doesNotMatch(linked, /has been asked/);
});

test("postNote comments on the PR given by the event", () => {
  const { gh, calls } = fakeGh({ "api --paginate": "" });
  const result = postNote({
    repo: "o/r",
    sha: SHA,
    prNumber: "7",
    body: "note",
    gh,
  });
  assert.deepEqual(result, { kind: "pr", number: "7", existing: false });
  assert.deepEqual(calls[1].args, [
    "pr",
    "comment",
    "7",
    "--repo",
    "o/r",
    "--body-file",
    "-",
  ]);
  assert.equal(calls[1].input, "note");
  const filter = calls[0].args[calls[0].args.length - 1];
  assert.match(filter, /\.user\.login == "github-actions\[bot\]"/);
  assert.ok(filter.includes(JSON.stringify(noteMarker(SHA))));
});

test("postNote finds the PR by head SHA and skips duplicates", () => {
  const { gh, calls } = fakeGh({
    "pr list": JSON.stringify([
      { number: 3, headRefOid: "other" },
      { number: 4, headRefOid: SHA },
    ]),
    "api --paginate": "123456\n",
  });
  const result = postNote({ repo: "o/r", sha: SHA, body: "note", gh });
  assert.deepEqual(result, { kind: "pr", number: "4", existing: true });
  assert.ok(!calls.some((call) => call.args[1] === "comment"));
});

test("postNote only uses a same-SHA PR whose head branch matches", () => {
  const { gh, calls } = fakeGh({
    "pr list": JSON.stringify([
      { number: 3, headRefOid: SHA, headRefName: "other" },
      { number: 4, headRefOid: SHA, headRefName: "feature" },
    ]),
    "api --paginate": "",
  });
  const result = postNote({
    repo: "o/r",
    sha: SHA,
    branch: "feature",
    body: "note",
    gh,
  });
  assert.deepEqual(result, { kind: "pr", number: "4", existing: false });
  assert.ok(
    calls.some((call) => call.args[1] === "comment" && call.args[2] === "4"),
  );
});

test("postNote opens a labeled issue when there is no PR", () => {
  const { gh, calls } = fakeGh({
    "pr list": "[]",
    "api --paginate": "",
    "label create": new Error("already exists"),
    "issue create": "https://github.com/o/r/issues/12\n",
  });
  const result = postNote({
    repo: "o/r",
    sha: SHA,
    branch: "feature",
    body: "note",
    gh,
  });
  assert.deepEqual(result, { kind: "issue", number: "12", existing: false });
  const create = calls.find(
    (call) => call.args[1] === "create" && call.args[0] === "issue",
  );
  assert.ok(create.args.includes("ci-fixer"));
  assert.ok(create.args.includes("ci-fixer: CI failed on feature (0123456)"));
  assert.equal(create.input, "note");
});

test("postNote does not open a second issue for the same commit", () => {
  const { gh, calls } = fakeGh({
    "pr list": "[]",
    "api --paginate": "5\n9\n",
  });
  const result = postNote({ repo: "o/r", sha: SHA, body: "note", gh });
  assert.deepEqual(result, { kind: "issue", number: "5", existing: true });
  assert.ok(!calls.some((call) => call.args[1] === "create"));
});

test("findExistingFixerPr matches by branch, then by SHA marker", () => {
  const byBranch = fakeGh({
    "pr list": (args) =>
      args.includes("--head")
        ? JSON.stringify([
            { url: "https://fork/pull/0", isCrossRepository: true },
            { url: "https://x/pull/1", isCrossRepository: false },
          ])
        : "[]",
  });
  assert.equal(
    findExistingFixerPr({
      repo: "o/r",
      branch: "ci-fixer/1",
      base: "b",
      sha: SHA,
      gh: byBranch.gh,
    }),
    "https://x/pull/1",
  );

  const bySha = fakeGh({
    "pr list": (args) =>
      args.includes("--head")
        ? "[]"
        : JSON.stringify([
            {
              url: "https://x/pull/2",
              headRefName: "feature",
              body: noteMarker(SHA),
            },
            {
              url: "https://fork/pull/4",
              headRefName: "ci-fixer/9",
              body: noteMarker(SHA),
              isCrossRepository: true,
            },
            {
              url: "https://x/pull/3",
              headRefName: "ci-fixer/9",
              body: noteMarker(SHA),
            },
          ]),
  });
  assert.equal(
    findExistingFixerPr({
      repo: "o/r",
      branch: "ci-fixer/1",
      base: "b",
      sha: SHA,
      gh: bySha.gh,
    }),
    "https://x/pull/3",
  );

  const none = fakeGh({ "pr list": "[]" });
  assert.equal(
    findExistingFixerPr({
      repo: "o/r",
      branch: "ci-fixer/1",
      base: "b",
      sha: SHA,
      gh: none.gh,
    }),
    "",
  );
});

test("toOutputs writes key=value lines and rejects multi-line values", () => {
  assert.equal(toOutputs({ a: "1", b: "x y" }), "a=1\nb=x y\n");
  assert.throws(() => toOutputs({ a: "1\n2" }), /single line/);
});
