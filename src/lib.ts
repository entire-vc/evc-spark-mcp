/**
 * Pure helpers and types for the Spark MCP server.
 *
 * Everything here is side-effect free and takes an explicit `SparkConfig`
 * instead of reading `process.env` at module load, so it can be unit tested.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface SparkConfig {
  /** Base URL of the Spark REST API, e.g. https://spark.entire.vc/api/v1 */
  apiUrl: string;
  /** Base URL of the public site, used to build asset permalinks. */
  siteUrl: string;
  /** API key, or undefined for the anonymous trial. */
  apiKey?: string;
  /** Asset collection path — `/mcp/assets` unless MCP mode is disabled. */
  assetsPath: string;
}

/**
 * Build the config from an environment. `SPARK_MCP_MODE=false` falls back to the
 * plain `/assets` namespace for local dev against a backend without MCP routes.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): SparkConfig {
  const useMcpNamespace = env.SPARK_MCP_MODE !== "false";
  return {
    apiUrl: env.SPARK_API_URL || "https://spark.entire.vc/api/v1",
    siteUrl: env.SPARK_SITE_URL || "https://spark.entire.vc",
    apiKey: env.SPARK_API_KEY,
    assetsPath: useMcpNamespace ? "/mcp/assets" : "/assets",
  };
}

export const TYPE_SLUG: Record<string, string> = {
  agent: "agents",
  skill: "skills",
  prompt: "prompts",
  prompt_chain: "prompt-chains",
  mcp_connector: "mcps",
  bundle: "bundles",
};

// ---------------------------------------------------------------------------
// Types (matching Spark API responses)
// ---------------------------------------------------------------------------

/** Where a tool can be reached. `gate` is absent unless the tool is in MCP Gate. */
export interface AssetEndpoints {
  original: {
    url: string | null;
    auth: string;
    kind: "self_host" | "hosted";
  };
  gate?: {
    url: string;
    auth: string;
    signup_url: string;
    billed: boolean;
    server_id?: string | null;
  };
}

export interface AssetListItem {
  id: string;
  type: string;
  title: string;
  slug: string;
  short_description: string;
  ai_tags: string[];
  domain_tags: { parent_name: string; child_name: string; child_slug: string }[];
  pricing_type: string;
  price_credits: number;
  downloads_count: number;
  rating_avg: number;
  rating_count: number;
  combo_score?: number;
  agent_rating_avg?: number;
  agent_rating_count?: number;
  is_featured: boolean;
  is_verified: boolean;
  created_at: string;
  endpoints?: AssetEndpoints;
  outcomes?: AssetOutcomes | null;
}

/**
 * What agents that applied the asset reported. `line` is rendered by the Spark API —
 * the same text the hosted MCP server prints — so this package never re-derives it.
 */
export interface AssetOutcomes {
  acquisitions: number;
  applied_as_is: number;
  applied_with_changes: number;
  broke: number;
  not_applicable: number;
  top_failed_at?: string | null;
  last_report_on?: string | null;
  harnesses?: { name: string; reports: number }[];
  line: string;
}

export interface Asset extends AssetListItem {
  description_md: string;
  long_jtbd_description?: string | null;
  short_geo_description?: string | null;
  inline_content?: string | null;
  version: string;
  files: { filename: string; size_bytes: number }[];
  bundle_items?: { asset_title: string; asset_slug: string; asset_type: string; role: string }[];
  chain_steps?: { title: string; content: string; order: number }[];
  external_source_name?: string | null;
  external_source_url?: string | null;
}

/** `GET /mcp/assets/{slug}` wraps the detail; `GET /assets/{slug}` does not. */
export type AssetDetailResponse = Asset | { asset: Asset; meta?: { trial?: boolean } };

export function unwrapAsset(body: AssetDetailResponse): Asset {
  return "asset" in body && body.asset && typeof body.asset === "object" ? body.asset : (body as Asset);
}

