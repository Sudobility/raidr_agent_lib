import { describe, expect, it } from 'vitest';
import type { ApiManifest, ApiManifestTool } from '@sudobility/raidr_types';
import type { AgentStep, RunRequest } from '@sudobility/raidr_agent_types';
import {
  isBotChallenge,
  toolWireNames,
  withWireNames,
  isContentlessTool,
  feedItems,
  pageLinkItems,
  pageOwnText,
  embeddedListItems,
  jsonLdItems,
  isResolverTool,
  type AiTransport,
  MAX_TOOLS,
  pickResolver,
  rankTools,
  runSites,
  safeUrl,
  searchParamOf,
  type SiteCatalog,
  type SiteConnector,
  parseCallBody,
  toAgentIntent,
  randomId,
} from './index';

const tool = (
  name: string,
  method = 'GET',
  description = ''
): ApiManifestTool =>
  ({
    name,
    description,
    inputSchema: { type: 'object', properties: {} },
    request: { method, pathTemplate: `/${name}` },
  }) as ApiManifestTool;

const manifest = {
  apiHost: 'api.recipes.example',
  title: 'Recipes Example',
  description: 'Recipes',
  siteOrigins: ['https://recipes.example'],
  auth: { style: 'bearer' },
  tools: [
    tool('search_recipes', 'GET', 'Search recipes'),
    tool('get_recipe'),
    tool('delete_account', 'DELETE'),
  ],
} as unknown as ApiManifest;

const input: RunRequest = {
  request: 'Give me a recipe for pad thai',
  intent: {
    location_needed: false,
    intent: 'recipe',
    labels: ['recipes'],
    slots: [],
    resultKind: 'recipe',
    query: 'pad thai',
    what: 'find a recipe',
    who: null,
    how: null,
    when: null,
    where: null,
    why: null,
    selection: 'all',
  },
  sites: [{ apiHost: 'api.recipes.example', token: 'secret-site-token' }],
};

/** Scripted AI: plan answers in order, then extraction. */
function ai(
  plans: unknown[],
  items: unknown[] = []
): AiTransport & {
  seen: Array<{ step: AgentStep; input: Record<string, unknown> }>;
} {
  const seen: Array<{ step: AgentStep; input: Record<string, unknown> }> = [];
  return {
    seen,
    async invoke(step, payload) {
      seen.push({ step, input: payload });
      if (step === 'plan') return plans.shift() ?? { done: true, calls: [] };
      return { items };
    },
  };
}

const catalog: SiteCatalog = { manifest: async () => manifest };

function sites(
  answer: (
    tool: string,
    args: Record<string, unknown>
  ) => { ok: boolean; httpStatus?: number; text: string }
) {
  const opened: Array<string | undefined> = [];
  const connector: SiteConnector = {
    async open(_host, token) {
      opened.push(token);
      return {
        callTool: async (name, args) => answer(name, args),
        close: async () => undefined,
      };
    },
  };
  return { connector, opened };
}

function collector() {
  const parts: Array<{ type: string; id?: string; data: any }> = [];
  return { parts, writer: { write: (p: any) => void parts.push(p) } };
}

describe('rankTools', () => {
  it('puts reads and matching tools first and caps the list', () => {
    const tools = [
      tool('delete_account', 'DELETE'),
      tool('list_orders'),
      tool('search_recipes', 'GET', 'Search recipes by name'),
    ];
    expect(
      rankTools(tools, 'recipe for pad thai recipes').map(t => t.name)[0]
    ).toBe('search_recipes');
    expect(
      rankTools(
        Array.from({ length: 60 }, (_, i) => tool(`t${i}`)),
        'x'
      )
    ).toHaveLength(MAX_TOOLS);
  });

  it('drops contentless tools so the planner never sees them', () => {
    const tools = [
      tool('create_listingdisplay_handlers_telemetry', 'POST'),
      tool('get_ip_location'),
      tool('verify_authn_factor', 'POST'),
      tool('list_home_on_load_syndicated'),
      tool('search_products', 'GET', 'Search products'),
    ];
    expect(rankTools(tools, 'washing machine').map(t => t.name)).toEqual([
      'search_products',
    ]);
  });
});

describe('contentless tool detection', () => {
  const t = (name: string): { name: string } => ({ name });
  it('flags analytics / auth / chrome / geo-IP tools', () => {
    for (const n of [
      'create_listingdisplay_handlers_telemetry',
      'track_analytics_event',
      'get_authn',
      'authenticate_user',
      'verify_authn_factor',
      'get_factor_verification',
      'send_passwordless_email',
      'solve_captcha',
      'geocode_ip',
      'get_ip_address',
      'get_device_type',
      'get_approximate_location',
      'list_en_generic_content_footer_v2_syndicated_footer_content',
    ])
      expect(isContentlessTool(t(n)), n).toBe(true);
  });
  it('does not flag real content tools with lookalike substrings', () => {
    for (const n of [
      'list_sessions',
      'list_tracks',
      'get_author',
      'search_products',
      'list_class_sections',
      'get_recipe',
      'search_events',
      'list_providers_by_location',
    ])
      expect(isContentlessTool(t(n)), n).toBe(false);
  });
});

