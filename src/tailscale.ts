/**
 * Tailscale API calls for managing federated identities, so CI jobs can join
 * the tailnet with their GitHub OIDC token instead of a stored secret.
 *
 * Calls authenticate as a Tailscale OAuth client with the `federated_keys`
 * scope, given in TS_API_CLIENT_ID and TS_API_CLIENT_SECRET (for example
 * through `op run`), so portal itself never stores the secret.
 */

const API = "https://api.tailscale.com/api/v2";

export const CLIENT_ID_ENV = "TS_API_CLIENT_ID";
export const CLIENT_SECRET_ENV = "TS_API_CLIENT_SECRET";

export class TailscaleError extends Error {}

export interface FederatedIdentity {
  /** Also the client ID a workflow passes to the Tailscale action */
  id: string;
  description: string;
  subject: string;
  issuer: string;
  tags: string[];
  scopes: string[];
  audience: string;
}

/** What a federated identity for a repository's deploys should look like. */
export interface IdentitySpec {
  description: string;
  issuer: string;
  subject: string;
  tags: string[];
  scopes: string[];
}

export function hasCredentials(env = process.env): boolean {
  return Boolean(env[CLIENT_ID_ENV] && env[CLIENT_SECRET_ENV]);
}

export class TailscaleApi {
  private constructor(private readonly token: string) {}

  /** Get an API token for the OAuth client in the environment. */
  static async connect(env = process.env): Promise<TailscaleApi> {
    const id = env[CLIENT_ID_ENV];
    const secret = env[CLIENT_SECRET_ENV];
    if (!id || !secret) {
      throw new TailscaleError(
        `set ${CLIENT_ID_ENV} and ${CLIENT_SECRET_ENV} to a Tailscale OAuth client with the federated_keys scope`,
      );
    }
    const response = await fetch(`${API}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: id, client_secret: secret }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new TailscaleError(
        `Tailscale refused the OAuth client (${response.status}): ${await response.text()}`,
      );
    }
    const { access_token } = (await response.json()) as { access_token: string };
    return new TailscaleApi(access_token);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new TailscaleError(
        `Tailscale API ${method} ${path} failed (${response.status}): ${await response.text()}`,
      );
    }
    return (await response.json()) as T;
  }

  /** Every federated identity in the tailnet. */
  async federatedIdentities(): Promise<FederatedIdentity[]> {
    const { keys } = await this.request<{ keys: { id: string; keyType?: string }[] }>(
      "GET",
      "/tailnet/-/keys?all=true",
    );
    const identities: FederatedIdentity[] = [];
    for (const { id, keyType } of keys) {
      if (keyType !== undefined && keyType !== "federated") {
        continue;
      }
      const key = await this.request<Record<string, unknown>>("GET", `/tailnet/-/keys/${id}`);
      if (key.keyType === "federated") {
        identities.push(toIdentity(key));
      }
    }
    return identities;
  }

  async createIdentity(spec: IdentitySpec): Promise<FederatedIdentity> {
    return toIdentity(
      await this.request("POST", "/tailnet/-/keys", { keyType: "federated", ...spec }),
    );
  }

  /** Change an identity, keeping its client ID and audience. */
  async updateIdentity(
    current: FederatedIdentity,
    spec: IdentitySpec,
  ): Promise<FederatedIdentity> {
    return toIdentity(
      await this.request("PUT", `/tailnet/-/keys/${current.id}`, {
        keyType: "federated",
        audience: current.audience,
        ...spec,
      }),
    );
  }
}

function toIdentity(key: Record<string, unknown>): FederatedIdentity {
  const id = String(key.id ?? "");
  const strings = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
  return {
    id,
    description: String(key.description ?? ""),
    subject: String(key.subject ?? ""),
    issuer: String(key.issuer ?? ""),
    tags: strings(key.tags),
    scopes: strings(key.scopes),
    // The audience is api.tailscale.com/<client ID> unless the API says otherwise
    audience: String(key.audience ?? `api.tailscale.com/${id}`),
  };
}

/**
 * The existing identity for a repository's deploys: one with our
 * description, or failing that, one for the same subject or the same
 * repository and branch in its other subject form (such as one made by hand
 * before the repository moved to GitHub's immutable subjects).
 */
export function findIdentity(
  identities: FederatedIdentity[],
  spec: IdentitySpec,
  alternateSubjects: string[] = [],
): FederatedIdentity | undefined {
  // Only identities for joining the tailnet: another identity can share the
  // subject (such as one that syncs the policy), and must be left alone
  const github = identities.filter(
    (i) => i.issuer === spec.issuer && i.scopes.includes("auth_keys"),
  );
  return (
    github.find((i) => i.description === spec.description) ??
    github.find((i) => i.subject === spec.subject) ??
    github.find((i) => alternateSubjects.includes(i.subject))
  );
}

/** Whether an identity already matches the spec. */
export function matchesSpec(identity: FederatedIdentity, spec: IdentitySpec): boolean {
  const same = (a: string[], b: string[]) =>
    a.length === b.length && a.toSorted().every((v, i) => v === b.toSorted()[i]);
  return (
    identity.subject === spec.subject &&
    identity.description === spec.description &&
    same(identity.tags, spec.tags) &&
    same(identity.scopes, spec.scopes)
  );
}
