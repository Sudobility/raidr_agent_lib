/**
 * One run: for each chosen site, the agent loop and then result extraction,
 * streamed as AI SDK–shaped data parts. Shared by raidr_agent_api (cloud runs:
 * ShapeShyft + raidr's hosted UTCP endpoint) and the app (local runs: the user's own
 * LLM key + direct site calls).
 *
 * Per site (at most `concurrency` sites at once):
 *   1. load its context (manifest, tool auth, page routes) and rank its
 *      tools against the request, the tools `prepare` chose first;
 *   2. loop: the `plan` step picks up to 3 calls → each runs through the
 *      {@link SiteConnector}'s session → the result goes into `history` —
 *      until the planner says done or `maxSteps` rounds have run;
 *   3. the `extract` step turns the successful responses into result cards,
 *      each pointing at its item in a response (`ref`); the card's page URL
 *      is built from the site's routes and that item ({@link buildPageUrl}).
 * Then, for `single`/`best` requests, `pick-best` chooses one result
 * (`data-best`).
 *
 * The site token arrives with the run, is handed to the connector, and goes
 * nowhere else: not into parts, history, the model input or `onCall`.
 *
 * RN-safe: no Node imports, no `URL` class (React Native's is incomplete).
 */
import {
  type ApiManifest,
  type ApiManifestTool,
  MAX_UPSTREAM_BYTES,
  parseHttpUrl,
} from '@sudobility/raidr_types';
import type {
  AgentStep,
  BestData,
  CallData,
  RaidrAgentDataParts,
  ResultGroup,
  ResultItem,
  ResultSource,
  RunRequest,
  SiteContext,
  SiteRunStatus,
} from '@sudobility/raidr_agent_types';
import { extractSchema, MAX_EXTRACTED, planSchema } from './schemas';

/** One item as the `extract` step answers it. */
type ExtractedItem = ReturnType<typeof extractSchema.parse>['items'][number];
import { randomId } from './ids';
import { buildPageUrl, toolEndpoint } from './pageUrl';
import {
  condenseBody,
  condenseChunks,
  dateWindow,
  relevanceTerms,
} from './condense';
import {
  MAX_AUTO_ITEMS,
  MAX_AUTO_PAGES,
  nextPageArgs,
  pageItems,
  pastWindow,
  withLargestPage,
} from './paging';
import {
  exampleQueriesSummary,
  introspectionArguments,
  isGraphqlTool,
  summarizeSchema,
} from './graphql';
import { dedupeResults, pickBest } from './steps';

/** Most tools shown to the planner per site. */
export const MAX_TOOLS = 40;
/** Most characters of excerpts sent in one `extract` call. */
export const EXTRACT_BATCH_CHARS = 32_000;
/** `extract` calls in flight per site. */
const EXTRACT_CONCURRENCY = 3;
/** Most results one site contributes to a run. */
export const MAX_SITE_RESULTS = 60;
/**
 * Time a site's pages may take to be read into cards. Past it no further
 * batch is started: the cards read so far are the site's answer.
 */
export const EXTRACT_BUDGET_MS = 90_000;
/** Most characters of one response kept for the planner and the extractor. */
export const EXCERPT_BYTES = 16_000;

/** Every model decision. Returns the model's (untrusted) structured output. */
export interface AiTransport {
  invoke(step: AgentStep, input: Record<string, unknown>): Promise<unknown>;
}

/** Where manifests come from (what {@link DirectSiteConnector} needs). */
export interface SiteCatalog {
  manifest(apiHost: string): Promise<ApiManifest>;
}

/** Where site contexts come from: `GET /sites/:apiHost/context`, cached by the caller. */
export interface SiteContextSource {
  context(apiHost: string): Promise<SiteContext>;
}

/**
 * A site's context from either kind of catalog. A bare {@link SiteCatalog}
 * gives no tool auth and no routes (so no page URLs).
 */
export async function loadSiteContext(
  catalog: SiteContextSource | SiteCatalog,
  apiHost: string
): Promise<SiteContext> {
  if ('context' in catalog && typeof catalog.context === 'function')
    return catalog.context(apiHost);
  return {
    manifest: await (catalog as SiteCatalog).manifest(apiHost),
    toolAuth: {},
    routes: [],
  };
}

/** The outcome of one tool call. `text` is the response body (capped). */
export interface ToolCallResult {
  ok: boolean;
  /** Upstream HTTP status, when the site answered. */
  httpStatus?: number;
  text: string;
  /** The parsed JSON body, when the connector has it (else `text` is parsed). */
  body?: unknown;
}

/** An open connection to one site's tools. */
export interface ToolSession {
  callTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<ToolCallResult>;
  close(): Promise<void>;
}

/** Opens a {@link ToolSession} for a site, with the user's token when it needs one. */
export interface SiteConnector {
  /**
   * `wireNames` maps each tool's input names to the names its request sends
   * them under (see {@link toolWireNames}). A connector that calls through a
   * description naming inputs by their wire name (raidr's hosted UTCP manual)
   * needs it to place an argument the plan named by its input name.
   */
  open(
    apiHost: string,
    token?: string,
    wireNames?: ToolWireNames
  ): Promise<ToolSession>;
}

/** Per tool: input name → the query or header name the request sends it as. */
export type ToolWireNames = Record<string, Record<string, string>>;

/**
 * The inputs of each tool that travel under another name: a manifest tool
 * whose `request.query` is `{ q: "keyword" }` takes `q` and sends `keyword`.
 * Tools whose inputs all keep their name are left out.
 */
export function toolWireNames(
  tools: Array<{
    name: string;
    request?: {
      query?: Record<string, string>;
      headers?: Record<string, string>;
    };
  }>
): ToolWireNames {
  const out: ToolWireNames = {};
  for (const tool of tools) {
    const renamed: Record<string, string> = {};
    const maps = [tool.request?.query ?? {}, tool.request?.headers ?? {}];
    for (const map of maps) {
      for (const [field, wire] of Object.entries(map)) {
        if (field !== wire) renamed[field] = wire;
      }
    }
    if (Object.keys(renamed).length > 0) out[tool.name] = renamed;
  }
  return out;
}

/**
 * `args` with each input placed under its wire name, unless the wire name is
 * already given. Unchanged when the tool renames nothing.
 */
export function withWireNames(
  args: Record<string, unknown>,
  renamed: Record<string, string> | undefined
): Record<string, unknown> {
  if (!renamed) return args;
  const out: Record<string, unknown> = { ...args };
  for (const [field, wire] of Object.entries(renamed)) {
    if (!(field in out)) continue;
    if (!(wire in out)) out[wire] = out[field];
    delete out[field];
  }
  return out;
}