describe('resolver detection (autocomplete-first)', () => {
  const stool = (
    name: string,
    props: Record<string, unknown>,
    required?: string[]
  ): ApiManifestTool =>
    ({
      name,
      description: name,
      inputSchema: {
        type: 'object',
        properties: props,
        ...(required ? { required } : {}),
      },
      request: { method: 'GET', pathTemplate: `/${name}` },
    }) as ApiManifestTool;

  it('finds the free-text search parameter', () => {
    expect(searchParamOf(stool('search_events', { q: {} }))).toBe('q');
    expect(searchParamOf(stool('f', { query: {} }))).toBe('query');
    expect(searchParamOf(stool('f', { id: {} }))).toBeUndefined();
  });

  it('treats autocomplete/entity-lookup tools as resolvers, real searches not', () => {
    expect(isResolverTool(stool('search_attractions', { q: {} }))).toBe(true);
    expect(isResolverTool(stool('autocomplete', { query: {} }))).toBe(true);
    expect(isResolverTool(stool('search_locations', { term: {} }))).toBe(true);
    // The actual keyword search is not a resolver.
    expect(isResolverTool(stool('search_events', { q: {} }))).toBe(false);
    expect(isResolverTool(stool('search_products', { q: {} }))).toBe(false);
    // A resolver-named tool we cannot call with just the term is not safe to run.
    expect(
      isResolverTool(stool('search_attractions', { q: {} }, ['q', 'cityId']))
    ).toBe(false);
  });

  it('picks the most relevant resolver, none when the site has none', () => {
    expect(
      pickResolver([
        stool('search_events', { q: {} }),
        stool('search_attractions', { q: {} }),
      ])?.name
    ).toBe('search_attractions');
    expect(pickResolver([stool('search_events', { q: {} })])).toBeUndefined();
  });

  const resolverManifest = (tools: ApiManifestTool[]) =>
    ({
      apiHost: 'eventim.example',
      title: 'Eventim',
      description: 'Tickets',
      siteOrigins: ['https://eventim.example'],
      auth: { style: 'none' },
      tools,
    }) as unknown as ApiManifest;

  const ticketInput: RunRequest = {
    request: 'Taylor Swift concert tickets',
    intent: {
      location_needed: false,
      intent: 'tickets',
      labels: ['tickets', 'concerts'],
      slots: [],
      resultKind: 'event',
      query: 'Taylor Swift',
      what: 'find concert tickets',
      who: null,
      how: null,
      when: null,
      where: null,
      why: null,
      selection: 'all',
    },
    sites: [{ apiHost: 'eventim.example' }],
  };

  function recordingConnector() {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const connector: SiteConnector = {
      async open() {
        return {
          callTool: async (name, args) => {
            calls.push({ name, args });
            const body =
              name === 'search_attractions'
                ? { attractions: [{ id: 'ts-1', name: 'Taylor Swift' }] }
                : {
                    events: [{ id: 'e1', name: 'The Eras Tour', url: 'eras' }],
                  };
            return {
              ok: true,
              httpStatus: 200,
              text: `HTTP 200\n${JSON.stringify(body)}`,
            };
          },
          close: async () => undefined,
        };
      },
    };
    return { connector, calls };
  }

  it('runs the resolver before a bare keyword search, forwarding the term', async () => {
    const model = ai(
      [
        {
          done: false,
          calls: [{ tool: 'search_events', arguments: '{"q":"Taylor Swift"}' }],
        },
        {
          done: false,
          calls: [
            {
              tool: 'search_events',
              arguments: '{"q":"Taylor Swift","attractionId":"ts-1"}',
            },
          ],
        },
      ],
      [
        {
          title: 'The Eras Tour',
          summary: 's',
          ref: { callId: 'c1', itemPath: 'events[0]' },
        },
      ]
    );
    const { connector, calls } = recordingConnector();
    const { writer } = collector();
    await runSites(ticketInput, writer, {
      ai: model,
      catalog: {
        manifest: async () =>
          resolverManifest([
            stool('search_attractions', { q: {} }),
            stool('search_events', { q: {} }),
          ]),
      },
      connector,
      newId: () => randomId(),
    });
    // The resolver ran first, with the user's term; the keyword search ran after.
    expect(calls.map(c => c.name)).toEqual([
      'search_attractions',
      'search_events',
    ]);
    expect(calls[0]!.args).toEqual({ q: 'Taylor Swift' });
    expect(calls[1]!.name).toBe('search_events');
  });

  it('leaves a site without a resolver unchanged', async () => {
    const model = ai(
      [
        {
          done: false,
          calls: [{ tool: 'search_events', arguments: '{"q":"Taylor Swift"}' }],
        },
      ],
      [
        {
          title: 'The Eras Tour',
          summary: 's',
          ref: { callId: 'c1', itemPath: 'events[0]' },
        },
      ]
    );
    const { connector, calls } = recordingConnector();
    const { writer } = collector();
    await runSites(ticketInput, writer, {
      ai: model,
      catalog: {
        manifest: async () =>
          resolverManifest([stool('search_events', { q: {} })]),
      },
      connector,
      newId: () => randomId(),
    });
    expect(calls.map(c => c.name)).toEqual(['search_events']);
  });
});

