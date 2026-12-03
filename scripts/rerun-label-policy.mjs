import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeName, readJsonc } from "./lib/config-utils.mjs";
import { validateLabelTestWorkflowConfig } from "./lib/config-validation.mjs";

const RUNS_PER_PAGE = 100;
const DEFAULT_MAX_PAGES = 5;

export const LABEL_TEST_RUN_NOT_FOUND = "LABEL_TEST_RUN_NOT_FOUND";
export const LABEL_TEST_RUN_PENDING = "LABEL_TEST_RUN_PENDING";
export const LABEL_TEST_RUN_BLOCKED = "LABEL_TEST_RUN_BLOCKED";
export const REVIEW_SIGNAL_MISMATCH = "REVIEW_SIGNAL_MISMATCH";
export const LABEL_TEST_STATUS_CONTEXT = "label-test / label-test";

function parsePullRequestNumber(value) {
  const pullRequestNumber = Number(value);

  if (!Number.isInteger(pullRequestNumber) || pullRequestNumber <= 0) {
    throw new Error("Pull request number must be a positive integer.");
  }

  return pullRequestNumber;
}

function optionalString(value) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeRepository(value) {
  const repository = optionalString(value);
  return repository === null ? null : repository.toLowerCase();
}

export function parseRunMatchCriteria(value) {
  const source = value !== null && typeof value === "object" ? value : { pullRequestNumber: value };

  return {
    pullRequestNumber: parsePullRequestNumber(source.pullRequestNumber),
    headSha: optionalString(source.headSha),
    headRef: optionalString(source.headRef),
    headRepository: normalizeRepository(source.headRepository),
  };
}

function runTime(run) {
  const createdAt = Date.parse(run.created_at ?? "");
  return Number.isNaN(createdAt) ? 0 : createdAt;
}

function newestFirst(left, right) {
  return runTime(right) - runTime(left) || right.id - left.id;
}

function runHeadRepository(run) {
  return normalizeRepository(run?.head_repository?.full_name);
}

function isLabelTestRun(run) {
  return run?.event === "pull_request_target";
}

// A run that never started (for example one blocked by an Actions event policy) can't be retried.
function neverStarted(run) {
  return run.status === "completed" && run.conclusion === "startup_failure";
}

const isRetriable = (run) => run.status === "completed" && !neverStarted(run);
const isPending = (run) => run.status !== "completed";

function matchesExactly(run, criteria, { requireHeadShaMatch = false } = {}) {
  if (
    requireHeadShaMatch
    && (criteria.headSha === null || run.head_sha !== criteria.headSha)
  ) {
    return false;
  }

  const linkedByNumber = Array.isArray(run.pull_requests)
    && run.pull_requests.some((pullRequest) => pullRequest?.number === criteria.pullRequestNumber);

  if (linkedByNumber) {
    return true;
  }

  if (criteria.headSha === null || run.head_sha !== criteria.headSha) {
    return false;
  }

  const headRepository = runHeadRepository(run);
  return criteria.headRepository === null
    || headRepository === null
    || headRepository === criteria.headRepository;
}

function matchesByHeadBranch(run, criteria) {
  if (criteria.headRef === null || criteria.headRepository === null) {
    return false;
  }

  return run.head_branch === criteria.headRef
    && runHeadRepository(run) === criteria.headRepository;
}

function selectRun(
  runs,
  criteriaValue,
  predicate,
  { allowHeadBranchFallback = true, requireHeadShaMatch = false } = {},
) {
  const criteria = parseRunMatchCriteria(criteriaValue);
  const candidates = runs
    .filter((run) => isLabelTestRun(run) && predicate(run))
    .sort(newestFirst);

  const exactMatch = candidates.find((run) => matchesExactly(run, criteria, { requireHeadShaMatch }));

  if (exactMatch || !allowHeadBranchFallback) {
    return exactMatch ?? null;
  }

  return candidates.find((run) => matchesByHeadBranch(run, criteria)) ?? null;
}

export function selectLatestCompletedLabelTestRun(runs, criteriaValue) {
  return selectRun(runs, criteriaValue, isRetriable);
}

export function selectLatestPendingLabelTestRun(runs, criteriaValue) {
  return selectRun(runs, criteriaValue, isPending);
}