/** One data part of a run's stream (`data-<key>` of {@link RaidrAgentDataParts}). */
export type RunPart = {
  [K in keyof RaidrAgentDataParts]: {
    type: `data-${K}`;
    id?: string;
    data: RaidrAgentDataParts[K];
  };
}[keyof RaidrAgentDataParts];

/**
 * Receives the run's parts. An AI SDK `UIMessageStreamWriter` fits; so does
 * a plain callback object on the device.
 */
export interface RunWriter {
  write(part: RunPart): void;
}

export interface RunDeps {
  ai: AiTransport;
  /** Site contexts (a bare {@link SiteCatalog} works too, without page URLs). */
  catalog: SiteContextSource | SiteCatalog;
  connector: SiteConnector;
  /** Call id generator; defaults to a portable UUID v4. */
  newId?: () => string;
}

export interface RunOptions {
  /** Plan rounds per site (default 4). */
  maxSteps?: number;
  /** Sites run at once (default 4). */
  concurrency?: number;
  /** Called after every finished tool call, for persistence (no token, no body). */
  onCall?: (call: CallData) => void | Promise<void>;
  /** Stops planning new rounds once aborted; calls in flight finish. */
  signal?: { readonly aborted: boolean };
}

export interface SiteOutcome {
  apiHost: string;
  status: SiteRunStatus;
  error: string | null;
  /** Every call was refused with 401/403: signing in may help. */
  needsSignIn?: boolean;
}

export interface RunOutcome {
  sites: SiteOutcome[];
  results: ResultItem[];
  /** The chosen result of a `single`/`best` run, also sent as `data-best`. */
  best: BestData | null;
  /** Merged duplicates of an `all` run, also sent as `data-groups`. */
  groups: ResultGroup[];
}

/** Words of a text, for ranking tools against the request. */
function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w.length > 2)
  );
}

/**
 * A tool that can never return the content a user asked for, whatever the
 * request: analytics / telemetry / tracking beacons, consent and cookie
 * banners, sign-in / auth / captcha / one-time-code flows, page chrome
 * (syndicated header/footer content), and IP-geolocation / device lookups.
 * Recognised by name, conservatively: the patterns are anchored so they do
 * not catch content tools like `list_sessions`, `list_tracks` or
 * `get_author`. Such a tool is never worth offering the planner, and a site
 * whose only "searchable" tool is one of these cannot actually search, so it
 * should not be ranked as if it could (see {@link isContentlessTool} callers).
 */
const CONTENTLESS_RE =
  /(telemetry|analytics|pageview|(^|_)beacon(_|$)|(^|_)gtm(_|$)|(^|_)pixel(_|$)|consent|(^|_)cookie|(^|_)auth(n|enticate|enticat)?(_|$)|passwordless|(^|_)sign_?(in|up)(_|$)|(^|_)log_?(in|out)(_|$)|(^|_)mfa(_|$)|(^|_)otp(_|$)|captcha|recaptcha|challenge|(^|_)factor(_|$)|verify_email|verify_authn|syndicated|header_content|footer_content|(^|_)navigation(_|$)|geocode_ip|geo_?ip|ip_location|ip_address|device_type|approximate_location)/i;

/** Whether a tool can never return requested content (by name). See {@link CONTENTLESS_RE}. */
export function isContentlessTool(t: { name: string }): boolean {
  return CONTENTLESS_RE.test(t.name);
}

/** A tool that completes what the user is typing rather than searching. */
const SUGGEST_TOOL_RE =
  /suggest|autocomplete|auto_complete|typeahead|type_ahead/i;

/**
 * The tools worth showing the planner: `preferred` ones first (in their
 * order), then reads, then by overlap of the tool's name and description
 * with the request, capped at `MAX_TOOLS`. Contentless tools (analytics,
 * auth, page chrome, IP-geo — {@link isContentlessTool}) are dropped first:
 * they are never worth a call, and offering them only produces 200-with-no-
 * items or wasted auth attempts.
 */
export function rankTools(
  tools: ApiManifestTool[],
  text: string,
  preferred: string[] = []
): ApiManifestTool[] {
  const wanted = words(text);
  const score = (t: ApiManifestTool) => {
    let s = t.request.method === 'GET' ? 2 : 0;
    for (const w of words(`${t.name} ${t.description}`))
      if (wanted.has(w)) s += 3;
    // A tool that takes the user's own words can answer a request whose
    // words its description never mentions ("EDM shows in Miami" against
    // "search events by keyword"). Suggest/autocomplete tools take words
    // too but return completions, not results.
    if (searchParamOf(t) && !SUGGEST_TOOL_RE.test(t.name)) s += 6;
    // A page or feed the crawler proved lists results with one plain GET.
    const type = t.responseHints?.contentType;
    if (
      t.request.method === 'GET' &&
      (type === 'text/html' || type === 'application/rss+xml')
    )
      s += 4;
    return s;
  };
  const rank = (t: ApiManifestTool) => {
    const i = preferred.indexOf(t.name);
    return i < 0 ? preferred.length : i;
  };
  return tools
    .filter(t => !isContentlessTool(t))
    .map((t, i) => ({ t, i, s: score(t), p: rank(t) }))
    .sort((a, b) => a.p - b.p || b.s - a.s || a.i - b.i)
    .slice(0, MAX_TOOLS)
    .map(x => x.t);
}

/** A tool parameter that takes the user's words (`q`/`query`/`term`/`search`…). */
const SEARCH_PARAM_RE =
  /^(q|query|search|keywords?|term|text|search_?term|search_?query|search_?text|searchterm)$/i;

type ToolShape = { name: string; inputSchema?: unknown };

function schemaProps(t: ToolShape): Record<string, unknown> {
  return (
    ((t.inputSchema ?? {}) as { properties?: Record<string, unknown> })
      .properties ?? {}
  );
}

function schemaRequired(t: ToolShape): string[] {
  const r = ((t.inputSchema ?? {}) as { required?: unknown }).required;
  return Array.isArray(r) ? (r as string[]) : [];
}

/** The free-text search parameter a tool takes (`q`/`query`/`term`…), if any. */
export function searchParamOf(t: ToolShape): string | undefined {
  return Object.keys(schemaProps(t)).find(p => SEARCH_PARAM_RE.test(p));
}

/**
 * A resolver (autocomplete / typeahead) tool: it turns the user's words into
 * the entity ids or slugs a keyword-search tool needs. Many event and ticket
 * sites gate `search_events` behind one (`search_attractions` → attraction id),
 * so calling the search tool with a raw string returns 200-with-no-items.
 * Recognised by name — autocomplete/typeahead/suggest/lookup/resolve, or a
 * `search_<entity>` where the entity is an attraction/artist/location/venue/… —
 * and it must be callable with just the free-text term (no other required input
 * we cannot supply), so running it first is always safe.
 */