describe('runSites', () => {
  it('loops plan → calls → extract and streams status, calls and results', async () => {
    const model = ai(
      [
        {
          done: false,
          calls: [
            {
              tool: 'search_recipes',
              arguments: '{"q":"pad thai"}',
              reason: 'find',
            },
          ],
        },
        {
          done: false,
          calls: [
            { tool: 'get_recipe', arguments: '{"id":"9"}', reason: 'detail' },
          ],
        },
        { done: true, calls: [] },
      ],
      [
        {
          title: 'Easy Pad Thai',
          summary: 'Quick',
          imageUrl: 'javascript:alert(1)',
          sourceUrl: 'https://recipes.example/9',
          recipe: {
            ingredients: ['noodles'],
            steps: ['cook'],
            totalMinutes: 30,
            servings: 2,
          },
          fields: [],
        },
      ]
    );
    const { connector, opened } = sites(name => ({
      ok: true,
      httpStatus: 200,
      text:
        name === 'search_recipes' ? '[{"id":"9"}]' : '{"name":"Easy Pad Thai"}',
    }));
    const { parts, writer } = collector();
    const calls: unknown[] = [];
    let n = 0;
    const outcome = await runSites(
      input,
      writer,
      { ai: model, catalog, connector, newId: () => `id-${++n}` },
      { onCall: c => void calls.push(c) }
    );

    expect(outcome.sites).toEqual([
      { apiHost: 'api.recipes.example', status: 'done', error: null },
    ]);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({
      id: 'api.recipes.example:0',
      siteTitle: 'Recipes Example',
      imageUrl: '',
      sourceUrl: 'https://recipes.example/9',
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ callId: 'id-1', status: 'ok' });
    // The token reaches the connector and nothing else.
    expect(opened).toEqual(['secret-site-token']);
    expect(JSON.stringify(parts)).not.toContain('secret-site-token');
    expect(JSON.stringify(model.seen)).not.toContain('secret-site-token');
    // The second plan sees the first call's excerpt.
    expect((model.seen[1]!.input.history as unknown[]).length).toBe(1);
    const statuses = parts
      .filter(p => p.type === 'data-site-status')
      .map(p => p.data.status);
    expect(statuses[0]).toBe('queued');
    expect(statuses.at(-1)).toBe('done');
    expect(parts.filter(p => p.type === 'data-result')).toHaveLength(1);
  });

  it('stops after maxSteps, and skips unknown tools and bad arguments', async () => {
    const round = (page: number) => ({
      done: false,
      calls: [
        { tool: 'search_recipes', arguments: JSON.stringify({ page }) },
        { tool: 'nope', arguments: JSON.stringify({ page }) },
        { tool: 'get_recipe', arguments: 'not json' },
      ],
    });
    const model = ai([1, 2, 3, 4, 5, 6].map(round));
    let n = 0;
    const { connector } = sites(
      () => (n++, { ok: true, httpStatus: 200, text: '[]' })
    );
    const { writer } = collector();
    await runSites(
      input,
      writer,
      { ai: model, catalog, connector },
      { maxSteps: 2 }
    );
    expect(model.seen.filter(s => s.step === 'plan')).toHaveLength(2);
    expect(n).toBe(2);
  });

  it('skips a call already made, and stops when a round only repeats', async () => {
    const search = (args: object) => ({
      tool: 'search_recipes',
      arguments: JSON.stringify(args),
    });
    const model = ai([
      { done: false, calls: [search({ q: 'pad thai', limit: 10 })] },
      {
        done: false,
        // Same arguments in another key order, plus one new call.
        calls: [search({ limit: 10, q: 'pad thai' }), search({ q: 'noodles' })],
      },
      { done: false, calls: [search({ q: 'noodles' })] },
      { done: false, calls: [search({ q: 'never reached' })] },
    ]);
    const made: unknown[] = [];
    const { connector } = sites(
      (_tool, args) => (
        made.push(args),
        { ok: true, httpStatus: 200, text: '[]' }
      )
    );
    const { writer } = collector();
    await runSites(input, writer, { ai: model, catalog, connector });
    expect(made).toEqual([{ q: 'pad thai', limit: 10 }, { q: 'noodles' }]);
    expect(model.seen.filter(s => s.step === 'plan')).toHaveLength(3);
  });

  it('gives extraction the intent details and the form inputs', async () => {
    const model = ai([
      { done: false, calls: [{ tool: 'search_recipes', arguments: '{}' }] },
    ]);
    const { connector } = sites(() => ({
      ok: true,
      httpStatus: 200,
      text: '[]',
    }));
    const { writer } = collector();
    const when = { text: 'tonight', start: '2026-10-08T18:00:00-07:00' };
    await runSites(
      {
        ...input,
        intent: { ...input.intent, when, how: 'vegan' },
        inputs: { keyword: 'pad thai' },
      },
      writer,
      { ai: model, catalog, connector }
    );
    const extract = model.seen.find(s => s.step === 'extract')!.input;
    expect(extract).toMatchObject({
      query: 'pad thai',
      what: 'find a recipe',
      how: 'vegan',
      when,
      where: null,
      inputs: { keyword: 'pad thai' },
    });
  });

  it('stops planning once the signal is aborted', async () => {
    const signal = { aborted: true };
    const model = ai([]);
    const { connector } = sites(() => ({ ok: true, text: '' }));
    const { writer } = collector();
    const outcome = await runSites(
      input,
      writer,
      { ai: model, catalog, connector },
      { signal }
    );
    expect(model.seen).toHaveLength(0);
    expect(outcome.sites[0]).toMatchObject({ status: 'done' });
  });

  it('a site whose calls all fail is reported failed, without results or an extraction', async () => {
    const model = ai([
      { done: false, calls: [{ tool: 'search_recipes', arguments: '{}' }] },
    ]);
    const { connector } = sites(() => ({
      ok: false,
      httpStatus: 401,
      text: 'unauthorized',
    }));
    const { writer } = collector();
    const outcome = await runSites(input, writer, {
      ai: model,
      catalog,
      connector,
    });
    expect(outcome.sites[0]).toMatchObject({ status: 'failed' });
    expect(model.seen.some(s => s.step === 'extract')).toBe(false);
  });

  it('an error loading a site fails that site only', async () => {
    const { connector } = sites(() => ({ ok: true, text: '' }));
    const { writer } = collector();
    const outcome = await runSites(
      {
        ...input,
        sites: [{ apiHost: 'x' }, { apiHost: 'api.recipes.example' }],
      },
      writer,
      {
        ai: ai([]),
        catalog: {
          manifest: async (h: string) => {
            if (h === 'x')
              throw new Error('raidr /manifests/x: API manifest not found');
            return manifest;
          },
        },
        connector,
      }
    );
    expect(outcome.sites.find(s => s.apiHost === 'x')).toMatchObject({
      status: 'failed',
      error: 'raidr /manifests/x: API manifest not found',
    });
    expect(
      outcome.sites.find(s => s.apiHost === 'api.recipes.example')
    ).toMatchObject({ status: 'done' });
  });
});

