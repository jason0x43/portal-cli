import { run } from "./remote.ts";

/** GitHub Actions' OIDC token issuer */
export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

/** owner/name from a GitHub remote URL (ssh or https), or undefined. */
export function parseGitHubRemote(url: string): string | undefined {
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

/** The GitHub repository a project directory's `origin` remote points to. */
export async function repoOf(dir: string): Promise<string | undefined> {
  const result = await run(["git", "-C", dir, "remote", "get-url", "origin"], {
    allowFail: true,
  });
  return result.code === 0 ? parseGitHubRemote(result.stdout) : undefined;
}

async function gh(args: string[], input?: string): Promise<string> {
  const result = await run(["gh", ...args], { input, allowFail: true });
  if (result.code !== 0) {
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export interface RepoInfo {
  /** owner/name as GitHub has it now (after any rename) */
  fullName: string;
  defaultBranch: string;
}

export async function repoInfo(repo: string): Promise<RepoInfo> {
  const info = JSON.parse(await gh(["api", `repos/${repo}`])) as {
    full_name: string;
    default_branch: string;
  };
  return { fullName: info.full_name, defaultBranch: info.default_branch };
}

interface SubjectTemplate {
  use_default: boolean;
  include_claim_keys?: string[];
  sub_claim_prefix?: string;
}

/**
 * The `sub` claim prefix in the repository's Actions OIDC tokens. Older
 * repositories use repo:owner/name; newer ones use GitHub's immutable form,
 * which names the owner and repository by ID too.
 */
export function subjectPrefix(repo: string, template: SubjectTemplate): string {
  if (template.sub_claim_prefix) {
    return template.sub_claim_prefix;
  }
  if (template.use_default) {
    return `repo:${repo}`;
  }
  throw new Error(
    `${repo} uses a custom OIDC subject template (${(template.include_claim_keys ?? []).join(", ")}), which portal can't match`,
  );
}

/** The `sub` claim of a workflow run on `branch` in `repo`. */
export async function branchSubject(repo: string, branch: string): Promise<string> {
  const template = JSON.parse(
    await gh(["api", `repos/${repo}/actions/oidc/customization/sub`]),
  ) as SubjectTemplate;
  return `${subjectPrefix(repo, template)}:ref:refs/heads/${branch}`;
}

export async function setSecret(repo: string, name: string, value: string): Promise<void> {
  // The value goes through stdin, never the command line
  await gh(["secret", "set", name, "-R", repo], value);
}

export async function setVariable(repo: string, name: string, value: string): Promise<void> {
  await gh(["variable", "set", name, "-R", repo, "--body", value]);
}

export async function getVariable(repo: string, name: string): Promise<string | undefined> {
  const result = await run(["gh", "variable", "get", name, "-R", repo], { allowFail: true });
  return result.code === 0 ? result.stdout.trim() : undefined;
}
