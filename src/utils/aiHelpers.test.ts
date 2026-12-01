import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCatalogFallbackAnswer,
  extractMapsSources,
  extractWebSources,
  isGeminiQuotaError,
  isTransientGeminiAvailabilityError,
  isMapsQuotaErrorPayload,
  resolveAiMode,
  resolveRolePreset,
} from './aiHelpers';

test('resolveAiMode selects supported models and defaults unknown modes to live search', () => {
  assert.equal(resolveAiMode('fast').model, 'gemini-3.5-flash-lite');
  assert.equal(resolveAiMode('fast').tool, undefined);
  assert.equal(resolveAiMode('general').tool, undefined);
  assert.equal(resolveAiMode('general').model, 'gemini-4-hydrogen');
  assert.equal(resolveAiMode('planner').thinkingLevel, 'HIGH');
  assert.equal(resolveAiMode('reasoner').thinkingLevel, 'XHIGH');
  assert.equal(resolveAiMode('search').tool, 'googleSearch');
  assert.equal(resolveAiMode('maps').tool, 'googleMaps');
  assert.equal(resolveAiMode('unknown-mode').id, 'search');
  assert.equal(resolveAiMode('planner').id, 'planner');
  assert.equal(resolveAiMode('reasoner').id, 'reasoner');
  assert.equal(resolveAiMode(undefined).tool, 'googleSearch');
});

test('resolveRolePreset returns valid preset and defaults to concierge', () => {
  assert.equal(resolveRolePreset('critic').id, 'critic');
  assert.equal(resolveRolePreset('food-offers').id, 'food-offers');
  assert.equal(resolveRolePreset('missing').id, 'concierge');
});

test('isTransientGeminiAvailabilityError recognizes temporary provider outages only', () => {
  assert.equal(isTransientGeminiAvailabilityError(new Error('503 UNAVAILABLE: high demand')), true);
  assert.equal(isTransientGeminiAvailabilityError('temporarily unavailable'), true);
  assert.equal(isTransientGeminiAvailabilityError(new Error('API_KEY_INVALID')), false);
});

test('isGeminiQuotaError recognizes rate limits without classifying unrelated errors', () => {
  assert.equal(isGeminiQuotaError(new Error('429 RESOURCE_EXHAUSTED')), true);
  assert.equal(isGeminiQuotaError('Gemini quota reached'), true);
  assert.equal(isGeminiQuotaError(new Error('API_KEY_INVALID')), false);
});

test('catalog fallback answers recommendations from current listings and discloses its limits', () => {
  const answer = buildCatalogFallbackAnswer('Recommend the best movies', 'Hyderabad', {
    movies: [
      {
        title: 'Movie A',
        genre_json: '["Action","Drama"]',
        language: 'Telugu',
        rating: 8.5,
        base_price: 250,
      },
    ],
    theatres: [],
    events: [],
    upcomingShows: [],
    foodItems: [],
    offers: [],
  });

  assert.match(answer, /Mr\.Jag/);
  assert.match(answer, /temporarily unavailable/);
  assert.match(answer, /Movie A.*Action, Drama.*Rating 8\.5\/10.*₹250/);
  assert.match(answer, /cannot verify live web or map information/);
});

test('catalog fallback answers food and offer requests only from published catalog rows', () => {
  const answer = buildCatalogFallbackAnswer('Show me snacks and offers', 'Hyderabad', {
    movies: [],
    theatres: [],
    events: [],
    upcomingShows: [],
    foodItems: [{ name: 'Popcorn Combo', price: 350, is_combo: 1 }],
    offers: [{ title: 'Weekend Deal', description: 'Save on tickets', code: 'WEEKEND' }],
  });

  assert.match(answer, /Popcorn Combo — ₹350/);
  assert.match(answer, /Weekend Deal — Save on tickets · Code: WEEKEND/);
});

test('extractWebSources deduplicates URIs and preserves titles', () => {
  const sources = extractWebSources([
    { web: { uri: 'https://example.com/a', title: 'Review A' } },
    { web: { uri: 'https://example.com/a', title: 'Duplicate A' } },
    { web: { uri: 'https://example.com/b', title: '' } },
    { other: true },
  ]);

  assert.deepEqual(sources, [
    { uri: 'https://example.com/a', title: 'Review A' },
    { uri: 'https://example.com/b', title: 'https://example.com/b' },
  ]);
});

test('extractMapsSources extracts URI, title, and review snippets', () => {
  const sources = extractMapsSources([
    {
      maps: {
        uri: 'https://maps.google.com/?cid=123',
        title: 'Prasads Multiplex',
        placeAnswerSources: {
          reviewSnippets: [{ content: 'Huge IMAX screen and ample parking.' }],
        },
      },
    },
    {
      maps: {
        uri: 'https://maps.google.com/?cid=123',
        title: 'Duplicate',
      },
    },
  ]);

  assert.deepEqual(sources, [
    {
      uri: 'https://maps.google.com/?cid=123',
      title: 'Prasads Multiplex',
      reviewSnippets: ['Huge IMAX screen and ample parking.'],
    },
  ]);
});

test('isMapsQuotaErrorPayload catches 429 and quota statuses without false positives', () => {
  assert.equal(isMapsQuotaErrorPayload(429, null), true);
  assert.equal(isMapsQuotaErrorPayload(200, { status: 'OVER_QUERY_LIMIT' }), true);
  assert.equal(isMapsQuotaErrorPayload(403, { error: { status: 'RESOURCE_EXHAUSTED' } }), true);
  assert.equal(isMapsQuotaErrorPayload(404, null), false);
  assert.equal(isMapsQuotaErrorPayload(200, { status: 'ZERO_RESULTS' }), false);
});