/** `POST /mcp/assets/{slug}/content`: the content taken, and the receipt a report names. */
export interface ContentResponse {
  content: string;
  application_id: string;
  receipt: string;
  meta?: { trial?: boolean; assets_served_today?: number | null };
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  page_size: number;
  meta?: { trial?: boolean };
}

export interface AiTag {
  slug: string;
  name: string;
}

export interface DomainGroup {
  parent_name: string;
  parent_slug: string;
  children: { child_name: string; child_slug: string }[];
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

export function authHeaders(cfg: SparkConfig): Record<string, string> {
  const h: Record<string, string> = { Accept: "application/json" };
  if (cfg.apiKey) h["X-API-Key"] = cfg.apiKey;
  return h;
}

async function parseErrorDetail(res: Response): Promise<Record<string, unknown>> {
  const raw: unknown = await res.json().catch(() => null);
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return typeof body.detail === "object" && body.detail !== null
    ? (body.detail as Record<string, unknown>)
    : body;
}

export async function sparkApi<T = unknown>(
  cfg: SparkConfig,
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {}
): Promise<T> {
  const url = `${cfg.apiUrl}${path}`;
  const res = await fetch(
    url,
    init.method === "POST"
      ? {
          method: "POST",
          headers: { ...authHeaders(cfg), "Content-Type": "application/json" },
          body: JSON.stringify(init.body ?? {}),
        }
      : { headers: authHeaders(cfg) }
  );

  if (res.status === 401) {
    const detail = await parseErrorDetail(res);
    const signupUrl =
      typeof detail.signup_url === "string" && detail.signup_url
        ? detail.signup_url
        : "https://spark.entire.vc/create";
    throw new Error(`Spark API key invalid. Get your key: ${signupUrl}`);
  }
  if (res.status === 402) {
    throw new Error("This is a paid asset and your account has not purchased it: https://spark.entire.vc");
  }
  if (res.status === 429) {
    const detail = await parseErrorDetail(res);
    if (typeof detail.reset_at !== "string" || !detail.reset_at) {
      throw new Error("Rate limit exceeded. Try again later.");
    }
    const limit = detail.limit ?? 100;
    const parts = [`Daily limit reached (${limit} assets/day). Resets at ${detail.reset_at}.`];
    if (typeof detail.topup_url === "string" && detail.topup_url) {
      parts.push(`Top up: ${detail.topup_url}`);
    } else if (typeof detail.signup_url === "string" && detail.signup_url) {
      parts.push(`Get an API key for higher limits: ${detail.signup_url}`);
    } else {
      parts.push("Top up: https://spark.entire.vc");
    }
    throw new Error(parts.join(" "));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`Spark API ${res.status}: ${text}`);
  }
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function assetUrl(cfg: SparkConfig, asset: { type: string; slug: string }): string {
  const slug = TYPE_SLUG[asset.type] || "assets";
  return `${cfg.siteUrl}/${slug}/${asset.slug}`;
}

/** Render the original/gate endpoint pair. Empty array when the asset carries none. */
export function formatEndpoints(e: AssetEndpoints | undefined, indent: string): string[] {
  if (!e) return [];
  const lines = ["Endpoints:"];
  if (e.original.url) {
    const kind = e.original.kind === "hosted" ? "hosted" : "self-host";
    lines.push(`${indent}original (${kind}): ${e.original.url}`);
  }
  if (e.gate) {
    lines.push(
      `${indent}gate (billed, via Entire VC): ${e.gate.url} — API key: ${e.gate.signup_url}`
    );
  }
  // Only the header would remain if the asset has neither a source url nor a gate entry.
  return lines.length > 1 ? lines : [];
}

/**
 * The `Outcomes:` line. It replaces `Rating: 0.0/5 (0)`, which read as a verdict of
 * zero on assets nobody had reported on. An API that predates the field still gets a
 * true line: no reports is what it has.
 */
export function formatOutcomes(a: AssetListItem): string {
  return a.outcomes?.line || "Outcomes: no reports yet";
}

export function formatAssetSummary(cfg: SparkConfig, a: AssetListItem): string {
  const badges = [a.is_featured ? "Featured" : "", a.is_verified ? "Verified" : ""]
    .filter(Boolean)
    .join(", ");
  const badgeStr = badges ? ` [${badges}]` : "";

  return [
    `**${a.title}**${badgeStr}`,
    `Score: ${a.combo_score?.toFixed(2) ?? "N/A"} | Downloads: ${a.downloads_count}`,
    formatOutcomes(a),
    `${a.short_description}`,
    `Price: ${a.pricing_type === "free" ? "Free" : `${a.price_credits} EVC`}`,
    a.ai_tags.length ? `AI Models: ${a.ai_tags.join(", ")}` : "",
    a.domain_tags.length
      ? `Domains: ${a.domain_tags.map((d) => d.child_name).join(", ")}`
      : "",
    `URL: ${assetUrl(cfg, a)}`,
    ...formatEndpoints(a.endpoints, "  "),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The description a detail view prints — same fallback as the hosted server
 * (`app/services/mcp_content.py::description_text`): most `ag-*` skills have an empty
 * README-derived `description_md`.
 */
export function descriptionText(a: Asset): string {
  return (
    a.description_md ||
    a.long_jtbd_description ||
    a.short_geo_description ||
    a.short_description ||
    ""
  );
}

export function formatAssetFull(cfg: SparkConfig, a: Asset): string {
  const sections: string[] = [
    `# ${a.title}`,
    "",
    `**Type:** ${a.type}`,
    `**Outcomes:** ${formatOutcomes(a).replace(/^Outcomes: /, "")}`,
    `**Downloads:** ${a.downloads_count}`,
    `**Price:** ${a.pricing_type === "free" ? "Free" : `${a.price_credits} EVC`}`,
    `**Version:** ${a.version}`,
    `**URL:** ${assetUrl(cfg, a)}`,
  ];

  if (a.ai_tags.length) {
    sections.push(`**AI Models:** ${a.ai_tags.join(", ")}`);
  }
  if (a.domain_tags.length) {
    sections.push(`**Domains:** ${a.domain_tags.map((d) => d.child_name).join(", ")}`);
  }
  if (a.external_source_name) {
    sections.push(
      `**Source:** ${a.external_source_name}${a.external_source_url ? ` (${a.external_source_url})` : ""}`
    );
  }

  const endpointLines = formatEndpoints(a.endpoints, "- ");
  if (endpointLines.length) {
    sections.push("", "## Endpoints", "", ...endpointLines.slice(1));
  }

  sections.push("", "## Description", "", descriptionText(a));

  if (a.inline_content) {
    sections.push("", "## Content", "", a.inline_content);
  }

  if (a.chain_steps?.length) {
    sections.push("", "## Prompt Chain Steps");
    for (const step of a.chain_steps.sort((x, y) => x.order - y.order)) {
      sections.push("", `### Step ${step.order}: ${step.title}`, "", step.content);
    }
  }

  if (a.bundle_items?.length) {
    sections.push("", "## Bundle Contents");
    for (const item of a.bundle_items) {
      sections.push(`- **${item.asset_title}** (${item.asset_type}) — ${item.role}`);
    }
  }

  if (a.files?.length) {
    sections.push("", "## Files");
    for (const f of a.files) {
      sections.push(`- ${f.filename} (${(f.size_bytes / 1024).toFixed(1)} KB)`);
    }
  }

  return sections.join("\n");
}

export function trialFooter(count: number, isTrial: boolean): string {
  if (!isTrial) return "";
  return `\n\n⚠️ Trial mode — showing ${count}/5 results. Set SPARK_API_KEY for full access: https://spark.entire.vc/create`;
}