async function githubRequest(token, method, apiPath, body) {
  const response = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "label-sync-review-refresh",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`${method} ${apiPath} failed with ${response.status}: ${message}`);
  }

  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function describeHead(criteria) {
  const parts = [];

  if (criteria.headRepository !== null && criteria.headRef !== null) {
    parts.push(`${criteria.headRepository}:${criteria.headRef}`);
  } else if (criteria.headRef !== null) {
    parts.push(criteria.headRef);
  }

  if (criteria.headSha !== null) {
    parts.push(criteria.headSha.slice(0, 7));
  }

  return parts.length === 0 ? "" : ` (head ${parts.join(" @ ")})`;
}

export async function rerunLabelTestForPullRequest({
  token,
  repository,
  pullRequestNumber: pullRequestNumberValue,
  headSha,
  headRef,
  headRepository,
  workflowPath = "label-test.yml",
  maxPages = DEFAULT_MAX_PAGES,
  allowHeadBranchFallback = true,
  requireHeadShaMatch = false,
  request = githubRequest,
}) {
  if (!token) {
    throw new Error("LABEL_SYNC_TOKEN is required.");
  }

  if (typeof repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    throw new Error("TARGET_REPOSITORY must match owner/repo.");
  }

  const criteria = parseRunMatchCriteria({
    pullRequestNumber: pullRequestNumberValue,
    headSha,
    headRef,
    headRepository,
  });
  const encodedWorkflowPath = encodeURIComponent(workflowPath);
  const collectedRuns = [];
  let page = 1;
  let selectedRun = null;

  while (page <= maxPages) {
    const response = await request(
      token,
      "GET",
      `/repos/${repository}/actions/workflows/${encodedWorkflowPath}/runs?event=pull_request_target&per_page=${RUNS_PER_PAGE}&page=${page}`,
    );
    const runs = Array.isArray(response?.workflow_runs) ? response.workflow_runs : [];
    collectedRuns.push(...runs);

    selectedRun = selectRun(
      collectedRuns,
      criteria,
      isRetriable,
      { allowHeadBranchFallback, requireHeadShaMatch },
    );

    if (selectedRun || runs.length < RUNS_PER_PAGE) {
      break;
    }

    page += 1;
  }

  if (!selectedRun) {
    const options = { allowHeadBranchFallback, requireHeadShaMatch };
    const pendingRun = selectRun(collectedRuns, criteria, isPending, options);
    const blockedRun = pendingRun ? null : selectRun(collectedRuns, criteria, neverStarted, options);
    const target = `${repository} pull request #${criteria.pullRequestNumber}${describeHead(criteria)}`;
    let error;

    if (pendingRun) {
      error = new Error(`Label Test pull_request_target run ${pendingRun.id} for ${target} has not completed yet.`);
      error.code = LABEL_TEST_RUN_PENDING;
    } else if (blockedRun) {
      error = new Error(
        `Label Test run ${blockedRun.id} for ${target} never started, so GitHub can't retry it. `
        + "GitHub blocks pull_request_target in public repositories unless an Actions event policy allows it; "
        + `allow it for .github/workflows/${workflowPath} and push or relabel the pull request.`,
      );
      error.code = LABEL_TEST_RUN_BLOCKED;
      error.run = blockedRun;
    } else {
      error = new Error(`No completed Label Test pull_request_target run was found for ${target}.`);
      error.code = LABEL_TEST_RUN_NOT_FOUND;
    }

    throw error;
  }

  await request(
    token,
    "POST",
    `/repos/${repository}/actions/runs/${selectedRun.id}/rerun`,
  );

  return selectedRun;
}