describe('safeUrl', () => {
  it('keeps http(s) URLs only', () => {
    expect(safeUrl(' https://a.example/x y ')).toBe('https://a.example/x%20y');
    expect(safeUrl('javascript:alert(1)')).toBe('');
    expect(safeUrl('/relative')).toBe('');
    expect(safeUrl('https://u:p@a.example/')).toBe('');
    expect(safeUrl('https://a.example/"><script>')).toBe('');
  });
});

describe('toAgentIntent', () => {
  it('normalises labels, kind and query', () => {
    expect(
      toAgentIntent(
        {
          location_needed: false,
          intent: 'recipe',
          labels: ['Recipes ', 'not a label!'],
          resultKind: 'spaceship',
        },
        'pad thai'
      )
    ).toEqual({
      location_needed: false,
      intent: 'recipe',
      labels: ['recipes'],
      slots: [],
      resultKind: 'generic',
      query: 'pad thai',
      what: 'recipe',
      who: null,
      how: null,
      when: null,
      where: null,
      why: null,
      selection: 'all',
    });
    expect(() => toAgentIntent({ labels: [] }, 'r')).toThrow();
    expect(() => toAgentIntent('nope', 'r')).toThrow();
  });
});

describe('randomId', () => {
  it('makes v4 UUIDs', () => {
    expect(randomId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });
});

describe('runSites (v2: context, prepared tools, inputs, page URLs, best)', () => {
  const eventTool = (name: string, path: string, endpointKey?: string) =>
    ({
      name,
      description: name,
      inputSchema: { type: 'object', properties: {} },
      request: { method: 'GET', pathTemplate: path },
      ...(endpointKey ? { evidence: { endpointKey, calls: 1 } } : {}),
    }) as ApiManifestTool;

  const context = {
    manifest: {
      apiHost: 'api.lu.ma',
      title: 'Luma',
      description: 'Events',
      siteOrigins: ['https://luma.com'],
      auth: { style: 'bearer' },
      tools: [
        eventTool('list_categories', '/categories'),
        eventTool(
          'discover_events',
          '/discover',
          'GET /discover/bootstrap-page'
        ),
      ],
    } as unknown as ApiManifest,
    toolAuth: {},
    routes: [
      {
        url: 'https://luma.com/{slug}',
        params: [
          {
            name: 'slug',
            sources: [
              {
                endpoint: 'GET /discover/bootstrap-page',
                field: 'entries[].event.url',
              },
            ],
          },
        ],
        urlFields: [],
        sources: ['router' as const],
      },
    ],
  };

  const body = {
    entries: [
      { event: { name: 'Jazz night', url: 'jazz-night' } },
      { event: { name: 'Rust meetup', url: 'rust-sf' } },
    ],
  };

  it("puts prepared tools first, passes inputs and W's, builds page URLs, picks the best", async () => {
    const seen: Array<{ step: AgentStep; input: Record<string, unknown> }> = [];
    let planned = false;
    const model: AiTransport = {
      async invoke(step, payload) {
        seen.push({ step, input: payload });
        if (step === 'plan') {
          if (planned) return { done: true, calls: [] };
          planned = true;
          return {
            done: false,
            calls: [
              { tool: 'discover_events', arguments: '{"category":"music"}' },
            ],
          };
        }
        if (step === 'extract')
          return {
            items: [
              {
                title: 'Jazz night',
                summary: 's',
                ref: { callId: 'c1', itemPath: 'entries[0]' },
              },
              {
                title: 'Rust meetup',
                summary: 's',
                ref: { callId: 'c1', itemPath: 'entries[1].event' },
              },
              {
                title: 'Ghost',
                summary: 's',
                ref: { callId: 'c9', itemPath: 'entries[0]' },
              },
              {
                title: 'Missing',
                summary: 's',
                ref: { callId: 'c1', itemPath: 'entries[7]' },
              },
            ],
          };
        if (step === 'pick-best')
          return { bestId: 'api.lu.ma:1', reason: 'Closest' };
        throw new Error(`unexpected ${step}`);
      },
    };
    const { parts, writer } = collector();
    const outcome = await runSites(
      {
        request: 'events tonight',
        intent: {
          ...input.intent,
          selection: 'best',
          when: { text: 'tonight' },
        },
        sites: [{ apiHost: 'api.lu.ma', tools: ['discover_events', 'nope'] }],
        inputs: { category: 'music' },
      },
      writer,
      {
        ai: model,
        catalog: { context: async () => context },
        connector: {
          open: async () => ({
            // Hosted-UTCP style text: a status line, then pretty JSON.
            callTool: async () => ({
              ok: true,
              httpStatus: 200,
              text: `HTTP 200\n${JSON.stringify(body, null, 2)}`,
            }),
            close: async () => undefined,
          }),
        },
        newId: () => 'call-1',
      }
    );

    const plan = seen.find(s => s.step === 'plan')!.input;
    expect((plan.tools as Array<{ name: string }>)[0]!.name).toBe(
      'discover_events'
    );
    expect(plan.preferredTools).toEqual(['discover_events']);
    expect(plan.inputs).toEqual({ category: 'music' });
    expect(plan.when).toEqual({ text: 'tonight' });
    expect(plan.what).toBe('find a recipe');

    const extract = seen.find(s => s.step === 'extract')!.input;
    expect(extract.responses).toEqual([
      {
        callId: 'c1',
        tool: 'discover_events',
        endpoint: 'GET /discover/bootstrap-page',
        excerpt: JSON.stringify(body),
      },
    ]);

    expect(outcome.results.map(r => [r.title, r.pageUrl])).toEqual([
      ['Jazz night', 'https://luma.com/jazz-night'],
      ['Rust meetup', 'https://luma.com/rust-sf'],
      ['Ghost', ''],
      ['Missing', ''],
    ]);
    expect(outcome.results[0]!.source).toEqual({
      callId: 'call-1',
      tool: 'discover_events',
      endpoint: 'GET /discover/bootstrap-page',
      itemPath: 'entries[0]',
    });
    expect(outcome.results[2]!.source).toBeUndefined();
    expect(outcome.best).toEqual({
      resultId: 'api.lu.ma:1',
      reason: 'Closest',
    });
    expect(parts.filter(p => p.type === 'data-best')).toEqual([
      {
        type: 'data-best',
        id: 'best',
        data: { resultId: 'api.lu.ma:1', reason: 'Closest' },
      },
    ]);
  });

  it('an `all` run picks no best', async () => {
    const model = ai(
      [{ done: false, calls: [{ tool: 'search_recipes', arguments: '{}' }] }],
      [
        { title: 'A', summary: '' },
        { title: 'B', summary: '' },
      ]
    );
    const { connector } = sites(() => ({
      ok: true,
      httpStatus: 200,
      text: '[]',
    }));
    const { parts, writer } = collector();
    const outcome = await runSites(input, writer, {
      ai: model,
      catalog,
      connector,
    });
    expect(outcome.results).toHaveLength(2);
    expect(outcome.best).toBeNull();
    expect(parts.some(p => p.type === 'data-best')).toBe(false);
    expect(model.seen.some(s => s.step === 'pick-best')).toBe(false);
    // A bare manifest catalog: no routes, so no page URLs.
    expect(outcome.results[0]!.pageUrl).toBe('');
  });

  it('stops reading pages once a site has all the cards it may show', async () => {
    let extracts = 0;
    const model: AiTransport = {
      async invoke(step) {
        if (step === 'plan')
          return extracts === 0
            ? {
                done: false,
                calls: [{ tool: 'search_recipes', arguments: '{}' }],
              }
            : { done: true, calls: [] };
        if (step === 'extract') {
          const n = extracts++;
          return {
            items: Array.from({ length: 30 }, (_, i) => ({
              title: `Recipe ${n}-${i}`,
              summary: '',
            })),
          };
        }
        return { groups: [], bestId: '', reason: '' };
      },
    };
    // A long list: far more excerpts than one round of extraction reads.
    const list = Array.from({ length: 400 }, (_, i) => ({
      id: i,
      name: `Recipe ${i}`,
      text: `${i} `.repeat(150),
    }));
    const { connector } = sites(() => ({
      ok: true,
      httpStatus: 200,
      text: JSON.stringify(list),
    }));
    const outcome = await runSites(input, collector().writer, {
      ai: model,
      catalog,
      connector,
    });
    // One round of three calls gives 90 cards; the site shows 60.
    expect(extracts).toBe(3);
    expect(outcome.results).toHaveLength(60);
  });

  it('an `all` run merges duplicates and streams data-groups; other modes do not', async () => {
    const steps: string[] = [];
    let ids: string[] = [];
    const model: AiTransport = {
      async invoke(step, payload) {
        steps.push(step);
        if (step === 'plan')
          return steps.filter(s => s === 'plan').length === 1
            ? {
                done: false,
                calls: [{ tool: 'search_recipes', arguments: '{}' }],
              }
            : { done: true, calls: [] };
        if (step === 'extract')
          return {
            items: [
              { title: 'Pad thai', summary: '' },
              { title: 'Pad Thai (again)', summary: '' },
            ],
          };
        if (step === 'dedupe') {
          ids = (payload.results as Array<{ id: string }>).map(r => r.id);
          return {
            groups: [
              { members: ids.map((id, i) => ({ id, note: `copy ${i}` })) },
            ],
          };
        }
        return { bestId: '', reason: '' };
      },
    };
    const { connector } = sites(() => ({
      ok: true,
      httpStatus: 200,
      text: '[]',
    }));
    const { parts, writer } = collector();
    const outcome = await runSites(input, writer, {
      ai: model,
      catalog,
      connector,
    });
    expect(outcome.groups).toEqual([
      {
        members: [
          { resultId: ids[0], note: 'copy 0' },
          { resultId: ids[1], note: 'copy 1' },
        ],
      },
    ]);
    expect(parts.find(p => p.type === 'data-groups')?.data).toEqual({
      groups: outcome.groups,
    });

    steps.length = 0;
    const best = await runSites(
      { ...input, intent: { ...input.intent, selection: 'best' } },
      collector().writer,
      { ai: model, catalog, connector }
    );
    expect(best.groups).toEqual([]);
    expect(steps).not.toContain('dedupe');
  });

  it('flags a site whose every call was refused with 401/403', async () => {
    const model = ai([
      {
        done: false,
        calls: [
          { tool: 'search_recipes', arguments: '{}' },
          { tool: 'get_recipe', arguments: '{}' },
        ],
      },
    ]);
    let n = 0;
    const { connector } = sites(() => ({
      ok: false,
      httpStatus: n++ === 0 ? 401 : 403,
      text: 'no',
    }));
    const { parts, writer } = collector();
    const outcome = await runSites(input, writer, {
      ai: model,
      catalog,
      connector,
    });
    expect(outcome.sites[0]).toMatchObject({
      status: 'failed',
      needsSignIn: true,
    });
    expect(parts[parts.length - 1]!.data).toMatchObject({
      status: 'failed',
      needsSignIn: true,
    });

    const other = ai([
      { done: false, calls: [{ tool: 'search_recipes', arguments: '{}' }] },
    ]);
    const { connector: down } = sites(() => ({
      ok: false,
      httpStatus: 500,
      text: 'x',
    }));
    const failed = await runSites(input, collector().writer, {
      ai: other,
      catalog,
      connector: down,
    });
    expect(failed.sites[0]!.needsSignIn).toBeUndefined();
  });

  it('keeps results in site order whatever finishes first', async () => {
    const model: AiTransport = {
      async invoke(step, payload) {
        const host = (payload.site as { apiHost: string }).apiHost;
        if (step === 'plan')
          return (payload.history as unknown[]).length
            ? { done: true, calls: [] }
            : {
                done: false,
                calls: [{ tool: 'search_recipes', arguments: '{}' }],
              };
        return { items: [{ title: host, summary: '' }] };
      },
    };
    const outcome = await runSites(
      { ...input, sites: [{ apiHost: 'slow' }, { apiHost: 'fast' }] },
      collector().writer,
      {
        ai: model,
        catalog,
        connector: {
          open: async host => ({
            callTool: async () => {
              await new Promise(r => setTimeout(r, host === 'slow' ? 20 : 0));
              return { ok: true, httpStatus: 200, text: '{}' };
            },
            close: async () => undefined,
          }),
        },
      }
    );
    expect(outcome.results.map(r => r.title)).toEqual(['slow', 'fast']);
  });
});

describe('parseCallBody', () => {
  it('prefers the connector body, else parses text after a status line', () => {
    expect(parseCallBody({ ok: true, text: 'x', body: { a: 1 } })).toEqual({
      a: 1,
    });
    expect(parseCallBody({ ok: true, text: 'HTTP 200\n{"a":2}' })).toEqual({
      a: 2,
    });
    expect(parseCallBody({ ok: true, text: '[1]' })).toEqual([1]);
    expect(parseCallBody({ ok: true, text: '<html>' })).toBeUndefined();
    expect(parseCallBody({ ok: true, text: '' })).toBeUndefined();
  });

  it('extracts schema.org items from an HTML page when the body is not JSON', () => {
    const html = `<!doctype html><head><script type="application/ld+json">
      {"@context":"https://schema.org","@type":"ItemList","itemListElement":[
        {"@type":"ListItem","position":1,"item":{"@type":"Product","name":"Coffee Maker A","offers":{"@type":"Offer","price":"49.99"}}},
        {"@type":"ListItem","position":2,"item":{"@type":"Product","name":"Coffee Maker B","offers":{"@type":"Offer","price":"59.99"}}}
      ]}</script></head><body>...</body>`;
    const items = parseCallBody({ ok: true, text: html }) as Array<{
      name: string;
    }>;
    expect(Array.isArray(items)).toBe(true);
    expect(items.map(i => i.name)).toEqual([
      'Coffee Maker A',
      'Coffee Maker B',
    ]);
  });
});

describe('jsonLdItems', () => {
  it('returns [] when there is no JSON-LD', () => {
    expect(jsonLdItems('<html><body>no ld here</body></html>')).toEqual([]);
  });

  it('unwraps ItemList → ListItem.item', () => {
    const html = `<script type="application/ld+json">{"@type":"ItemList","itemListElement":[
      {"@type":"ListItem","item":{"@type":"LocalBusiness","name":"Clean Co"}},
      {"@type":"ListItem","item":{"@type":"LocalBusiness","name":"Tidy Inc"}}]}</script>`;
    expect(
      (jsonLdItems(html) as Array<{ name: string }>).map(i => i.name)
    ).toEqual(['Clean Co', 'Tidy Inc']);
  });

  it('flattens @graph and keeps only content types (drops WebSite/BreadcrumbList chrome)', () => {
    const html = `<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
      {"@type":"WebSite","name":"Example"},
      {"@type":"BreadcrumbList","itemListElement":[]},
      {"@type":"Dentist","name":"Dr. Smith DDS"},
      {"@type":"Event","name":"Jazz Night"}]}</script>`;
    const names = (jsonLdItems(html) as Array<{ name: string }>)
      .map(i => i.name)
      .sort();
    expect(names).toEqual(['Dr. Smith DDS', 'Jazz Night']);
  });

  it('collects standalone items across multiple JSON-LD blocks and ignores malformed ones', () => {
    const html =
      `<script type="application/ld+json">{"@type":"Product","name":"P1"}</script>` +
      `<script type="application/ld+json">{ this is not json }</script>` +
      `<script type="application/ld+json">{"@type":"Recipe","name":"R1"}</script>`;
    expect(
      (jsonLdItems(html) as Array<{ name: string }>).map(i => i.name)
    ).toEqual(['P1', 'R1']);
  });
});

describe('isBotChallenge', () => {
  it('recognises bot-protection pages, not ordinary data', () => {
    expect(
      isBotChallenge(
        '<!DOCTYPE html><html><head><title>Challenge Validation</title>'
      )
    ).toBe(true);
    expect(isBotChallenge('<div id="px-captcha"></div>')).toBe(true);
    expect(isBotChallenge('<title>Just a moment...</title>')).toBe(true);
    expect(
      isBotChallenge('{"items":[{"name":"Captcha the flag night"}]}')
    ).toBe(false);
  });
});

describe('feedItems', () => {
  const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>Site</title><link>https://n.example</link>
<item><title><![CDATA[Chips &amp; more]]></title><link>https://n.example/a</link><pubDate>Sun, 13 Dec 2026 10:00:00 GMT</pubDate>
<description>&lt;p&gt;A &lt;b&gt;new&lt;/b&gt; chip.&lt;/p&gt;</description><dc:creator>Ann</dc:creator><category>Tech</category><category><![CDATA[AI]]></category></item>
<item><title>Second</title><guid>https://n.example/b</guid></item>
</channel></rss>`;

  it('reads RSS items as plain records', () => {
    expect(feedItems(rss)).toEqual([
      {
        title: 'Chips & more',
        url: 'https://n.example/a',
        published: 'Sun, 13 Dec 2026 10:00:00 GMT',
        summary: 'A new chip.',
        author: 'Ann',
        categories: ['Tech', 'AI'],
      },
      { title: 'Second', url: 'https://n.example/b' },
    ]);
  });

  it('reads Atom entries, taking the alternate link', () => {
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>F</title><link href="https://n.example/"/>
<entry><title type="html">Hello &#8212; world</title><link rel="self" href="https://n.example/self"/><link rel="alternate" href="https://n.example/p/1"/>
<updated>2026-12-13T09:00:00Z</updated><summary>Short</summary><author><name>Bo</name></author><category term="news"/></entry></feed>`;
    expect(feedItems(atom)).toEqual([
      {
        title: 'Hello \u2014 world',
        url: 'https://n.example/p/1',
        published: '2026-12-13T09:00:00Z',
        summary: 'Short',
        author: 'Bo',
        categories: ['news'],
      },
    ]);
  });

  it('is empty for anything that is not a feed', () => {
    expect(feedItems('<html><item><title>x</title></item></html>')).toEqual([]);
    expect(feedItems('{"a":1}')).toEqual([]);
  });

  it('parseCallBody returns feed entries for an XML feed response', () => {
    const body = parseCallBody({ ok: true, httpStatus: 200, text: rss });
    expect(Array.isArray(body) && body.length).toBe(2);
  });
});