export function isResolverTool(t: ToolShape): boolean {
  const sp = searchParamOf(t);
  if (!sp) return false;
  const n = t.name.toLowerCase();
  const looksResolver =
    /auto.?complete|type.?ahead|sugg|lookup|resolve/.test(n) ||
    /(^|_)search_?(attraction|artist|performer|act|location|city|cities|venue|team|place|suggest)/.test(
      n
    );
  if (!looksResolver) return false;
  return schemaRequired(t).every(r => r === sp);
}

/**
 * The site's best resolver for this request, from the request-ranked tool list
 * so the most relevant one comes first (`search_attractions` for "Taylor
 * Swift"). Undefined when the site has none — then search runs unchanged.
 */
export function pickResolver<T extends ToolShape>(ranked: T[]): T | undefined {
  return ranked.find(isResolverTool);
}

/**
 * A tool call's body as JSON: the connector's parsed `body`, else `text`
 * parsed (a leading `HTTP 200` line, as raidr's hosted UTCP endpoint writes it, is
 * skipped). Undefined when it is not JSON or is over `MAX_UPSTREAM_BYTES`.
 */
export function parseCallBody(result: ToolCallResult): unknown {
  if (result.body !== undefined) return result.body;
  const text = result.text.replace(/^HTTP \d{3}\r?\n/, '');
  if (!text || text.length > MAX_UPSTREAM_BYTES) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON. A server-rendered page often embeds its results as schema.org
    // JSON-LD (<script type="application/ld+json">) — the same structured data
    // the site publishes for SEO, and a wall-proof source when the results XHR
    // is bot-walled. Surface those items so the planner/extractor can read them
    // like any results array.
    // A news or blog site's RSS/Atom feed is its list of latest entries.
    const entries = feedItems(text);
    if (entries.length > 0) return entries;
    // One or two items is a page describing itself (an Article naming the
    // page), not a list: its words carry the answer, so they go first.
    const items = jsonLdItems(text);
    if (items.length > SELF_DESCRIBING_ITEMS) return items;
    if (items.length > 0) {
      const self = pageOwnText(text);
      return self ? [self, ...items] : items;
    }
    // A server-rendered page with no structured data still lists its entries
    // as links (an event card, a product tile): read those.
    // The page's own words come first: a page that answers by itself (a
    // service's status, a venue's opening hours, a fare table) says so in its
    // text, and its links alone ("Report a problem", "FAQ") would lose that.
    const links = pageLinkItems(text);
    const own = pageOwnText(text);
    if (links.length > 0) return own ? [own, ...links] : links;
    // No links to read: a page drawn in the browser from data it carries
    // (USA.gov's search results sit in a `data-react-props` attribute).
    const embedded = embeddedListItems(text);
    if (embedded.length > 0) return own ? [own, ...embedded] : embedded;
    return own ? [own] : undefined;
  }
}

const EMBEDDED_ATTR_RE =
  /\bdata-(?:react-props|page|props|state)\s*=\s*(?:"([^"]{50,})"|'([^']{50,})')/gi;
const EMBEDDED_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
const EMBEDDED_NAME_KEYS = ['title', 'name', 'headline', 'label'];
const EMBEDDED_LINK_KEYS = ['url', 'href', 'link', 'permalink', 'path'];
const MIN_EMBEDDED_ITEMS = 3;
const MAX_EMBEDDED_ITEMS = 100;
const MAX_EMBEDDED_VALUE = 400;