export async function rerunLabelTestForReviewSignal({
  token,
  statusToken,
  repository,
  pullRequestNumber: pullRequestNumberValue,
  expectedHeadSha: expectedHeadShaValue,
  workflowPath = "label-test.yml",
  maxPages = DEFAULT_MAX_PAGES,
  ignoredPullRequestAuthors = [],
  request = githubRequest,
}) {
  if (!token) {
    throw new Error("LABEL_SYNC_TOKEN is required.");
  }

  if (typeof repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    throw new Error("TARGET_REPOSITORY must match owner/repo.");
  }

  const pullRequestNumber = parsePullRequestNumber(pullRequestNumberValue);
  const expectedHeadSha = optionalString(expectedHeadShaValue);

  if (expectedHeadSha === null) {
    throw new Error("REVIEW_SIGNAL_HEAD_SHA is required.");
  }

  const pullRequest = await request(
    token,
    "GET",
    `/repos/${repository}/pulls/${pullRequestNumber}`,
  );
  const actualHeadSha = optionalString(pullRequest?.head?.sha);

  if (pullRequest?.number !== pullRequestNumber || actualHeadSha !== expectedHeadSha) {
    const error = new Error(
      `Pull request #${pullRequestNumber} does not match triggering workflow head ${expectedHeadSha}.`,
    );
    error.code = REVIEW_SIGNAL_MISMATCH;
    throw error;
  }

  try {
    return await rerunLabelTestForPullRequest({
      token,
      repository,
      pullRequestNumber,
      headSha: actualHeadSha,
      headRef: pullRequest?.head?.ref,
      headRepository: pullRequest?.head?.repo?.full_name,
      workflowPath,
      maxPages,
      allowHeadBranchFallback: false,
      requireHeadShaMatch: true,
      request,
    });
  } catch (error) {
    const pullRequestAuthor = optionalString(pullRequest?.user?.login);
    const ignoredAuthors = new Set(
      ignoredPullRequestAuthors.map((author) => normalizeName(author)),
    );

    if (
      (error.code !== LABEL_TEST_RUN_NOT_FOUND && error.code !== LABEL_TEST_RUN_BLOCKED)
      || pullRequestAuthor === null
      || !ignoredAuthors.has(normalizeName(pullRequestAuthor))
    ) {
      throw error;
    }

    if (!statusToken) {
      throw new Error("GITHUB_TOKEN is required to post an ignored-author Label Test status.");
    }

    await request(
      statusToken,
      "POST",
      `/repos/${repository}/statuses/${actualHeadSha}`,
      {
        state: "success",
        context: LABEL_TEST_STATUS_CONTEXT,
        description: `Label Test skipped for ignored PR author ${pullRequestAuthor}.`,
        target_url: pullRequest?.html_url ?? `https://github.com/${repository}/pull/${pullRequestNumber}`,
      },
    );

    return {
      ignored: true,
      author: pullRequestAuthor,
      headSha: actualHeadSha,
    };
  }
}

async function readPullRequestNumber() {
  if (process.env.PULL_REQUEST_NUMBER) {
    return process.env.PULL_REQUEST_NUMBER;
  }

  if (process.env.PULL_REQUEST_NUMBER_FILE) {
    return fs.readFile(process.env.PULL_REQUEST_NUMBER_FILE, "utf8");
  }

  throw new Error("PULL_REQUEST_NUMBER or PULL_REQUEST_NUMBER_FILE is required.");
}

async function main() {
  // Label Test passes the workflow's own GITHUB_TOKEN as RERUN_TOKEN, so listing and rerunning runs needs
  // actions: write from the caller rather than Actions access on the configured App.
  const token = process.env.RERUN_TOKEN || process.env.LABEL_SYNC_TOKEN;
  // The ignored-author status is also posted with the workflow's own GITHUB_TOKEN.
  const statusToken = process.env.GITHUB_TOKEN;
  const repository = process.env.TARGET_REPOSITORY;
  const pullRequestNumber = await readPullRequestNumber();
  const workflowPath = process.env.LABEL_TEST_WORKFLOW_PATH;
  const config = validateLabelTestWorkflowConfig(
    await readJsonc(path.join(process.cwd(), "config", "label-test-workflow-config.jsonc")),
  );
  const run = process.env.REVIEW_SIGNAL_HEAD_SHA
    ? await rerunLabelTestForReviewSignal({
      token,
      statusToken,
      repository,
      pullRequestNumber,
      expectedHeadSha: process.env.REVIEW_SIGNAL_HEAD_SHA,
      workflowPath,
      ignoredPullRequestAuthors: config.ignoredPullRequestAuthors,
    })
    : await rerunLabelTestForPullRequest({
      token,
      repository,
      pullRequestNumber,
      headSha: process.env.PULL_REQUEST_HEAD_SHA,
      headRef: process.env.PULL_REQUEST_HEAD_REF,
      headRepository: process.env.PULL_REQUEST_HEAD_REPOSITORY,
      workflowPath,
    });

  if (run.ignored) {
    console.log(`Posted successful ${LABEL_TEST_STATUS_CONTEXT} status for ignored PR author ${run.author}.`);
  } else {
    console.log(`Requested rerun of Label Test workflow run ${run.id}.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    if (error.code === LABEL_TEST_RUN_BLOCKED) {
      console.log(`::error title=Label Test blocked by GitHub::${error.message}`);
      process.exitCode = 1;
      return;
    }

    if (
      error.code === LABEL_TEST_RUN_NOT_FOUND
      || error.code === LABEL_TEST_RUN_PENDING
      || error.code === REVIEW_SIGNAL_MISMATCH
    ) {
      console.log(`${error.message} Nothing to refresh; skipping.`);
      return;
    }

    console.error(error.message);
    process.exitCode = 1;
  });
}