describe('pageLinkItems', () => {
  const card = (n: number) =>
    `<li class="card"><a href="/opera/show-${n}"><img alt="Show ${n} poster" src="x.jpg"></a><h3><a href="/opera/show-${n}">Show ${n} &amp; Friends</a></h3><p>2 Jan &ndash; 20 Mar 2027</p><span>Main Theatre</span></li>`;
  const page = (cards: number) =>
    `<html><head><title>What's on</title></head><body><header><a href="/">Home</a><nav><a href="/visit">Visit</a><a href="/shop">Shop</a></nav></header>
<main><ul>${Array.from({ length: cards }, (_, i) => card(i + 1)).join('')}</ul><a href="#top">Top</a><a href="mailto:x@y.z">Mail</a></main>
<footer><a href="/privacy">Privacy</a></footer><script>var a = '<a href="/junk">junk</a>';</script></body></html>`;

  it('reads each listed entry once, with the text that follows its link', () => {
    const items = pageLinkItems(page(6));
    expect(items).toHaveLength(6);
    expect(items[0]).toEqual({
      title: 'Show 1 & Friends',
      url: '/opera/show-1',
      text: '2 Jan – 20 Mar 2027 Main Theatre',
    });
    expect(items.map(i => i.url)).not.toContain('/visit');
    expect(items.map(i => i.url)).not.toContain('/junk');
  });

  it('is empty for a page with too few links, and for non-pages', () => {
    expect(pageLinkItems(page(3))).toEqual([]);
    expect(pageLinkItems('plain text')).toEqual([]);
    expect(pageLinkItems('<div id="root"></div>')).toEqual([]);
  });

  it('parseCallBody falls back to the page text and the listed links for plain HTML', () => {
    const body = parseCallBody({
      ok: true,
      httpStatus: 200,
      text: page(8),
    }) as Array<Record<string, unknown>>;
    expect(body).toHaveLength(9);
    expect(body[0]!.pageTitle).toBe("What's on");
    expect(body[1]).toMatchObject({ url: '/opera/show-1' });
  });
});