/** One embedded entry cut to its own plain facts: markup dropped, long text cut. */
function embeddedEntry(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string') {
      const plain = feedText(value).slice(0, MAX_EMBEDDED_VALUE);
      if (plain) out[key] = plain;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The entries of a list a page carries as data for its own script to draw:
 * JSON in a `data-react-props` / `data-page` attribute or an
 * `application/json` script (Next.js, Rails, Inertia). The list is the
 * largest array of at least three objects that each have a name
 * (`title`/`name`/`headline`) and a link (`url`/`href`/`link`) and average
 * three or more plain values, which leaves out menus (a title and a link,
 * nothing else). Entries come back with their plain values only, at most
 * 100. Empty when the page carries no such list.
 */
export function embeddedListItems(
  html: string
): Array<Record<string, unknown>> {
  const blobs: string[] = [];
  for (const m of html.matchAll(EMBEDDED_ATTR_RE))
    blobs.push(feedText(m[1] ?? m[2] ?? ''));
  for (const m of html.matchAll(EMBEDDED_SCRIPT_RE)) blobs.push(m[1] ?? '');
  let best: Array<Record<string, unknown>> = [];
  let bestSize = 0;
  const has = (o: Record<string, unknown>, keys: string[]) =>
    keys.some(k => typeof o[k] === 'string' && (o[k] as string).length > 0);
  const visit = (node: unknown, depth: number) => {
    if (depth > 12 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      const objects = node.filter(
        (x): x is Record<string, unknown> =>
          !!x && typeof x === 'object' && !Array.isArray(x)
      );
      if (
        objects.length >= MIN_EMBEDDED_ITEMS &&
        objects.every(
          o => has(o, EMBEDDED_NAME_KEYS) && has(o, EMBEDDED_LINK_KEYS)
        )
      ) {
        const entries = objects.map(embeddedEntry);
        const values = entries.reduce((n, e) => n + Object.keys(e).length, 0);
        const size = entries.reduce((n, e) => n + JSON.stringify(e).length, 0);
        if (values / entries.length >= 3 && size > bestSize) {
          best = entries;
          bestSize = size;
        }
      }
      for (const x of node) visit(x, depth + 1);
      return;
    }
    for (const value of Object.values(node)) visit(value, depth + 1);
  };
  for (const blob of blobs) {
    if (blob.length > MAX_UPSTREAM_BYTES) continue;
    try {
      visit(JSON.parse(blob), 0);
    } catch {
      /* not JSON: skip */
    }
  }
  return best.slice(0, MAX_EMBEDDED_ITEMS);
}

/** At most this many JSON-LD items is a page about itself, not a listing. */
const SELF_DESCRIBING_ITEMS = 2;
const PAGE_MAIN_RE = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i;
const MAX_PAGE_TEXT = 1_000;
const MIN_PAGE_TEXT = 80;

/**
 * What a server-rendered page says for itself, as one record
 * `{ pageTitle, pageDescription?, pageText }`: its `<title>`, its meta
 * description and the start of its main text (`<main>` or `<article>` when it
 * has one, else the body without header, navigation and footer), cut to 1,000
 * characters. Undefined when that text is under 80 characters (a shell, a
 * redirect stub) or `html` is not a page.
 *
 * The keys are not a link entry's `title`/`url`/`text` on purpose: this record
 * is the page, to be read when the page itself answers the request, not one
 * more entry of its list.
 */
export function pageOwnText(html: string): Record<string, unknown> | undefined {
  if (!/<(html|body|main|article)\b/i.test(html)) return undefined;
  const clean = html.replace(/<!--[\s\S]*?-->/g, ' ');
  const pageTitle = feedText(
    /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(clean)?.[1] ?? ''
  );
  const metaTag =
    /<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*>/i.exec(clean)?.[0] ??
    '';
  const pageDescription = feedText(
    /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i
      .exec(metaTag)
      ?.slice(1)
      .find(Boolean) ?? ''
  );
  const body = clean.replace(PAGE_CHROME_RE, ' ');
  const main = PAGE_MAIN_RE.exec(body)?.[2] ?? body;
  const pageText = feedText(main).slice(0, MAX_PAGE_TEXT);
  if (pageText.length < MIN_PAGE_TEXT) return undefined;
  // Text that is serialized data, not prose: a page drawn by script whose
  // markup holds its JSON (USA.gov search gave `1 %{model}","other":"..."`).
  // It says nothing a reader could use.
  if (/"\s*:\s*["{[]/.test(pageText)) return undefined;
  return {
    ...(pageTitle ? { pageTitle } : {}),
    ...(pageDescription ? { pageDescription } : {}),
    pageText,
  };
}

const PAGE_CHROME_RE =
  /<(script|style|svg|noscript|head|header|nav|footer|template|iframe)\b[\s\S]*?<\/\1>/gi;
const PAGE_ANCHOR_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
const MIN_PAGE_LINKS = 5;
const MAX_PAGE_LINKS = 300;
const MAX_LINK_TEXT = 180;

/**
 * The entries a server-rendered page lists, read from its links: each link
 * outside the page's header, navigation and footer as `{ title, url, text }`,
 * where `text` is what follows the link up to the next one (a date, a venue, a
 * price). One entry per URL, at most 300; empty when the page has fewer than
 * five such links (a shell, an error page).
 */
export function pageLinkItems(html: string): Array<Record<string, unknown>> {
  if (!/<a\b/i.test(html) || !/<(html|body|div|main|section|ul)\b/i.test(html))
    return [];
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(PAGE_CHROME_RE, ' ');
  const plain = (markup: string) => feedText(markup).slice(0, MAX_LINK_TEXT);
  const anchors = Array.from(body.matchAll(PAGE_ANCHOR_RE));
  const byUrl = new Map<string, { title: string; url: string; text: string }>();
  anchors.forEach((match, index) => {
    const attrs = match[1] ?? '';
    const url = (/\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? '')
      .replace(/&amp;/g, '&')
      .trim();
    if (!url || /^(#|javascript:|mailto:|tel:)/i.test(url)) return;
    const inner = match[2] ?? '';
    const title =
      plain(inner) ||
      plain(/\balt\s*=\s*["']([^"']*)["']/i.exec(inner)?.[1] ?? '') ||
      plain(
        /\b(?:aria-label|title)\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? ''
      );
    const end = (match.index ?? 0) + match[0].length;
    const next =
      anchors[index + 1]?.index ?? Math.min(body.length, end + 2_000);
    // A cut inside a tag leaves its opening half: drop it.
    const text = plain(
      body.slice(end, Math.min(next, end + 2_000)).replace(/<[^>]*$/, '')
    );
    const seen = byUrl.get(url);
    if (!seen) {
      if (byUrl.size < MAX_PAGE_LINKS) byUrl.set(url, { title, url, text });
      return;
    }
    // A card often links twice (image, then heading): keep the fuller wording.
    if (title.length > seen.title.length) seen.title = title;
    if (text.length > seen.text.length) seen.text = text;
  });
  const items = Array.from(byUrl.values())
    .filter(item => item.title.length >= 3)
    .map(item => (item.text ? item : { title: item.title, url: item.url }));
  return items.length >= MIN_PAGE_LINKS ? items : [];
}

const FEED_ROOT_RE =
  /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*|<\?[^>]*\?>\s*)*<(?:rss|feed|rdf:RDF)\b/i;
const FEED_ENTRY_RE = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const MAX_FEED_ITEMS = 100;
const MAX_FEED_SUMMARY = 500;

/** XML text content as plain text: CDATA unwrapped, markup dropped, entities decoded. */
function feedText(raw: string): string {
  const decode = (v: string) =>
    v
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#0*39;|&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n: string) =>
        String.fromCodePoint(parseInt(n, 16))
      )
      .replace(/&nbsp;/g, ' ')
      .replace(/&[nm]dash;/g, '–')
      .replace(/&hellip;/g, '…')
      .replace(/&bull;/g, '•')
      .replace(/&middot;/g, '·')
      .replace(/&raquo;/g, '»')
      .replace(/&laquo;/g, '«')
      .replace(/&[lr]squo;/g, "'")
      .replace(/&[lr]dquo;/g, '"')
      .replace(/&amp;/g, '&');
  let text = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  // Escaped HTML (`&lt;p&gt;`) becomes markup once decoded, so strip after.
  text = decode(text).replace(/<[^>]+>/g, ' ');
  return decode(text).replace(/\s+/g, ' ').trim();
}

/**
 * The entries of an RSS 2.0, RSS 1.0 (RDF) or Atom feed as plain records
 * (`title`, `url`, `published`, `summary`, `author`, `categories`), at most
 * 100. Empty when `xml` is not a feed.
 */
export function feedItems(xml: string): Array<Record<string, unknown>> {
  if (!FEED_ROOT_RE.test(xml)) return [];
  const items: Array<Record<string, unknown>> = [];
  const tag = (body: string, names: string) =>
    new RegExp(`<(?:${names})\\b[^>]*>([\\s\\S]*?)<\\/(?:${names})>`, 'i').exec(
      body
    )?.[1];
  for (const match of xml.matchAll(FEED_ENTRY_RE)) {
    if (items.length >= MAX_FEED_ITEMS) break;
    const body = match[2] ?? '';
    const title = feedText(tag(body, 'title') ?? '');
    // RSS: <link>url</link>. Atom: <link href="url" rel="alternate"/>.
    const atomLinks = Array.from(
      body.matchAll(/<link\b([^>]*)\/?>/gi),
      m => m[1] ?? ''
    );
    const atomLink =
      atomLinks.find(a => /\brel\s*=\s*["']alternate["']/i.test(a)) ??
      atomLinks.find(a => !/\brel\s*=/i.test(a) && /\bhref\s*=/i.test(a));
    const href = atomLink
      ? /\bhref\s*=\s*["']([^"']+)["']/i.exec(atomLink)?.[1]
      : undefined;
    const url = feedText(href ?? tag(body, 'link') ?? tag(body, 'guid') ?? '');
    if (!title && !url) continue;
    const published = feedText(
      tag(body, 'pubDate|published|updated|dc:date') ?? ''
    );
    const summary = feedText(
      tag(body, 'description|summary|content:encoded|content') ?? ''
    ).slice(0, MAX_FEED_SUMMARY);
    const author = feedText(
      tag(body, 'dc:creator') ??
        tag(tag(body, 'author') ?? '', 'name') ??
        tag(body, 'author') ??
        ''
    );
    const categories = Array.from(
      body.matchAll(/<category\b([^>]*?)(?:\/>|>([\s\S]*?)<\/category>)/gi),
      m =>
        feedText(
          m[2] ?? /\bterm\s*=\s*["']([^"']+)["']/i.exec(m[1] ?? '')?.[1] ?? ''
        )
    ).filter(Boolean);
    items.push({
      ...(title ? { title } : {}),
      ...(url ? { url } : {}),
      ...(published ? { published } : {}),
      ...(summary ? { summary } : {}),
      ...(author ? { author } : {}),
      ...(categories.length > 0 ? { categories: categories.slice(0, 8) } : {}),
    });
  }
  return items;
}

const JSONLD_BLOCK_RE =
  /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
// schema.org content types worth returning as results (not WebSite / BreadcrumbList
// / Organization / SearchAction chrome).
const JSONLD_CONTENT_TYPE =
  /(^|[^A-Za-z])(Product|Offer|AggregateOffer|LocalBusiness|Store|Restaurant|FoodEstablishment|Hotel|LodgingBusiness|Event|MusicEvent|SportsEvent|Recipe|JobPosting|Place|TouristAttraction|Service|Course|Apartment|RealEstateListing|Residence|House|MedicalBusiness|Physician|Dentist|Hospital|Book|Movie|TVSeries|CreativeWork|Vehicle|Car|Article|NewsArticle|BlogPosting|Report|ScholarlyArticle|VideoObject|PodcastEpisode)([^A-Za-z]|$)/;
/** Most JSON-LD items collected from one page. */
const JSONLD_MAX_ITEMS = 200;

function ldTypeString(node: Record<string, unknown>): string {
  const t = node['@type'];
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) return t.filter(x => typeof x === 'string').join(' ');
  return '';
}

function collectJsonLd(node: unknown, out: unknown[], depth: number): void {
  if (depth > 6 || out.length >= JSONLD_MAX_ITEMS) return;
  if (Array.isArray(node)) {
    for (const n of node) collectJsonLd(n, out, depth + 1);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (Array.isArray(obj['@graph']))
    collectJsonLd(obj['@graph'], out, depth + 1);
  // ItemList: each itemListElement is usually a ListItem wrapping the real item.
  // A BreadcrumbList is the page's trail ("Home > Companies > Gmail"), not
  // its content: unwrapping it made a status page read as three breadcrumbs
  // and hid everything the page says.
  const ile = obj.itemListElement;
  if (Array.isArray(ile) && !/BreadcrumbList/.test(ldTypeString(obj))) {
    for (const el of ile) {
      if (el && typeof el === 'object' && 'item' in (el as object)) {
        const item = (el as Record<string, unknown>).item;
        if (item && typeof item === 'object') out.push(item);
      } else if (el && typeof el === 'object') {
        out.push(el);
      }
    }
  }
  // A standalone content item (e.g. a Product/LocalBusiness page, or one of
  // several in a listing) is itself a result.
  if (JSONLD_CONTENT_TYPE.test(ldTypeString(obj))) out.push(obj);
}

/**
 * schema.org items embedded in an HTML page's JSON-LD blocks, as a flat list the
 * extractor can read like any results array. Flattens `@graph`, unwraps
 * ItemList → itemListElement → ListItem.item, and keeps only content types
 * (Product, LocalBusiness, Event, Recipe, …), never WebSite/BreadcrumbList
 * chrome. Empty when the page has no usable JSON-LD.
 */
export function jsonLdItems(html: string): unknown[] {
  if (!html.includes('ld+json')) return [];
  const out: unknown[] = [];
  JSONLD_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JSONLD_BLOCK_RE.exec(html)) !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(m[1].trim()) as unknown;
    } catch {
      continue;
    }
    collectJsonLd(parsed, out, 0);
    if (out.length >= JSONLD_MAX_ITEMS) break;
  }
  return out.filter(saysSomething).slice(0, JSONLD_MAX_ITEMS);
}

/**
 * Whether a JSON-LD item carries anything besides its type, id, link and
 * image. A results page may list its entries as bare pointers
 * (`{ "@type": "WebPage", "url": "…/view?id=1" }`, as Talent.com does): twenty
 * of those look like a result list and say nothing, while the page's own
 * links carry the titles and descriptions.
 */
function saysSomething(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  return Object.keys(item).some(key => !JSONLD_POINTER_KEYS.has(key));
}

const JSONLD_POINTER_KEYS = new Set([
  '@type',
  '@id',
  '@context',
  'url',
  'image',
  'position',
  'mainEntityOfPage',
]);

/**
 * Only an absolute http(s) URL without credentials survives; anything else
 * (`javascript:`, relative, control characters) becomes empty. Spaces are
 * percent-encoded.
 */
export function safeUrl(url: string): string {
  const trimmed = url.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f<>"\\]/.test(trimmed)) return '';
  const parsed = parseHttpUrl(trimmed);
  if (!parsed || parsed.hasCredentials) return '';
  return trimmed.replace(/ /g, '%20');
}

/** A message safe to show and store: no token can be in it, but cap it anyway. */
export function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 300);
}

