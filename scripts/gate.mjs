import fs from "node:fs";
import { GitHubClient } from "./github.mjs";
import { parseMarker } from "./render.mjs";

export const CONTEXT = "OpenCode findings";
const WAIT_SECONDS = 60;

const THREADS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved
          comments(first: 1) { nodes { databaseId pullRequestReview { body } } }
        }
      }
    }
  }
}`;

/**
 * Review threads the action opened: their first comment belongs to a review
 * whose body ends with the action's marker.
 * @param {GitHubClient} client
 * @param {number} number
 * @returns {Promise<Array<{resolved: boolean, commentId: number}>>}
 */
export async function actionThreads(client, number) {
  const [owner, name] = client.repository.split("/");
  const threads = [];
  let after = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await client.graphql(THREADS, { owner, name, number, after });
    const connection = data?.repository?.pullRequest?.reviewThreads;
    for (const thread of connection?.nodes ?? []) {
      const first = thread?.comments?.nodes?.[0];
      const body = first?.pullRequestReview?.body ?? "";
      const last = body.trim().split(/\r?\n/).at(-1) ?? "";
      if (!parseMarker(last)) continue;
      threads.push({
        resolved: thread.isResolved === true,
        commentId: first.databaseId,
      });
    }
    if (!connection?.pageInfo?.hasNextPage) break;
    after = connection.pageInfo.endCursor;
  }
  return threads;
}

/**
 * @param {number} count
 * @returns {{state: string, description: string}}
 */
export function verdict(count) {
  if (count === 0)
    return { state: "success", description: "No unresolved findings" };
  return {
    state: "failure",
    description: `${count} unresolved finding${count === 1 ? "" : "s"}: fix, or reply and resolve`,
  };
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {(ms: number) => Promise<void>} [wait]
 */
export async function run(
  env = process.env,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  const event = JSON.parse(
    fs.readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"),
  );
  const pr = event.pull_request;
  const sha = pr?.head?.sha;
  if (!sha || !Number.isInteger(pr.number))
    throw new Error("no pull request in this event");
  const client = new GitHubClient({
    token: env["INPUT_GITHUB-TOKEN"] ?? "",
    repository: env.GITHUB_REPOSITORY ?? "",
    apiUrl: env.GITHUB_API_URL,
  });
  const outcome = env["INPUT_REVIEW-OUTCOME"] ?? "";
  const targetUrl = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${client.repository}/pull/${pr.number}`;
  const set = async (state, description) => {
    console.log(`${CONTEXT}: ${state}: ${description}`);
    await client.setStatus(sha, {
      state,
      context: CONTEXT,
      description,
      target_url: targetUrl,
    });
  };

  if (outcome === "pending") return set("pending", "Reviewing");
  if (outcome === "failure")
    return set("error", "The review failed; re-run it");

  if (!outcome) {
    // A comment only re-evaluates a finished review of this head, never one
    // still running or one that failed.
    const current = await client.getStatus(sha, CONTEXT);
    if (!["success", "failure"].includes(current?.state)) {
      console.log(`${CONTEXT}: left as ${current?.state ?? "unset"}`);
      return;
    }
  }

  let threads = await actionThreads(client, pr.number);
  // Dismissing a finding is a reply, then a resolve, and resolving fires no
  // event. Give the resolve a minute to land.
  const repliedTo = event.comment?.in_reply_to_id;
  for (
    let waited = 0;
    waited < WAIT_SECONDS &&
    threads.some(
      (thread) => thread.commentId === repliedTo && !thread.resolved,
    );
    waited += 5
  ) {
    await wait(5000);
    threads = await actionThreads(client, pr.number);
  }
  const { state, description } = verdict(
    threads.filter((thread) => !thread.resolved).length,
  );
  return set(state, description);
}