describe('pageOwnText', () => {
  const status = `<html><head><title>Is Gmail Down? &bull; Live Status</title>
<meta name="description" content="See if Gmail is down right now or if it&#39;s just you."></head>
<body><header><a href="/">Outage.Report</a><nav><a href="/services">Services</a></nav></header>
<main><h1>Is Gmail down?</h1><p>Working normally</p><p>Gmail appears to be working normally: report volume is within the typical range for this time of day.</p><a href="/gmail/report">Report Problem</a></main>
<footer><a href="/privacy">Privacy</a></footer><script>var x = "<main>not this</main>";</script></body></html>`;

  it("reads the page's title, description and main text, without its chrome", () => {
    expect(pageOwnText(status)).toEqual({
      pageTitle: 'Is Gmail Down? • Live Status',
      pageDescription: "See if Gmail is down right now or if it's just you.",
      pageText:
        'Is Gmail down? Working normally Gmail appears to be working normally: report volume is within the typical range for this time of day. Report Problem',
    });
  });

  it('cuts long text to 1,000 characters and skips a shell with almost none', () => {
    const long = `<html><body><main><p>${'status word '.repeat(300)}</p></main></body></html>`;
    expect((pageOwnText(long)!.pageText as string).length).toBe(1000);
    expect(
      pageOwnText('<html><body><main><p>Loading</p></main></body></html>')
    ).toBeUndefined();
    expect(pageOwnText('{"not":"a page"}')).toBeUndefined();
    // Markup that holds the page's data, not words for a reader.
    expect(
      pageOwnText(
        `<html><body><main>1 %{model}","other":"Displaying all %{count} %{model}"},"multiPage":"Displaying %{model} %{from} - %{to} of %{count} in total"</main></body></html>`
      )
    ).toBeUndefined();
  });

  it('parseCallBody leads with the page text when the page has too few links to be a list', () => {
    // A status page: one link in its body, so no link entries at all.
    expect(parseCallBody({ ok: true, httpStatus: 200, text: status })).toEqual([
      pageOwnText(status),
    ]);
  });

  it('parseCallBody puts the page text before structured data that only describes the page', () => {
    const article = status.replace(
      '</head>',
      '<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"item":{"@type":"WebPage","name":"Home"}},{"@type":"ListItem","position":2,"name":"Gmail"}]},{"@type":"Article","headline":"Gmail down? Current status and problems"}]}</script></head>'
    );
    const body = parseCallBody({
      ok: true,
      httpStatus: 200,
      text: article,
    }) as Array<Record<string, unknown>>;
    // The breadcrumb trail is not content; the Article is the page itself.
    expect(body).toHaveLength(2);
    expect(body[0]!.pageText).toContain('Working normally');
    expect(body[1]).toMatchObject({ '@type': 'Article' });
  });

  it('parseCallBody leaves a real JSON-LD listing as it is', () => {
    const events = Array.from({ length: 3 }, (_, i) => ({
      '@type': 'Event',
      name: `Event ${i + 1}`,
      startDate: '2026-12-19',
    }));
    const listing = status.replace(
      '</head>',
      `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'ItemList', itemListElement: events.map((item, i) => ({ '@type': 'ListItem', position: i + 1, item })) })}</script></head>`
    );
    expect(parseCallBody({ ok: true, httpStatus: 200, text: listing })).toEqual(
      events
    );
  });
});