/** One successful response, kept for extraction and page URLs. */
interface KeptResponse {
  callId: string;
  /** Short id the extractor sees (`c1`), mapped back to `callId`. */
  ref: string;
  tool: string;
  endpoint: string;
  excerpt: string;
  /** Parsed JSON body (≤ `MAX_UPSTREAM_BYTES`), when it is JSON. */
  body: unknown;
}

/** The six W's the planner sees, without the classifier's bookkeeping. */
/** JSON with object keys sorted, so equal arguments give equal strings. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0
          )
        )
      : v
  );
}

/** Most GraphQL endpoints introspected per site and run. */
const MAX_GRAPHQL_ENDPOINTS = 2;
/** How long an introspected schema summary is reused (per site endpoint). */
const GRAPHQL_SCHEMA_TTL_MS = 60 * 60 * 1000;
const graphqlSchemaCache = new Map<string, { at: number; summary: string }>();

/**
 * Schema summaries for the GraphQL tools among `tools`, by tool name: one
 * introspection per endpoint (cached an hour), sent through the tool itself.
 * A site that refuses introspection simply gets none; the planner then
 * introspects or gives up on its own.
 */
async function graphqlSchemas(
  apiHost: string,
  tools: ApiManifestTool[],
  session: ToolSession
): Promise<Record<string, string>> {
  const byTool: Record<string, string> = {};
  const byEndpoint = new Map<string, string | null>();
  for (const tool of tools.filter(isGraphqlTool)) {
    const endpoint = `${apiHost} ${toolEndpoint(tool)}`;
    if (!byEndpoint.has(endpoint)) {
      if (byEndpoint.size >= MAX_GRAPHQL_ENDPOINTS) continue;
      const cached = graphqlSchemaCache.get(endpoint);
      if (cached && Date.now() - cached.at < GRAPHQL_SCHEMA_TTL_MS) {
        byEndpoint.set(endpoint, cached.summary);
      } else {
        let summary: string | null = null;
        try {
          const result = await session.callTool(
            tool.name,
            introspectionArguments(tool)
          );
          if (result.ok) summary = summarizeSchema(parseCallBody(result));
        } catch {
          // No schema: the planner works without it.
        }
        byEndpoint.set(endpoint, summary);
        if (summary)
          graphqlSchemaCache.set(endpoint, { at: Date.now(), summary });
      }
    }
    // Introspection summary when the server allowed it; otherwise the real
    // operations recorded on the tool, so a server that blocks introspection
    // (or an endpoint past the introspection budget) is still usable.
    const summary = byEndpoint.get(endpoint) || exampleQueriesSummary(tool);
    if (summary) byTool[tool.name] = summary;
  }
  return byTool;
}

