import { describe, expect, it, vi } from 'vitest';
import type { AgentRouteResult } from '@sudobility/raidr_agent_types';
import { routeSites } from './steps';

const bundle: AgentRouteResult = {
  request: 'concert tickets tonight',
  servers: [
    {
      apiHost: 'api.tickets.com',
      title: 'Tickets',
      description: 'Buy event tickets',
      labels: ['events', 'tickets'],
      authStyle: 'bearer',
      satisfied: false,
      loginDomain: 'www.tickets.com',
      authHint: 'Copy the bearer token after signing in',
      tools: [
        { name: 'login_user', description: 'Sign in', reason: 'dependency' },
        {
          name: 'search_events',
          description: 'Search events by keyword',
          reason: 'ranked',
          score: 0.9,
        },
      ],
    },
    {
      apiHost: 'api.open.com',
      title: 'Open',
      description: 'Public listings',
      labels: ['events'],
      authStyle: 'none',
      satisfied: true,
      tools: [{ name: 'list_events', description: 'List', reason: 'ranked' }],
    },
  ],
};

describe('routeSites', () => {
  it('calls /route with the request + token and maps the bundle to CandidateSite[]', async () => {
    const route = vi.fn(async () => bundle);
    const candidates = await routeSites(route, {
      request: 'concert tickets tonight',
      originHints: ['tickets.com'],
      token: 'user-fb-token',
    });

    // The injected caller got the request body (with originHints) and the token.
    expect(route).toHaveBeenCalledWith(
      { request: 'concert tickets tonight', originHints: ['tickets.com'] },
      'user-fb-token'
    );

    expect(candidates.map(c => c.apiHost)).toEqual([
      'api.tickets.com',
      'api.open.com',
    ]);
    const tickets = candidates[0]!;
    expect(tickets.toolCount).toBe(2);
    expect(tickets.authStyle).toBe('bearer');
    expect(tickets.labels).toEqual(['events', 'tickets']);
    // The "why" comes from the top RANKED tool, not the plumbing dependency.
    expect(tickets.reason).toBe('Search events by keyword');
    expect(tickets.siteOrigins).toEqual([]);
  });

  it('omits empty originHints from the request body', async () => {
    const route = vi.fn(async () => bundle);
    await routeSites(route, { request: 'x', originHints: [], token: 't' });
    expect(route).toHaveBeenCalledWith({ request: 'x' }, 't');
  });
});
