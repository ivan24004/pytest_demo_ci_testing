const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildPrompt,
  diagnosisMarker,
  findSessionRecord,
  recordSession,
  sessionMarker,
  startSession,
} = require("../devin");

const SHA = "0123456789abcdef0123456789abcdef01234567";
const BASE = {
  repo: "o/r",
  branch: "feature/x",
  sha: SHA,
  runId: "42",
  runUrl: "https://github.com/o/r/actions/runs/42",
  event: "pull_request",
  reason: "Non-lint jobs failed: test.",
  failedJobs: "test",
};

test("buildPrompt includes the failure, log excerpt and guardrails", () => {
  const prompt = buildPrompt({
    ...BASE,
    log: "test | Run tests | \u001b[31mAssertionError: 3 !== 4\u001b[0m",
    target: "pr",
    targetNumber: "7",
  });
  assert.match(prompt, /Branch: feature\/x/);
  assert.match(
    prompt,
    /Failing CI run: https:\/\/github.com\/o\/r\/actions\/runs\/42/,
  );
  assert.match(prompt, /AssertionError: 3 !== 4/);
  assert.ok(!prompt.includes("\u001b"));
  assert.match(prompt, /comment on pull request #7 in o\/r/);
  assert.ok(prompt.includes(diagnosisMarker(SHA)));
  assert.match(prompt, /branch named `ci-fixer\/devin-42`/);
  assert.match(prompt, /PR into `feature\/x`/);
  assert.match(prompt, /Never push to `feature\/x`/);
  assert.match(prompt, /merge the base branch locally/);
  assert.match(prompt, /author intent is clear/i);
  assert.match(prompt, /author intent is ambiguous or conflicting/i);
  assert.match(prompt, /architecture-level/i);
});

test("buildPrompt allows a fix PR into the default branch", () => {
  const prompt = buildPrompt({ ...BASE, branch: "main", event: "push" });
  assert.match(prompt, /open the PR into `main`, the branch that failed/);
  assert.doesNotMatch(prompt, /not the default branch/);
  assert.doesNotMatch(prompt, /merge the base branch locally/);
});

test("buildPrompt targets an issue or falls back to a commit comment", () => {
  assert.match(
    buildPrompt({ ...BASE, target: "issue", targetNumber: "3" }),
    /comment on issue #3 in o\/r/,
  );
  const commit = buildPrompt({ ...BASE, target: "commit" });
  assert.match(
    commit,
    new RegExp(`commit ${SHA} in o/r \\(as a commit comment\\)`),
  );
  assert.doesNotMatch(commit, /Log excerpt/);
});

test("startSession posts to the v3 sessions endpoint with an ACU cap", async () => {
  let request;
  const fetchImpl = async (url, init) => {
    request = { url, init };
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          session_id: "devin-1",
          url: "https://app.devin.ai/sessions/1",
        }),
    };
  };
  const session = await startSession({
    apiKey: "cog_test",
    orgId: "org-1",
    prompt: "p",
    title: "t",
    tags: ["ci-fixer"],
    maxAcu: "5",
    fetchImpl,
  });
  assert.deepEqual(session, {
    sessionId: "devin-1",
    url: "https://app.devin.ai/sessions/1",
  });
  assert.equal(
    request.url,
    "https://api.devin.ai/v3/organizations/org-1/sessions",
  );
  assert.equal(request.init.headers.Authorization, "Bearer cog_test");
  assert.deepEqual(JSON.parse(request.init.body), {
    prompt: "p",
    title: "t",
    tags: ["ci-fixer"],
    max_acu_limit: 5,
  });
});

test("startSession reports API errors and missing credentials", async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    text: async () => '{"detail":"forbidden"}',
  });
  await assert.rejects(
    startSession({ apiKey: "k", orgId: "o", prompt: "p", fetchImpl }),
    /Devin API returned 403/,
  );
  await assert.rejects(
    startSession({ orgId: "o", prompt: "p" }),
    /DEVIN_API_KEY/,
  );
  await assert.rejects(
    startSession({ apiKey: "k", prompt: "p" }),
    /DEVIN_ORG_ID/,
  );
});

test("findSessionRecord only trusts ci-fixer's own marker comment", () => {
  const comments = [
    { login: "someone", body: `${sessionMarker(SHA)} https://evil.example` },
    { login: "github-actions[bot]", body: "unrelated https://x" },
    {
      login: "github-actions[bot]",
      body: `${sessionMarker(SHA)}\nDevin is diagnosing: https://app.devin.ai/sessions/1\n`,
    },
  ];
  let args;
  const gh = (a) => {
    args = a;
    return comments.map((c) => JSON.stringify(c)).join("\n");
  };
  assert.equal(
    findSessionRecord({ repo: "o/r", sha: SHA, gh }),
    "https://app.devin.ai/sessions/1",
  );
  assert.ok(args.includes(`repos/o/r/commits/${SHA}/comments`));
  assert.equal(
    findSessionRecord({
      repo: "o/r",
      sha: SHA,
      gh: () =>
        comments
          .slice(0, 2)
          .map((c) => JSON.stringify(c))
          .join("\n"),
    }),
    "",
  );
});

test("recordSession writes the marker and session URL as a commit comment", () => {
  let call;
  recordSession({
    repo: "o/r",
    sha: SHA,
    url: "https://app.devin.ai/sessions/1",
    gh: (args, options) => {
      call = { args, input: options.input };
      return "";
    },
  });
  assert.deepEqual(call.args, [
    "api",
    `repos/o/r/commits/${SHA}/comments`,
    "--input",
    "-",
  ]);
  const { body } = JSON.parse(call.input);
  assert.ok(body.startsWith(sessionMarker(SHA)));
  assert.match(body, /https:\/\/app.devin.ai\/sessions\/1/);
});