/** Markers of a bot-protection page (Akamai, PerimeterX, Cloudflare, Imperva, DataDome). */
const BOT_CHALLENGE =
  /(<title>\s*Challenge Validation|px-captcha|_pxCaptcha|perimeterx|cf-chl-|<title>\s*Just a moment|Attention Required! \| Cloudflare|Incapsula incident|Request unsuccessful\. Incapsula|captcha-delivery\.com|geo\.captcha-delivery|Pardon Our Interruption)/i;

/** Whether a response is a bot-protection challenge rather than the site's data. */
export function isBotChallenge(text: string): boolean {
  return BOT_CHALLENGE.test(text.slice(0, 20_000));
}

function intentDetails(intent: RunRequest['intent']) {
  return {
    what: intent.what ?? intent.intent,
    who: intent.who ?? null,
    how: intent.how ?? null,
    when: intent.when ?? null,
    where: intent.where ?? null,
  };
}

/** Run one site: plan → call → extract. Never throws; a failure fails the site. */
export async function runSite(
  site: RunRequest['sites'][number],
  input: RunRequest,
  writer: RunWriter,
  deps: RunDeps,
  options: RunOptions = {}
): Promise<{ outcome: SiteOutcome; results: ResultItem[] }> {
  const { apiHost } = site;
  const newId = deps.newId ?? randomId;
  let title = apiHost;
  const status = (
    state: SiteRunStatus,
    extra: {
      message?: string;
      resultCount?: number;
      needsSignIn?: boolean;
    } = {}
  ) =>
    writer.write({
      type: 'data-site-status',
      id: `site:${apiHost}`,
      data: { apiHost, title, status: state, ...extra },
    });

  let session: ToolSession | null = null;
  try {
    status('planning');
    const context = await loadSiteContext(deps.catalog, apiHost);
    const { manifest } = context;
    title = manifest.title;
    status('planning');
    const toolByName = new Map(manifest.tools.map(t => [t.name, t]));
    const preferred = (site.tools ?? []).filter(name => toolByName.has(name));
    const tools = rankTools(
      manifest.tools,
      `${input.request} ${input.intent.query}`,
      preferred
    );
    // A resolver/autocomplete tool the keyword search may depend on (see
    // isResolverTool). Run at most once, before the first bare keyword search.
    const resolver = pickResolver(tools);
    let resolverRan = false;
    session = await deps.connector.open(
      apiHost,
      site.token,
      toolWireNames(manifest.tools)
    );
    const schemas = await graphqlSchemas(apiHost, tools, session);
    const window = dateWindow(input.intent.when);
    const withLocation =
      input.intent.location_needed && input.location
        ? { location: input.location }
        : {};

    const history: Array<{
      tool: string;
      arguments: unknown;
      status: string;
      excerpt: string;
    }> = [];
    const responses: KeptResponse[] = [];
    /** HTTP statuses of the calls that reached the site. */
    const statuses: Array<number | undefined> = [];
    /** Calls already made (tool + arguments); models re-plan them anyway. */
    const made = new Set<string>();
    // Run a resolver (autocomplete) call: streamed and recorded like any call,
    // but kept out of `responses` — its output (entity ids/slugs) feeds the
    // planner through `history`, it is not an answer to extract into a card.
    const runResolver = async (
      open: ToolSession,
      resolverTool: ApiManifestTool,
      callArgs: Record<string, unknown>
    ): Promise<void> => {
      const name = resolverTool.name;
      const callId = newId();
      const running: CallData = {
        callId,
        apiHost,
        tool: name,
        arguments: callArgs,
        status: 'running',
      };
      writer.write({ type: 'data-call', id: `call:${callId}`, data: running });
      const started = Date.now();
      let done: CallData;
      try {
        const result = await open.callTool(name, callArgs);
        const blocked = isBotChallenge(result.text);
        const ok =
          result.ok &&
          !blocked &&
          (result.httpStatus === undefined || result.httpStatus < 400);
        statuses.push(result.httpStatus);
        const body = ok ? parseCallBody(result) : undefined;
        const excerpt = blocked
          ? "The site's bot protection refused this call (a challenge page, not data). Try another tool; repeating this one will not help."
          : body !== undefined
            ? condenseBody(body, EXCERPT_BYTES, window)
            : result.text.slice(0, EXCERPT_BYTES);
        history.push({
          tool: name,
          arguments: callArgs,
          status: String(result.httpStatus ?? (ok ? 'ok' : 'error')),
          excerpt,
        });
        done = {
          ...running,
          status: ok ? 'ok' : 'error',
          ...(result.httpStatus !== undefined
            ? { httpStatus: result.httpStatus }
            : {}),
          durationMs: Date.now() - started,
        };
      } catch (error) {
        statuses.push(undefined);
        history.push({
          tool: name,
          arguments: callArgs,
          status: 'error',
          excerpt: describeError(error),
        });
        done = {
          ...running,
          status: 'error',
          durationMs: Date.now() - started,
        };
      }
      writer.write({ type: 'data-call', id: `call:${callId}`, data: done });
      await options.onCall?.(done);
    };
    for (let step = 0; step < (options.maxSteps ?? 4); step++) {
      if (options.signal?.aborted) break;
      const planned = planSchema.safeParse(
        await deps.ai.invoke('plan', {
          request: input.request,
          intent: input.intent.intent,
          query: input.intent.query,
          ...intentDetails(input.intent),
          ...withLocation,
          ...(input.inputs && Object.keys(input.inputs).length > 0
            ? { inputs: input.inputs }
            : {}),
          ...(preferred.length > 0 ? { preferredTools: preferred } : {}),
          site: { title, apiHost, description: manifest.description },
          tools: tools.map(t => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
          ...(Object.keys(schemas).length > 0
            ? { graphqlSchemas: schemas }
            : {}),
          // A snapshot: the array keeps growing after this call.
          history: [...history],
        })
      );
      if (
        !planned.success ||
        planned.data.done ||
        planned.data.calls.length === 0
      )
        break;
      status('calling');
      let fresh = 0;
      for (const call of planned.data.calls) {
        let args: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(call.arguments) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            args = parsed as Record<string, unknown>;
        } catch {
          history.push({
            tool: call.tool,
            arguments: call.arguments,
            status: 'error',
            excerpt: 'arguments were not valid JSON',
          });
          continue;
        }
        const key = `${call.tool} ${canonicalJson(args)}`;
        if (made.has(key)) continue;
        made.add(key);
        fresh++;
        const tool = toolByName.get(call.tool);
        if (!tool) {
          history.push({
            tool: call.tool,
            arguments: args,
            status: 'error',
            excerpt: 'no such tool',
          });
          continue;
        }
        const open = session;
        // Autocomplete-first: if this is a bare keyword search and the site has
        // a resolver that has not run yet, run the resolver with the search
        // term first, so the next planning step can turn the user's words into
        // the ids the search needs (many event/ticket sites gate search on it).
        // The search is dropped from `made` so the planner can reissue it with
        // the resolved value — or retry it as-is once the resolver has run.
        const toolSearchParam = searchParamOf(tool);
        const resolverParam = resolver ? searchParamOf(resolver) : undefined;
        if (resolver && call.tool === resolver.name) {
          resolverRan = true; // the planner chose the resolver itself
        } else if (
          resolver &&
          resolverParam &&
          !resolverRan &&
          toolSearchParam
        ) {
          resolverRan = true;
          const raw = args[toolSearchParam];
          const term =
            typeof raw === 'string' && raw.trim() ? raw : input.intent.query;
          const resolverArgs: Record<string, unknown> = {
            [resolverParam]: term,
          };
          const rkey = `${resolver.name} ${canonicalJson(resolverArgs)}`;
          made.delete(key); // let the planner reissue this search next step
          if (!made.has(rkey)) {
            made.add(rkey);
            await runResolver(open, resolver, resolverArgs);
          }
          continue;
        }
        // One call: streamed to the UI, recorded, kept for extraction.
        // `page` > 1 marks a page the runner followed itself.
        const execute = async (
          callArgs: Record<string, unknown>,
          page: number
        ): Promise<unknown> => {
          const callId = newId();
          const running: CallData = {
            callId,
            apiHost,
            tool: call.tool,
            arguments: callArgs,
            status: 'running',
          };
          writer.write({
            type: 'data-call',
            id: `call:${callId}`,
            data: running,
          });
          const started = Date.now();
          let done: CallData;
          let kept: unknown;
          try {
            const result = await open.callTool(call.tool, callArgs);
            // A bot-protection page is a refusal, whatever its status.
            const blocked = isBotChallenge(result.text);
            const ok =
              result.ok &&
              !blocked &&
              (result.httpStatus === undefined || result.httpStatus < 400);
            done = {
              ...running,
              status: ok ? 'ok' : 'error',
              ...(result.httpStatus !== undefined
                ? { httpStatus: result.httpStatus }
                : {}),
              durationMs: Date.now() - started,
            };
            statuses.push(result.httpStatus);
            const body = ok ? parseCallBody(result) : undefined;
            // Condensed: cursors first, long strings cut, items outside the
            // request's dates blanked (positions kept), so the model sees
            // what matters of a page that would not fit.
            const excerpt = blocked
              ? "The site's bot protection refused this call (a challenge page, not data). Try another tool; repeating this one will not help."
              : body !== undefined
                ? condenseBody(body, EXCERPT_BYTES, window)
                : result.text.slice(0, EXCERPT_BYTES);
            history.push({
              tool: call.tool,
              arguments: callArgs,
              status: String(result.httpStatus ?? (ok ? 'ok' : 'error')),
              // A followed page is summarised for the planner; extraction
              // still reads all of it.
              excerpt:
                page > 1 && ok
                  ? `page ${page}, followed automatically: ${pageItems(body).length} items`
                  : excerpt,
            });
            if (ok) {
              responses.push({
                callId,
                ref: `c${responses.length + 1}`,
                tool: call.tool,
                endpoint: toolEndpoint(tool),
                excerpt,
                body,
              });
              kept = body ?? null;
            }
          } catch (error) {
            statuses.push(undefined);
            done = {
              ...running,
              status: 'error',
              durationMs: Date.now() - started,
            };
            history.push({
              tool: call.tool,
              arguments: callArgs,
              status: 'error',
              excerpt: describeError(error),
            });
          }
          writer.write({ type: 'data-call', id: `call:${callId}`, data: done });
          await options.onCall?.(done);
          return kept;
        };

        // The first page, as large as the tool allows; then every next
        // page that can still hold matches, up to the caps.
        const firstArgs = withLargestPage(tool, args);
        let body = await execute(firstArgs, 1);
        let pageArgs = firstArgs;
        let collected = body === undefined ? 0 : pageItems(body).length;
        for (let page = 2; page <= MAX_AUTO_PAGES; page++) {
          if (body === undefined || options.signal?.aborted) break;
          if (pastWindow(body, window) || collected >= MAX_AUTO_ITEMS) break;
          const next = nextPageArgs(tool, pageArgs, body);
          if (!next) break;
          const nextKey = `${call.tool} ${canonicalJson(next)}`;
          if (made.has(nextKey)) break;
          made.add(nextKey);
          pageArgs = next;
          body = await execute(next, page);
          if (body !== undefined) collected += pageItems(body).length;
        }
      }
      // Only repeats this round: the planner has nothing new to try.
      if (fresh === 0) break;
    }

    if (responses.length === 0) {
      const failedAll = history.length > 0;
      const needsSignIn =
        statuses.length > 0 && statuses.every(s => s === 401 || s === 403);
      const message = needsSignIn
        ? 'The site asked to sign in'
        : failedAll
          ? "The site's API did not answer"
          : 'Nothing on this site matched';
      status(failedAll ? 'failed' : 'done', {
        message,
        resultCount: 0,
        ...(needsSignIn ? { needsSignIn } : {}),
      });
      return {
        outcome: {
          apiHost,
          status: failedAll ? 'failed' : 'done',
          error: failedAll ? message : null,
          ...(needsSignIn ? { needsSignIn } : {}),
        },
        results: [],
      };
    }

    status('extracting');
    // Every page that came back, each as excerpts that together show all of
    // its items, extracted in parallel batches: a long list is read whole,
    // not just its first screen.
    const terms = relevanceTerms([
      input.request,
      input.intent.query,
      input.intent.what,
    ]);
    const excerpts = responses.flatMap(r =>
      (r.body !== undefined
        ? condenseChunks(r.body, EXCERPT_BYTES, window, terms)
        : [r.excerpt]
      ).map(excerpt => ({
        callId: r.ref,
        tool: r.tool,
        endpoint: r.endpoint,
        excerpt,
      }))
    );
    const batches: Array<typeof excerpts> = [];
    for (const piece of excerpts) {
      const last = batches[batches.length - 1];
      const size = last?.reduce((n, p) => n + p.excerpt.length, 0) ?? Infinity;
      if (last && size + piece.excerpt.length <= EXTRACT_BATCH_CHARS)
        last.push(piece);
      else batches.push([piece]);
    }
    const extractInput = {
      request: input.request,
      resultKind: input.intent.resultKind,
      query: input.intent.query,
      what: input.intent.what ?? input.intent.intent,
      how: input.intent.how ?? null,
      when: input.intent.when ?? null,
      where: input.intent.where ?? null,
      ...(input.inputs && Object.keys(input.inputs).length > 0
        ? { inputs: input.inputs }
        : {}),
      ...withLocation,
      site: { title, apiHost },
      // Cards are written in the user's language (the request's).
      ...(input.intent.language ? { language: input.intent.language } : {}),
      // Models default to about ten cards; the run wants the whole list.
      completeness: `Return every matching item in these excerpts (there may be more than 10; up to ${MAX_EXTRACTED}), not a selection.`,
    };
    const answers: ExtractedItem[] = [];
    const extractStart = Date.now();
    for (let i = 0; i < batches.length; i += EXTRACT_CONCURRENCY) {
      // Ten pages of a bookshop's search are dozens of excerpts, each a
      // model call: reading them all took longer than a run lasts and the
      // site showed nothing. A site shows at most MAX_SITE_RESULTS cards,
      // so reading stops once that many are found, or when its time is up.
      if (
        new Set(answers.map(a => a.title.trim().toLowerCase())).size >=
          MAX_SITE_RESULTS ||
        (i > 0 && Date.now() - extractStart >= EXTRACT_BUDGET_MS)
      )
        break;
      const round = await Promise.all(
        batches.slice(i, i + EXTRACT_CONCURRENCY).map(async batch => {
          const extracted = extractSchema.safeParse(
            await deps.ai.invoke('extract', {
              ...extractInput,
              responses: batch,
            })
          );
          return extracted.success ? extracted.data.items : [];
        })
      );
      answers.push(...round.flat());
    }
    const byRef = new Map<string, KeptResponse>();
    for (const r of responses) {
      byRef.set(r.ref, r);
      // A model that echoes the full call id is understood too.
      byRef.set(r.callId, r);
    }
    // One card per item: the same item read from two excerpts or pages
    // (same source path, or same title and first detail) counts once.
    const seenItems = new Set<string>();
    const unique = answers.filter(({ ref, title, fields }) => {
      const keys = [
        ref ? `${ref.callId} ${ref.itemPath}` : '',
        `${title.trim().toLowerCase()} ${fields[0]?.value ?? ''}`,
      ].filter(Boolean);
      if (keys.some(k => seenItems.has(k))) return false;
      keys.forEach(k => seenItems.add(k));
      return true;
    });
    const items: ResultItem[] = unique
      .slice(0, MAX_SITE_RESULTS)
      .map(({ ref, ...item }, i) => {
        const from = ref ? byRef.get(ref.callId) : undefined;
        const source: ResultSource | undefined =
          from && ref
            ? {
                callId: from.callId,
                tool: from.tool,
                endpoint: from.endpoint,
                itemPath: ref.itemPath,
              }
            : undefined;
        const pageUrl =
          source && from && from.body !== undefined
            ? buildPageUrl(
                context.routes,
                source,
                from.body,
                manifest.siteOrigins
              )
            : '';
        return {
          ...item,
          id: `${apiHost}:${i}`,
          apiHost,
          siteTitle: title,
          imageUrl: safeUrl(item.imageUrl),
          sourceUrl: safeUrl(item.sourceUrl),
          pageUrl: pageUrl ? safeUrl(pageUrl) : '',
          ...(source ? { source } : {}),
        };
      });
    for (const item of items)
      writer.write({
        type: 'data-result',
        id: `result:${item.id}`,
        data: item,
      });
    status('done', { resultCount: items.length });
    return {
      outcome: { apiHost, status: 'done', error: null },
      results: items,
    };
  } catch (error) {
    const message = describeError(error);
    status('failed', { message });
    return {
      outcome: { apiHost, status: 'failed', error: message },
      results: [],
    };
  } finally {
    await session?.close().catch(() => undefined);
  }
}