describe('embeddedListItems', () => {
  const props = {
    navigation: [
      { title: 'Benefits', url: 'https://www.usa.gov/benefits' },
      { title: 'Travel', url: 'https://www.usa.gov/travel' },
      { title: 'Voting', url: 'https://www.usa.gov/voting' },
    ],
    resultsData: {
      results: [1, 2, 3, 4].map(n => ({
        title: `<strong>Renew</strong> passport ${n} | USAGov`,
        url: `https://www.usa.gov/renew-${n}`,
        description: `How to <strong>renew</strong> option ${n} by mail or online.`,
        thumbnail: { url: 'x.png' },
      })),
    },
  };
  const attr = JSON.stringify(props)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const page = `<html><head><title>passport renewal - Search Results</title></head><body><div data-react-class="SearchResultsLayout" data-react-props="${attr}"></div></body></html>`;

  it('reads the list a page carries for its own script, not its menu', () => {
    const items = embeddedListItems(page);
    expect(items).toHaveLength(4);
    // Plain values only: markup dropped, nested objects left out.
    expect(items[0]).toEqual({
      title: 'Renew passport 1 | USAGov',
      url: 'https://www.usa.gov/renew-1',
      description: 'How to renew option 1 by mail or online.',
    });
  });

  it('reads an application/json script the same way, and is empty without a list', () => {
    const next = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: props.resultsData } })}</script></body></html>`;
    expect(embeddedListItems(next)).toHaveLength(4);
    expect(
      embeddedListItems('<html><body><p>Nothing here</p></body></html>')
    ).toEqual([]);
    expect(
      embeddedListItems(
        '<html><body><div data-react-props="not json at all, just a long enough attribute value to be tried"></div></body></html>'
      )
    ).toEqual([]);
  });

  it('parseCallBody falls back to it when the page has no links to read', () => {
    const body = parseCallBody({
      ok: true,
      httpStatus: 200,
      text: page,
    }) as Array<Record<string, unknown>>;
    expect(body.map(r => r.url)).toEqual([
      'https://www.usa.gov/renew-1',
      'https://www.usa.gov/renew-2',
      'https://www.usa.gov/renew-3',
      'https://www.usa.gov/renew-4',
    ]);
  });
});

describe('rankTools: search and page tools', () => {
  const tool = (
    name: string,
    description: string,
    props: Record<string, unknown> = {},
    contentType?: string
  ) =>
    ({
      name,
      description,
      inputSchema: { type: 'object', properties: props },
      request: { method: 'GET', pathTemplate: `/${name}` },
      ...(contentType ? { responseHints: { contentType } } : {}),
    }) as unknown as ApiManifestTool;
  const tools = [
    tool(
      'list_product_updates',
      'List product updates shown in Miami next month'
    ),
    tool('search_destination_autocomplete', 'Autocomplete a destination', {
      q: { type: 'string' },
    }),
    tool('get_refund_view', 'Show a refund request'),
    tool(
      'search_events',
      'Search by keyword and place',
      { query: { type: 'string' }, place: { type: 'string' } },
      'text/html'
    ),
    tool('list_feed', 'Latest articles', {}, 'application/rss+xml'),
  ];

  it('puts the keyword search first though the request shares no word with it', () => {
    const ranked = rankTools(tools, 'EDM shows in Miami next month').map(
      t => t.name
    );
    expect(ranked[0]).toBe('search_events');
    expect(ranked.indexOf('list_feed')).toBeLessThan(
      ranked.indexOf('get_refund_view')
    );
    expect(ranked.indexOf('search_events')).toBeLessThan(
      ranked.indexOf('search_destination_autocomplete')
    );
  });
});

describe('wire names', () => {
  const tools = [
    { name: 'search_jobs', request: { query: { q: 'keyword', page: 'page' } } },
    { name: 'list_all', request: { query: { limit: 'limit' } } },
    { name: 'no_request' },
  ];

  it('lists only the inputs a request sends under another name', () => {
    expect(toolWireNames(tools)).toEqual({ search_jobs: { q: 'keyword' } });
  });

  it('places an argument under its wire name and keeps the others', () => {
    const renamed = toolWireNames(tools).search_jobs;
    expect(withWireNames({ q: 'nurse', page: 2 }, renamed)).toEqual({
      keyword: 'nurse',
      page: 2,
    });
  });

  it('keeps a value already given under the wire name', () => {
    expect(
      withWireNames({ q: 'nurse', keyword: 'doctor' }, { q: 'keyword' })
    ).toEqual({ keyword: 'doctor' });
  });

  it('leaves the arguments of a tool that renames nothing alone', () => {
    const args = { limit: 5 };
    expect(withWireNames(args, toolWireNames(tools).list_all)).toBe(args);
  });
});

describe('jsonLdItems: bare pointers', () => {
  const page = (items: unknown[]) =>
    `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      itemListElement: items.map((item, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        item,
      })),
    })}</script>`;

  it('leaves out entries that are only a type and a link', () => {
    const html = page([
      { '@type': 'WebPage', url: 'https://jobs.example/view?id=1' },
      { '@type': 'WebPage', url: 'https://jobs.example/view?id=2' },
    ]);
    expect(jsonLdItems(html)).toEqual([]);
  });

  it('keeps entries that name what they are', () => {
    const html = page([
      { '@type': 'JobPosting', title: 'Nurse', url: 'https://jobs.example/1' },
      { '@type': 'WebPage', url: 'https://jobs.example/view?id=2' },
    ]);
    expect(jsonLdItems(html)).toEqual([
      { '@type': 'JobPosting', title: 'Nurse', url: 'https://jobs.example/1' },
    ]);
  });
});