/**
 * Run every chosen site, `concurrency` at a time, then (for `single`/`best`
 * requests with results) pick the best one. Never throws for a site failure.
 * Results are in the order of `input.sites`, then extraction order.
 */
export async function runSites(
  input: RunRequest,
  writer: RunWriter,
  deps: RunDeps,
  options: RunOptions = {}
): Promise<RunOutcome> {
  for (const site of input.sites) {
    writer.write({
      type: 'data-site-status',
      id: `site:${site.apiHost}`,
      data: { apiHost: site.apiHost, title: site.apiHost, status: 'queued' },
    });
  }
  const queue = input.sites.map((site, index) => ({ site, index }));
  const done: Array<{ outcome: SiteOutcome; results: ResultItem[] }> = [];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      done[next.index] = await runSite(next.site, input, writer, deps, options);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(options.concurrency ?? 4, input.sites.length) },
      worker
    )
  );
  const sites = done.filter(Boolean).map(d => d.outcome);
  const results = done.filter(Boolean).flatMap(d => d.results);

  let best: BestData | null = null;
  const selection = input.intent.selection ?? 'all';
  if (selection !== 'all' && results.length > 0 && !options.signal?.aborted) {
    best = await pickBest(deps.ai, {
      request: input.request,
      intent: input.intent,
      results,
    });
    if (best) writer.write({ type: 'data-best', id: 'best', data: best });
  }
  // `all` lists everything, so the same thing from two sites shows once.
  let groups: ResultGroup[] = [];
  if (selection === 'all' && results.length > 1 && !options.signal?.aborted) {
    groups = await dedupeResults(deps.ai, {
      request: input.request,
      intent: input.intent,
      results,
    });
    if (groups.length > 0)
      writer.write({ type: 'data-groups', id: 'groups', data: { groups } });
  }
  return { sites, results, best, groups };
}
