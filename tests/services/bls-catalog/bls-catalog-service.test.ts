/**
 * @fileoverview Tests for BlsCatalogService — the on-disk SQLite catalog index:
 * FTS-backed search + bespoke rescore, OES gating, cold-load harvest, LABSTAT
 * code-table decoding, the index-version upgrade re-harvest, and the not-loaded
 * guard. Search tests seed a store at the same path/schema the service opens
 * (via the exported `createCatalogStore`), then load from it (warm path).
 * Harvest tests serve LABSTAT fixtures at their download.bls.gov URLs through a
 * fetch mock, so the real parse → join → SQLite path runs.
 * @module tests/services/bls-catalog/bls-catalog-service.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  type MirrorRow,
  type MirrorStore,
  type SqlValue,
  sqliteMirrorStore,
} from '@cyanheads/mcp-ts-core/mirror';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import {
  BlsCatalogService,
  catalogSurveyList,
  conceptAliasSurveys,
  createCatalogStore,
  escapeLike,
  getBlsCatalogService,
  initBlsCatalogService,
  queryFrequencies,
  shutdownBlsCatalogService,
  startsWord,
  unpublishedOewsHint,
} from '@/services/bls-catalog/bls-catalog-service.js';
import type { CatalogSeries } from '@/services/bls-catalog/types.js';
import {
  cpuPairAsync,
  expectLinearCpuTime,
  expectLinearCpuTimeAsync,
  LINE_BREAK_SHAPES,
  repeatTo,
  type TextShape,
} from '../../fixtures/linear-time.js';
import { OE_TABLE_FILES, storeOewsTables, tsv } from './oews-fixtures.js';

let tmpDir: string;
let dbCounter = 0;
const dirs: string[] = [];

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'bls-catalog-'));
  dirs.push(tmpDir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function toMirrorRow(s: CatalogSeries): MirrorRow {
  return {
    series_id: s.seriesId,
    title: s.title,
    survey_abbr: s.surveyAbbr,
    area_name: s.areaName ?? null,
    item_name: s.itemName ?? null,
    seasonal: s.seasonal ? 1 : 0,
    frequency: s.frequency ?? null,
    start_year: s.startYear ?? null,
    end_year: s.endYear ?? null,
    end_period: s.endPeriod ?? null,
  };
}

/**
 * Resolves once the installed fetch mock is asked for `file` (a LABSTAT file
 * name such as `jt.series`), or for anything when `file` is omitted. Wraps the
 * mock installed now, which keeps serving every request.
 */
function requestOf(file?: string): Promise<void> {
  const serve = vi.mocked(globalThis.fetch).getMockImplementation()!;
  let resolve: () => void = () => {};
  const requested = new Promise<void>((r) => {
    resolve = r;
  });
  vi.mocked(globalThis.fetch).mockImplementation((url, init) => {
    const u = String(url);
    if (file === undefined || u.slice(u.lastIndexOf('/') + 1) === file) resolve();
    return serve(url, init);
  });
  return requested;
}

/** A 200 whose body errors with `error` on its first read. */
function erroringBody(error: Error): Response {
  return new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(error);
      },
    }),
  );
}

/**
 * The statements `svc`'s store prepares from now on, each with a spy on its
 * `all` recording the parameters every run binds, and the store's own
 * `prepare`, unspied.
 */
async function preparedStatements(svc: BlsCatalogService) {
  const db = await (svc as unknown as { store: MirrorStore }).store.raw();
  const prepare = db.prepare.bind(db);
  const statements: { sql: string; all: MockInstance<(...params: SqlValue[]) => unknown[]> }[] = [];
  vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const statement = prepare(sql);
    statements.push({ sql, all: vi.spyOn(statement, 'all') });
    return statement;
  });
  return { prepare, statements };
}

/**
 * Seed a fresh SQLite catalog with `entries`, the OE code tables, and the
 * default survey list, then return a loaded service over it (warm path, no harvest).
 */
async function seedAndLoad(entries: CatalogSeries[]): Promise<BlsCatalogService> {
  const dbPath = join(tmpDir, `catalog-${dbCounter++}.db`);
  const store = createCatalogStore(dbPath);
  await store.applyBatch(entries.map(toMirrorRow), []);
  await storeOewsTables(store);
  await store.writeState({
    status: 'complete',
    completedAt: new Date().toISOString(),
    total: entries.length,
    checkpoint: catalogSurveyList(false),
  });
  await store.close();

  const svc = new BlsCatalogService('http://unused', 'test-ua/1.0', dbPath, 168, false);
  await svc.load();
  return svc;
}

// Use non-COMMON_SERIES IDs so scoring is predictable
const FIXTURES: CatalogSeries[] = [
  {
    seriesId: 'TEST_UNEMP_001',
    title: 'Unemployment Rate - National',
    surveyAbbr: 'LN',
    seasonal: true,
    areaName: 'United States',
  },
  {
    seriesId: 'TEST_NONFARM_002',
    title: 'Total Nonfarm Payrolls',
    surveyAbbr: 'CE',
    seasonal: true,
  },
  {
    seriesId: 'TEST_CPI_003',
    title: 'CPI-U All Items Urban Average',
    surveyAbbr: 'CU',
    seasonal: false,
    itemName: 'All items',
  },
];

describe('BlsCatalogService.search', () => {
  it('rejects when the catalog is not loaded', async () => {
    const svc = new BlsCatalogService('http://unused', 'test-ua/1.0');
    await expect(
      svc.search({
        query: 'unemployment',
        survey: undefined,
        area: undefined,
        seasonal_adjustment: undefined,
        limit: 10,
      }),
    ).rejects.toThrow();
  });

  it('returns exact match on seriesId query', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const result = await svc.search({
      query: 'TEST_UNEMP_001',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series[0]!.seriesId).toBe('TEST_UNEMP_001');
    expect(result.total).toBeGreaterThanOrEqual(1);
  });

  it('filters by survey abbreviation', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const result = await svc.search({
      query: 'all',
      survey: 'CU',
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series.length).toBeGreaterThan(0);
    expect(result.series.every((s) => s.surveyAbbr === 'CU')).toBe(true);
  });

  it('filters by seasonal adjustment flag', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const nsa = await svc.search({
      query: 'CPI',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: false,
      limit: 10,
    });
    expect(nsa.series.length).toBeGreaterThan(0);
    expect(nsa.series.every((s) => !s.seasonal)).toBe(true);
  });

  it('respects the limit', async () => {
    const many: CatalogSeries[] = Array.from({ length: 20 }, (_, i) => ({
      seriesId: `MANYTEST${String(i).padStart(3, '0')}`,
      title: `Series ${i} unemployment data`,
      surveyAbbr: 'LN',
      seasonal: true,
    }));
    const svc = await seedAndLoad(many);
    const result = await svc.search({
      query: 'unemployment',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 5,
    });
    expect(result.series.length).toBeLessThanOrEqual(5);
    expect(result.total).toBeGreaterThan(5);
  });

  it('returns empty series when nothing matches', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const result = await svc.search({
      query: 'zzznomatchzzz',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series).toHaveLength(0);
    expect(result.total).toBe(0);
  });

  it('returns capped=false when fewer than CANDIDATE_LIMIT rows match', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const result = await svc.search({
      query: 'unemployment',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    // FIXTURES has only 3 entries — cannot hit the 1000-row FTS cap.
    expect(result.capped).toBe(false);
  });

  it('returns capped=true when the FTS query fills the CANDIDATE_LIMIT bucket (#40)', async () => {
    // Build exactly CANDIDATE_LIMIT (1000) + 1 entries that all match "series data" so
    // the FTS query returns 1000 rows and the service sets capped=true.
    const many: CatalogSeries[] = Array.from({ length: 1001 }, (_, i) => ({
      seriesId: `CAPTEST${String(i).padStart(5, '0')}`,
      title: `Series ${i} data`,
      surveyAbbr: 'LN',
      seasonal: true,
    }));
    const svc = await seedAndLoad(many);
    const result = await svc.search({
      query: 'series data',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.capped).toBe(true);
  });

  it('filters by area name', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const result = await svc.search({
      query: 'unemployment',
      survey: undefined,
      area: 'United States',
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series.length).toBeGreaterThan(0);
    expect(result.series.every((s) => s.areaName?.toLowerCase().includes('united states'))).toBe(
      true,
    );
  });

  it('area filter produces zero results when no entries match', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const result = await svc.search({
      query: 'unemployment',
      survey: undefined,
      area: 'zzznomatchregion',
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series).toHaveLength(0);
    expect(result.total).toBe(0);
  });

  it('combines survey + seasonal filters correctly', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const result = await svc.search({
      query: 'cpi',
      survey: 'CU',
      area: undefined,
      seasonal_adjustment: false,
      limit: 10,
    });
    expect(result.series.every((s) => s.surveyAbbr === 'CU' && !s.seasonal)).toBe(true);
  });

  it('scores common series higher than generic matches for known IDs', async () => {
    const withCommon: CatalogSeries[] = [
      {
        seriesId: 'LNS14000000',
        title: 'Unemployment Rate Seasonally Adjusted',
        surveyAbbr: 'LN',
        seasonal: true,
        areaName: 'United States',
      },
      {
        seriesId: 'TEST_OTHER_001',
        title: 'Unemployment Rate Other Area',
        surveyAbbr: 'LN',
        seasonal: false,
      },
    ];
    const svc = await seedAndLoad(withCommon);
    const result = await svc.search({
      query: 'unemployment rate',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series[0]!.seriesId).toBe('LNS14000000');
  });

  it('surfaces a headline common series dropped by the FTS candidate cap (#35 regression)', async () => {
    // 1001 decoys match all three query terms and outrank the single-term headline
    // series on bm25, filling the entire CANDIDATE_LIMIT (1000) window. Without the
    // common-series union the headline CPI never reaches the bespoke rescore.
    const decoys: CatalogSeries[] = Array.from({ length: 1001 }, (_, i) => ({
      seriesId: `DECOY${String(i).padStart(5, '0')}`,
      title: `Consumer price index component ${i}`,
      surveyAbbr: 'XX',
      seasonal: false,
    }));
    const headline: CatalogSeries = {
      seriesId: 'CUUR0000SA0',
      title: 'All items in U.S. city average, all urban consumers, not seasonally adjusted',
      surveyAbbr: 'CU',
      seasonal: false,
      itemName: 'All items',
    };
    const svc = await seedAndLoad([...decoys, headline]);
    const result = await svc.search({
      query: 'consumer price index',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series[0]!.seriesId).toBe('CUUR0000SA0');
  });

  it('does not surface common series for an unrelated query, despite the union (#6 guard)', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'LNS14000000',
        title: 'Unemployment Rate Seasonally Adjusted',
        surveyAbbr: 'LN',
        seasonal: true,
      },
      {
        seriesId: 'TEST_BANANA_01',
        title: 'Banana retail price',
        surveyAbbr: 'AP',
        seasonal: false,
      },
    ]);
    const result = await svc.search({
      query: 'banana',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series.some((s) => s.seriesId === 'LNS14000000')).toBe(false);
  });

  it('resolves a concept synonym (inflation) to its survey headline via the alias map (#36)', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'CUUR0000SA0',
        title: 'All items in U.S. city average, all urban consumers, not seasonally adjusted',
        surveyAbbr: 'CU',
        seasonal: false,
      },
      {
        seriesId: 'TEST_WAGE_01',
        title: 'Average hourly earnings, total private',
        surveyAbbr: 'CE',
        seasonal: true,
      },
    ]);
    const result = await svc.search({
      query: 'inflation',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series[0]!.seriesId).toBe('CUUR0000SA0');
  });

  it('pins the no-area ranking: score order, then FTS bm25 order among ties (characterization)', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'PIN_A',
        title: 'Hourly earnings of production workers',
        surveyAbbr: 'CE',
        seasonal: true,
      },
      { seriesId: 'PIN_B', title: 'Average hourly earnings', surveyAbbr: 'CE', seasonal: true },
      {
        seriesId: 'PIN_C',
        title: 'Average hourly earnings, total private',
        surveyAbbr: 'CE',
        seasonal: false,
      },
      { seriesId: 'PIN_D', title: 'Average weekly hours', surveyAbbr: 'CE', seasonal: true },
      {
        seriesId: 'PIN_E',
        title: 'Average hourly earnings index',
        surveyAbbr: 'LN',
        seasonal: true,
      },
      {
        seriesId: 'PIN_F',
        title: 'Earnings',
        surveyAbbr: 'LN',
        seasonal: true,
        itemName: 'Hourly',
      },
      { seriesId: 'PIN_G', title: 'Unrelated banana price', surveyAbbr: 'AP', seasonal: false },
    ]);
    const result = await svc.search({
      query: 'average hourly earnings',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series.map((s) => s.seriesId)).toEqual([
      'PIN_B',
      'PIN_C',
      'PIN_E',
      'PIN_A',
      'PIN_D',
      'PIN_F',
    ]);
    expect(result.total).toBe(6);
    expect(result.capped).toBe(false);
  });

  it('ranks the on-topic survey above wrong-domain token matches (producer price index, #36)', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'WPUFD4',
        title: 'PPI Commodity data for Final demand, not seasonally adjusted',
        surveyAbbr: 'WP',
        seasonal: false,
      },
      {
        seriesId: 'TEST_OCC_01',
        title: 'Producers and directors',
        surveyAbbr: 'OE',
        seasonal: false,
      },
    ]);
    const result = await svc.search({
      query: 'producer price index',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 10,
    });
    expect(result.series[0]!.seriesId).toBe('WPUFD4');
  });
});

describe('BlsCatalogService state', () => {
  it('isLoaded reflects whether load() has run', async () => {
    const unloaded = new BlsCatalogService('http://unused', 'test-ua/1.0');
    expect(unloaded.isLoaded).toBe(false);

    const loaded = await seedAndLoad(FIXTURES);
    expect(loaded.isLoaded).toBe(true);
  });

  it('totalSeries reflects the indexed row count', async () => {
    const svc = await seedAndLoad(FIXTURES);
    expect(svc.totalSeries).toBe(FIXTURES.length);
  });

  it('readiness is ready when loaded successfully', async () => {
    const svc = await seedAndLoad(FIXTURES);
    expect(svc.readiness).toEqual({ status: 'ready' });
  });

  it('lookupByIds hydrates metadata for the given series ids', async () => {
    const svc = await seedAndLoad(FIXTURES);
    const map = await svc.lookupByIds(['TEST_CPI_003', 'TEST_UNEMP_001', 'NOPE']);
    expect(map.get('TEST_CPI_003')?.title).toBe('CPI-U All Items Urban Average');
    expect(map.get('TEST_UNEMP_001')?.areaName).toBe('United States');
    expect(map.has('NOPE')).toBe(false);
  });
});

describe('BlsCatalogService.readiness (#112)', () => {
  const surveyCount = catalogSurveyList(false).split(',').length;

  /** Hold every download until the returned release runs or its request aborts, then serve `files`. */
  function holdDownloads(files: Record<string, string>): () => void {
    serveLabstat(files);
    const serveNow = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(globalThis.fetch).mockImplementation(async (url, init) => {
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        void gate.then(resolve);
      });
      return serveNow(url, init);
    });
    return release;
  }

  it('is loading through a cold harvest, between its attempts too, and unavailable naming the stop once it rejects', async () => {
    const { requested } = serveLabstat({});
    const lastSeries = requestOf(`${catalogSurveyList(false).split(',').at(-1)}.series`);
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', join(tmpDir, 'cold-attempts.db'));
    const loading = svc.load(2);
    const settled = loading.then(
      () => 'resolved',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );

    // Every survey failed on the first attempt; the second waits out its backoff.
    await lastSeries;
    expect(requested.filter((f) => f.endsWith('.series'))).toHaveLength(surveyCount);
    expect(svc.readiness).toEqual({ status: 'loading' });
    await expect(svc.search(searchInput('unemployment'))).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'catalog_loading', retryable: true },
    });
    // Hydration for the data tools is unchanged: off until a load finishes.
    expect(svc.isLoaded).toBe(false);
    expect((await svc.lookupByIds(['LNS14000000'])).size).toBe(0);

    await svc.shutdown();
    expect(await settled).toMatch(/stopped by shutdown/);
    expect(svc.readiness).toEqual({
      status: 'unavailable',
      error: 'Catalog load stopped: Catalog harvest stopped by shutdown.',
    });
    expect(requested.filter((f) => f.endsWith('.series'))).toHaveLength(surveyCount);
  });

  it('is unavailable after an empty cold load, loading while the next check retries, and ready once series land', async () => {
    serveLabstat({});
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', join(tmpDir, 'empty-retry.db'));
    await svc.load(1);

    const emptyError =
      'Catalog load failed after 1 attempt — all LABSTAT downloads returned empty.';
    expect(svc.readiness).toEqual({ status: 'unavailable', error: emptyError });
    expect(svc.isLoaded).toBe(true);
    await expect(svc.search(searchInput('unemployment'))).rejects.toMatchObject({
      code: JsonRpcErrorCode.InternalError,
      message: expect.stringContaining(emptyError),
      data: { reason: 'catalog_unavailable' },
    });

    const release = holdDownloads(JT_FILES);
    const retry = svc.load(1);
    expect(svc.readiness).toEqual({ status: 'loading' });
    release();
    await retry;
    expect(svc.readiness).toEqual({ status: 'ready' });
    expect((await svc.search(searchInput('JTS000000000000000QUR'))).series[0]?.seriesId).toBe(
      'JTS000000000000000QUR',
    );
    await svc.shutdown();
  });

  it('stays ready while a stale index refreshes and after a refresh that fetches nothing', async () => {
    const dbPath = join(tmpDir, 'stale-ready.db');
    const store = createCatalogStore(dbPath);
    await store.applyBatch(FIXTURES.map(toMirrorRow), []);
    await store.writeState({
      status: 'complete',
      completedAt: new Date(Date.now() - 1_000 * 3_600_000).toISOString(),
      checkpoint: catalogSurveyList(false),
    });
    await store.close();

    const release = holdDownloads({});
    const held = requestOf();
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    const refreshing = svc.load(1);
    await held;
    expect(svc.readiness).toEqual({ status: 'ready' });
    release();
    await refreshing;
    expect(svc.readiness).toEqual({ status: 'ready' });
    expect(svc.totalSeries).toBe(FIXTURES.length);
    await svc.shutdown();
  });
});

describe('BlsCatalogService.load (cold harvest)', () => {
  const BASE_URL = 'https://download.bls.gov/pub/time.series';
  const keys = [
    'area_code',
    'item_code',
    'industry_code',
    'periodicity_code',
    'product_code',
    'group_code',
    'state_code',
    'dataelement_code',
    'sizeclass_code',
    'ratelevel_code',
    'occupation_code',
    'comp_code',
    'ownership_code',
    'measure_code',
    'sector_code',
    'duration_code',
    'estimate_code',
    'data_type_code',
    'tdat_code',
    'datatype_code',
    'fips_code',
  ];
  const SERIES_TEXT = `series_id\tseries_title\tseasonal\t${keys.join('\t')}\nLNS14000000\tUnemployment Rate\tS\t${keys.map(() => 'x').join('\t')}\n`;
  const TABLE_TEXT = `${keys.join('\t')}\tlabel_text\n${keys.map(() => 'x').join('\t')}\tDecoded label\n`;
  const fixtureBody = (url: unknown) =>
    String(url).endsWith('.series')
      ? SERIES_TEXT
      : (OE_TABLE_FILES[String(url).slice(String(url).lastIndexOf('/') + 1)] ?? TABLE_TEXT);

  // Complete declared tables keep these tests focused on transport and persistence.
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  it('sends the configured User-Agent and builds the index from a live harvest', async () => {
    const ua = 'test-bls-mcp/1.0 (casey@caseyjhand.com)';
    const captured: Headers[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (init?.headers) captured.push(new Headers(init.headers));
      return Promise.resolve(new Response(fixtureBody(url), { status: 200 }));
    });

    const dbPath = join(tmpDir, 'cold.db');
    const svc = new BlsCatalogService(BASE_URL, ua, dbPath, 168, false);
    await svc.load(1);

    expect(svc.isLoaded).toBe(true);
    expect(svc.totalSeries).toBeGreaterThan(0);
    expect(captured.length).toBeGreaterThan(0);
    for (const h of captured) {
      expect(h.get('User-Agent')).toBe(ua);
    }
  });

  it('serves the persisted index on the next boot without re-fetching', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((url) =>
        Promise.resolve(new Response(fixtureBody(url), { status: 200 })),
      );

    const dbPath = join(tmpDir, 'warm.db');
    const first = new BlsCatalogService(BASE_URL, 'ua/1.0', dbPath, 168, false);
    await first.load(1);
    expect(first.totalSeries).toBeGreaterThan(0);
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0);

    fetchSpy.mockClear();
    const second = new BlsCatalogService(BASE_URL, 'ua/1.0', dbPath, 168, false);
    await second.load(1);
    expect(second.totalSeries).toBe(first.totalSeries);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('excludes the OES survey by default and includes it when opted in', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      urls.push(String(url));
      return Promise.resolve(new Response(SERIES_TEXT, { status: 200 }));
    });

    const offSvc = new BlsCatalogService(BASE_URL, 'ua/1.0', join(tmpDir, 'off.db'), 168, false);
    await offSvc.load(1);
    expect(urls.some((u) => u.includes('/oe/oe.series'))).toBe(false);

    urls.length = 0;
    const onSvc = new BlsCatalogService(BASE_URL, 'ua/1.0', join(tmpDir, 'on.db'), 168, true);
    await onSvc.load(1);
    expect(urls.some((u) => u.includes('/oe/oe.series'))).toBe(true);
  });

  it('harvests the ap Average Price survey, never the sa employment survey, and labels rows with the ap name (#43)', async () => {
    // Production ap.series carries series_title per row; this fixture omits it so the
    // fallback title synthesis fires and the survey name becomes observable.
    const AP_SERIES = 'series_id\tarea_code\titem_code\nAPU0000701111\t0000\t701111\n';
    const AP_AREA = 'area_code\tarea_name\n0000\tU.S. city average\n';
    const AP_ITEM = 'item_code\titem_name\n701111\tFlour, white, all purpose, per lb.\n';
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const u = String(url);
      urls.push(u);
      if (u.includes('/ap/ap.series'))
        return Promise.resolve(new Response(AP_SERIES, { status: 200 }));
      if (u.includes('/ap/ap.area')) return Promise.resolve(new Response(AP_AREA, { status: 200 }));
      if (u.includes('/ap/ap.item')) return Promise.resolve(new Response(AP_ITEM, { status: 200 }));
      // Every other survey contributes nothing, isolating the ap harvest.
      return Promise.resolve(new Response('', { status: 404 }));
    });

    const svc = new BlsCatalogService(BASE_URL, 'ua/1.0', join(tmpDir, 'ap.db'), 168, false);
    await svc.load(1);

    // abbr fix: the harvest fetches the ap flat files and never the sa ones.
    expect(urls.some((u) => u.includes('/ap/ap.series'))).toBe(true);
    expect(urls.some((u) => u.includes('/sa/'))).toBe(false);

    // name fix: the ap survey name flows into the synthesized title (row had no series_title).
    const result = await svc.search({
      query: 'APU0000701111',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 5,
    });
    expect(result.series.length).toBeGreaterThan(0);
    expect(result.series[0]!.seriesId).toBe('APU0000701111');
    expect(result.series[0]!.title).toContain('Consumer Price Index - Average Price Data');
  });

  it('harvests the cw CPI-W survey so CWUR series resolve by exact SeriesID (#51)', async () => {
    // Mirrors production cw.series, which does carry series_title per row.
    const CW_SERIES =
      'series_id\tarea_code\titem_code\tseasonal\tperiodicity_code\tbase_code\tbase_period\tseries_title\n' +
      'CWUR0000SA0\t0000\tSA0\tU\tR\tS\t1982-84=100\tAll items in U.S. city average, urban wage earners and clerical workers, not seasonally adjusted\n';
    const CW_AREA = 'area_code\tarea_name\n0000\tU.S. city average\n';
    const CW_ITEM = 'item_code\titem_name\nSA0\tAll items\n';
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const u = String(url);
      urls.push(u);
      if (u.includes('/cw/cw.series'))
        return Promise.resolve(new Response(CW_SERIES, { status: 200 }));
      if (u.includes('/cw/cw.area')) return Promise.resolve(new Response(CW_AREA, { status: 200 }));
      if (u.includes('/cw/cw.item')) return Promise.resolve(new Response(CW_ITEM, { status: 200 }));
      if (u.includes('/cw/cw.periodicity'))
        return Promise.resolve(new Response('periodicity_code\tperiodicity_name\nR\tMonthly\n'));
      // Every other survey contributes nothing, isolating the cw harvest.
      return Promise.resolve(new Response('', { status: 404 }));
    });

    const svc = new BlsCatalogService(BASE_URL, 'ua/1.0', join(tmpDir, 'cw.db'), 168, false);
    await svc.load(1);

    expect(urls.some((u) => u.includes('/cw/cw.series'))).toBe(true);

    // The reported repro: an exact SeriesID lookup returned zero results.
    const exact = await svc.search({
      query: 'CWUR0000SA0',
      survey: undefined,
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 5,
    });
    expect(exact.series[0]!.seriesId).toBe('CWUR0000SA0');
    expect(exact.series[0]!.surveyAbbr).toBe('CW');

    // ...as did a survey-filtered concept query.
    const filtered = await svc.search({
      query: 'all items',
      survey: 'CW',
      area: undefined,
      seasonal_adjustment: undefined,
      limit: 5,
    });
    expect(filtered.series.length).toBeGreaterThan(0);
    expect(filtered.series[0]!.seriesId).toBe('CWUR0000SA0');
  });
});

// ---------------------------------------------------------------------------
// LABSTAT code-table decoding (#63, #83)
// ---------------------------------------------------------------------------

const LABSTAT_URL = 'https://download.bls.gov/pub/time.series';

/**
 * Serve `files` (keyed by file name, e.g. `jt.series`) at their LABSTAT URLs;
 * every other URL 404s. Captures the service's stderr warnings. Returns the file
 * names requested, in order, and the warnings written.
 */
function serveLabstat(files: Record<string, string>): { requested: string[]; warnings: string[] } {
  const requested: string[] = [];
  const warnings: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    const u = String(url);
    const file = u.slice(u.lastIndexOf('/') + 1);
    requested.push(file);
    const body = files[file];
    return Promise.resolve(
      body === undefined ? new Response('', { status: 404 }) : new Response(body, { status: 200 }),
    );
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    warnings.push(String(chunk));
    return true;
  });
  return { requested, warnings };
}

/** Cold-harvest a fresh index from `files` and return the loaded service. */
async function harvestFrom(
  files: Record<string, string>,
  opts: { includeOes?: boolean } = {},
): Promise<{ svc: BlsCatalogService; requested: string[]; warnings: string[] }> {
  const { requested, warnings } = serveLabstat(files);
  const svc = new BlsCatalogService(
    LABSTAT_URL,
    'ua/1.0',
    join(tmpDir, `harvest-${dbCounter++}.db`),
    168,
    opts.includeOes ?? false,
  );
  await svc.load(1);
  return { svc, requested, warnings };
}

function searchInput(
  query: string,
  opts: { survey?: string; area?: string; limit?: number } = {},
): Parameters<BlsCatalogService['search']>[0] {
  return {
    query,
    survey: opts.survey,
    area: opts.area,
    seasonal_adjustment: undefined,
    limit: opts.limit ?? 10,
  };
}

const PERIODS = ['', '2000', 'M12', '2026', 'M07'];

/** Real jt.* rows (2026-09-23): national, state, region, industry, and size-class series. */
const JT_FILES: Record<string, string> = {
  'jt.series': tsv(
    [
      'series_id                     ',
      'seasonal',
      'industry_code',
      'state_code',
      'area_code',
      'sizeclass_code',
      'dataelement_code',
      'ratelevel_code',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    ['JTS000000000000000JOL         ', 'S', '000000', '00', '00000', '00', 'JO', 'L', ...PERIODS],
    ['JTS000000000000000QUL         ', 'S', '000000', '00', '00000', '00', 'QU', 'L', ...PERIODS],
    ['JTS000000000000000QUR         ', 'S', '000000', '00', '00000', '00', 'QU', 'R', ...PERIODS],
    ['JTU000000000000000QUR         ', 'U', '000000', '00', '00000', '00', 'QU', 'R', ...PERIODS],
    ['JTS000000010000000QUR         ', 'S', '000000', '01', '00000', '00', 'QU', 'R', ...PERIODS],
    ['JTS000000060000000JOL         ', 'S', '000000', '06', '00000', '00', 'JO', 'L', ...PERIODS],
    ['JTS000000060000000JOR         ', 'S', '000000', '06', '00000', '00', 'JO', 'R', ...PERIODS],
    ['JTS000000060000000QUR         ', 'S', '000000', '06', '00000', '00', 'QU', 'R', ...PERIODS],
    ['JTS300000000000000JOR         ', 'S', '300000', '00', '00000', '00', 'JO', 'R', ...PERIODS],
    ['JTS100000000000001HIL         ', 'S', '100000', '00', '00000', '01', 'HI', 'L', ...PERIODS],
    ['JTS000000MW0000000HIL         ', 'S', '000000', 'MW', '00000', '00', 'HI', 'L', ...PERIODS],
  ),
  'jt.dataelement': tsv(
    ['dataelement_code', 'dataelement_text', 'display_level', 'selectable', 'sort_sequence'],
    ['HI', 'Hires', '0', 'T', '2'],
    ['JO', 'Job openings', '0', 'T', '1'],
    ['QU', 'Quits', '1', 'T', '4'],
  ),
  'jt.industry': tsv(
    ['industry_code', 'industry_text', 'display_level', 'selectable', 'sort_sequence'],
    ['000000', 'Total nonfarm', '0', 'T', '1'],
    ['100000', 'Total private', '1', 'T', '2'],
    ['300000', 'Manufacturing', '2', 'T', '6'],
  ),
  'jt.state': tsv(
    ['state_code', 'state_text', 'display_level', 'selectable', 'sort_sequence'],
    ['00', 'Total US', '0', 'T', '1'],
    ['01', 'Alabama', '2', 'T', '6'],
    ['06', 'California', '2', 'T', '10'],
    ['MW', 'Midwest region', '1', 'T', '4'],
  ),
  'jt.sizeclass': tsv(
    ['sizeclass_code', 'sizeclass_text', 'display_level', 'selectable', 'sort_sequence'],
    ['00', 'All size classes', '0', 'T', '1'],
    ['01', '1 to 9 employees', '1', 'T', '2'],
  ),
  'jt.ratelevel': tsv(
    ['ratelevel_code', 'ratelevel_text', 'display_level', 'selectable', 'sort_sequence'],
    ['L', 'Level - In Thousands', '0', 'T', '2'],
    ['R', 'Rate', '0', 'T', '1'],
  ),
  // Constant `00000` on every jt.series row — must never become the area.
  'jt.area': tsv(
    ['area_code', 'area_text', 'display_level', 'selectable', 'sort_sequence'],
    ['00000', 'All areas', '0', 'T', '1'],
  ),
};

/** Real pr.* rows: one sector/measure crossed with every duration. */
const PR_FILES: Record<string, string> = {
  'pr.series': tsv(
    [
      'series_id        ',
      'sector_code',
      'class_code',
      'measure_code',
      'duration_code',
      'seasonal',
      'base_year',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    ['PRS85006091      ', '8500', '6', '09', '1', 'S', '-', '', '1948', 'Q01', '2026', 'Q02'],
    ['PRS85006092      ', '8500', '6', '09', '2', 'S', '-', '', '1947', 'Q02', '2026', 'Q02'],
    ['PRS85006093      ', '8500', '6', '09', '3', 'S', '2017', '', '1947', 'Q01', '2026', 'Q02'],
    ['PRS85006112      ', '8500', '6', '11', '2', 'S', '-', '', '1947', 'Q02', '2026', 'Q02'],
    ['PRS85006113      ', '8500', '6', '11', '3', 'S', '2017', '', '1947', 'Q01', '2026', 'Q02'],
    ['PRS30006093      ', '3000', '6', '09', '3', 'S', '2017', '', '1987', 'Q01', '2026', 'Q02'],
  ),
  'pr.measure': tsv(
    ['measure_code', 'measure_text', 'display_level', 'selectable', 'sort_sequence'],
    ['09', 'Labor productivity (output per hour)', '0', 'T', '1'],
    ['11', 'Unit labor costs', '0', 'T', '7'],
  ),
  'pr.sector': tsv(
    ['sector_code', 'sector_name', 'display_level', 'selectable', 'sort_sequence'],
    ['3000', 'Manufacturing', '0', 'T', '4'],
    ['8500', 'Nonfarm Business', '0', 'T', '1'],
  ),
  'pr.duration': tsv(
    ['duration_code', 'duration_text', 'display_level', 'selectable', 'sort_sequence'],
    ['1', '% Change same quarter 1 year ago', '0', 'T', '1'],
    ['2', '% Change from previous quarter', '0', 'T', '2'],
    ['3', 'Index (2017=100)', '0', 'T', '3'],
  ),
};

/**
 * Real ec.* rows. `ec.compensation` keys on `comp_code` (not its file stem), and
 * `ec.group` is space-delimited with a trailing `.` line — both as upstream ships them.
 */
const EC_FILES: Record<string, string> = {
  'ec.series': tsv(
    [
      'series_id',
      'comp_code',
      'group_code',
      'ownership_code',
      'periodicity_code',
      'seasonal',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    ['ECS10001I        ', '1', '000', '1', 'I', 'S', '          ', '1982', 'Q01', '2005', 'Q04'],
    ['ECU10001I        ', '1', '000', '1', 'I', 'U', '          ', '1981', 'Q02', '2005', 'Q04'],
    ['ECS20002I        ', '2', '000', '2', 'I', 'S', '          ', '1980', 'Q01', '2005', 'Q04'],
    ['ECS20002Q        ', '2', '000', '2', 'Q', 'S', '          ', '1980', 'Q02', '2005', 'Q04'],
    ['ECS22302I        ', '2', '230', '2', 'I', 'S', '          ', '1980', 'Q01', '2005', 'Q04'],
    ['ECS22402I        ', '2', '240', '2', 'I', 'S', '          ', '1975', 'Q03', '2005', 'Q04'],
  ),
  'ec.compensation': tsv(
    ['comp_code', 'comp_text'],
    ['1', 'Total compensation'],
    ['2', 'Wages and salaries'],
    ['3', 'Benefits'],
  ),
  'ec.group':
    'group_code      group_name\r\n' +
    '000     All workers\r\n' +
    '101     Production and non-supervisory occupations\r\n' +
    '230     Construction\r\n' +
    '240     Manufacturing\r\n' +
    '.\r\n',
  'ec.ownership': tsv(
    ['ownership_code', 'ownership_name'],
    ['1', 'Civilian'],
    ['2', 'Private industry'],
    ['3', 'State and local government'],
  ),
  'ec.periodicity': tsv(
    ['periodicity_code', 'periodicity_text'],
    ['A', '12 month percent cha'],
    ['I', 'Index number'],
    ['Q', '3 month percent chan'],
  ),
};

/**
 * Real measure tables (2026-11-01): the tables whose labels BLS's API returns
 * verbatim as `catalog.measure_data_type` (#127).
 */
const CE_DATATYPE = tsv(
  ['data_type_code', 'data_type_text'],
  ['01', 'ALL EMPLOYEES, THOUSANDS'],
  ['03', 'AVERAGE HOURLY EARNINGS OF ALL EMPLOYEES'],
);
const LN_TDAT = tsv(
  ['tdat_code', 'tdat_text'],
  ['00', 'Number in thousands'],
  ['01', 'Percent or rate'],
);
const MP_MEASURE = tsv(
  ['measure_code', 'measure_text', 'display_level', 'selectable', 'sort_sequence'],
  ['01', 'Total factor productivity', '0', 'T', '1'],
  ['03', 'Combined inputs', '0', 'T', '5'],
);
const CM_DATATYPE = tsv(
  ['datatype_code', 'datatype_text', 'display_level', 'selectable', 'sort_sequence'],
  ['D', 'Cost of compensation (Cost per hour worked)', '0', 'T', '39'],
  ['P', 'Percent of total compensation', '0', 'T', '40'],
);

/** Distinct `title|seasonal` pairs across `ids`. */
async function distinctTitleSeasonal(svc: BlsCatalogService, ids: string[]): Promise<number> {
  const rows = await svc.lookupByIds(ids);
  expect(rows.size).toBe(ids.length);
  return new Set([...rows.values()].map((s) => `${s.title}|${s.seasonal}`)).size;
}

describe('BlsCatalogService.load — LABSTAT decoding (characterization)', () => {
  it('decodes CPI area and item names and keeps the upstream series_title', async () => {
    const { svc } = await harvestFrom({
      'cu.series': tsv(
        [
          'series_id        ',
          'area_code',
          'item_code',
          'seasonal',
          'periodicity_code',
          'base_code',
          'base_period',
          'series_title',
          'footnote_codes',
          'begin_year',
          'begin_period',
          'end_year',
          'end_period',
        ],
        [
          'CUSR0000SA0      ',
          '0000',
          'SA0',
          'S',
          'R',
          'S',
          '1982-84=100',
          'All items in U.S. city average, all urban consumers, seasonally adjusted',
          '',
          '1947',
          'M01',
          '2026',
          'M08',
        ],
      ),
      'cu.area': tsv(
        ['area_code', 'area_name', 'display_level', 'selectable', 'sort_sequence'],
        ['0000', 'U.S. city average', '0', 'T', '1'],
      ),
      'cu.item': tsv(
        ['item_code', 'item_name', 'display_level', 'selectable', 'sort_sequence'],
        ['SA0', 'All items', '0', 'T', '1'],
      ),
      'cu.periodicity': tsv(['periodicity_code', 'periodicity_name'], ['R', 'Monthly']),
    });

    const row = (await svc.lookupByIds(['CUSR0000SA0'])).get('CUSR0000SA0');
    expect(row).toEqual({
      seriesId: 'CUSR0000SA0',
      title: 'All items in U.S. city average, all urban consumers, seasonally adjusted',
      surveyAbbr: 'CU',
      areaName: 'U.S. city average',
      itemName: 'All items',
      measure: 'All items',
      seasonal: true,
      frequency: 'Monthly',
      startYear: 1947,
      endYear: 2026,
      endPeriod: 'M08',
    });
  });

  it('keeps series_title verbatim for a survey that ships one (CE)', async () => {
    const { svc } = await harvestFrom({
      'ce.series': tsv(
        [
          'series_id        ',
          'supersector_code',
          'industry_code',
          'data_type_code',
          'seasonal',
          'series_title',
          'footnote_codes',
          'begin_year',
          'begin_period',
          'end_year',
          'end_period',
        ],
        [
          'CES2000000001    ',
          '20',
          '20000000',
          '01',
          'S',
          'All employees, thousands, construction, seasonally adjusted',
          '',
          '1939',
          'M01',
          '2026',
          'M08',
        ],
      ),
      'ce.industry': tsv(['industry_code', 'industry_name'], ['20000000', 'Construction']),
      'ce.datatype': CE_DATATYPE,
    });
    const row = (await svc.lookupByIds(['CES2000000001'])).get('CES2000000001');
    expect(row?.title).toBe('All employees, thousands, construction, seasonally adjusted');
    expect(row?.seasonal).toBe(true);
  });
});

describe('BlsCatalogService.load — coverage (#90)', () => {
  it('keeps header-keyed and historical EC omitted-footnote-header coverage aligned', async () => {
    const normal = await harvestFrom(EC_FILES);
    const normalRow = (await normal.svc.lookupByIds(['ECS10001I'])).get('ECS10001I');
    expect(normalRow).toMatchObject({ startYear: 1982, endYear: 2005, endPeriod: 'Q04' });
    await normal.svc.shutdown();
    const { svc } = await harvestFrom({
      ...JT_FILES,
      ...EC_FILES,
      'ec.series': EC_FILES['ec.series']!.replace('footnote_codes\t', ''),
    });
    const rows = await svc.lookupByIds(['ECS10001I', 'JTS000000000000000QUR']);
    expect(rows.get('ECS10001I')).toMatchObject({
      startYear: 1982,
      endYear: 2005,
      endPeriod: 'Q04',
    });
    expect(rows.get('ECS10001I')).toEqual(normalRow);
    expect(rows.get('JTS000000000000000QUR')).toMatchObject({
      startYear: 2000,
      endYear: 2026,
      endPeriod: 'M07',
    });
    await svc.shutdown();
  });

  it('omits each invalid or missing coverage value independently', async () => {
    const { svc } = await harvestFrom({
      'ln.series': tsv(
        [
          'series_id',
          'series_title',
          'periodicity_code',
          'tdat_code',
          'end_period',
          'end_year',
          'begin_year',
        ],
        ['SPARSE1', 'Sparse coverage', 'M', '01', 'M08', '2026', ''],
        ['SPARSE2', 'Sparse coverage', 'M', '01', '', '20x6', '1948'],
        ['SPARSE3', 'Sparse coverage', 'M', '01', 'Q02', '2026.0', '0000'],
      ),
      'ln.periodicity': tsv(['periodicity_code', 'periodicity_text'], ['M', 'Monthly']),
      'ln.tdat': LN_TDAT,
    });
    const rows = await svc.lookupByIds(['SPARSE1', 'SPARSE2', 'SPARSE3']);
    expect(rows.get('SPARSE1')).toMatchObject({ endYear: 2026, endPeriod: 'M08' });
    expect(rows.get('SPARSE1')).not.toHaveProperty('startYear');
    expect(rows.get('SPARSE2')).toMatchObject({ startYear: 1948 });
    expect(rows.get('SPARSE2')).not.toHaveProperty('endYear');
    expect(rows.get('SPARSE2')).not.toHaveProperty('endPeriod');
    expect(rows.get('SPARSE3')).not.toHaveProperty('startYear');
    expect(rows.get('SPARSE3')).not.toHaveProperty('endYear');
    expect(rows.get('SPARSE3')).toHaveProperty('endPeriod', 'Q02');
    await svc.shutdown();
  });
});

describe('BlsCatalogService.load — declared table failures (#94)', () => {
  it.each(['missing', 'invalid', 'empty', 'rejected', 'body-read'])(
    'preserves the complete prior survey on %s table failure, retries, then recovers',
    async (failure) => {
      const dbPath = join(tmpDir, `table-${failure}.db`);
      const old = createCatalogStore(dbPath);
      const prior = {
        seriesId: 'JTS000000000000000QUR',
        title: 'Old quits',
        surveyAbbr: 'JT',
        seasonal: true,
        areaName: 'Old area',
        itemName: 'Old item',
        frequency: 'Quarterly',
        startYear: 1982,
        endYear: 2005,
        endPeriod: 'Q04',
      };
      await old.applyBatch(
        [toMirrorRow(prior), toMirrorRow({ ...prior, seriesId: 'KEEP_DELETED' })],
        [],
      );
      await old.writeState({
        status: 'complete',
        completedAt: new Date().toISOString(),
        checkpoint: catalogSurveyList(true),
      });
      await old.close();
      const files = { ...JT_FILES, ...EC_FILES };
      if (failure === 'missing') delete files['jt.dataelement'];
      if (failure === 'invalid') files['jt.dataelement'] = 'wrong\theader\nJO\tJob openings\n';
      if (failure === 'empty') files['jt.dataelement'] = 'dataelement_code\tdataelement_text\n';
      const { requested } = serveLabstat(files);
      const normalFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
      if (failure === 'rejected' || failure === 'body-read') {
        vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
          if (String(url).endsWith('/jt.dataelement')) {
            requested.push('jt.dataelement');
            if (failure === 'rejected') return Promise.reject(new Error('network failure'));
            const response = new Response('');
            vi.spyOn(response, 'text').mockRejectedValue(new Error('body failure'));
            return Promise.resolve(response);
          }
          return normalFetch(url, init);
        });
      }
      const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
      await svc.load(1);
      expect((await svc.lookupByIds([prior.seriesId])).get(prior.seriesId)).toEqual(prior);
      expect((await svc.lookupByIds(['KEEP_DELETED'])).has('KEEP_DELETED')).toBe(true);
      expect((await svc.lookupByIds(['ECS10001I'])).has('ECS10001I')).toBe(true);
      const attempts = requested.length;
      const stateStore = createCatalogStore(dbPath);
      const state = await stateStore.readState();
      expect(state.status).toBe('error');
      expect(state.completedAt).toBeDefined();
      expect(state.checkpoint).toBe(catalogSurveyList(false));
      await stateStore.close();
      await svc.load(1);
      expect(requested.length).toBeGreaterThan(attempts);
      // The retry requests the failed survey's files only, never EC's, which succeeded (#104).
      const retried = requested.slice(attempts);
      expect(retried).toContain('jt.series');
      expect(retried).toContain('jt.dataelement');
      expect(retried.filter((f) => f.startsWith('ec.'))).toEqual([]);
      await svc.shutdown();
      serveLabstat({ ...JT_FILES, ...EC_FILES });
      const recovered = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
      await recovered.load(1);
      expect((await recovered.lookupByIds([prior.seriesId])).get(prior.seriesId)?.title).toContain(
        'Quits - Total nonfarm',
      );
      expect((await recovered.lookupByIds(['KEEP_DELETED'])).has('KEEP_DELETED')).toBe(false);
      await recovered.shutdown();
    },
  );
});

describe('BlsCatalogService.load — retrying failed surveys (#104)', () => {
  const HOUR = 3_600_000;
  const T0 = Date.parse('2026-10-01T00:00:00Z');
  const surveys = catalogSurveyList(false).split(',');
  const healthySeries = surveys.filter((a) => a !== 'jt').map((a) => `${a}.series`);
  /** Key columns of the composite declared keys; every other key is `{table}_code`. */
  const COMPOSITE_KEYS = [
    'industry_code',
    'product_code',
    'group_code',
    'item_code',
    'comp_code',
    'data_type_code',
  ];

  type Served = (init: RequestInit | undefined) => Promise<Response>;
  const unavailable: Served = () => Promise.resolve(new Response('busy', { status: 503 }));
  /** Hangs until the request aborts, as a stalled download does. */
  const hang: Served = (init) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  const storeOf = (svc: BlsCatalogService) =>
    (svc as unknown as { store: ReturnType<typeof createCatalogStore> }).store;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Serve every survey one fresh row (`{ABBR}NEW`) and every declared table a
   * decoding row, except the files `failing` answers — mutable between checks.
   * A `.series` body names every key column the table requests so far have:
   * a survey's tables are requested before its `.series` file.
   */
  function serveSurveys(): {
    requested: string[];
    lines: string[];
    failing: Record<string, Served>;
  } {
    const requested: string[] = [];
    const lines: string[] = [];
    const failing: Record<string, Served> = {};
    const keys = new Set(COMPOSITE_KEYS);
    const row = (columns: string[]) => columns.map(() => 'x').join('\t');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const file = String(url).slice(String(url).lastIndexOf('/') + 1);
      requested.push(file);
      const [abbr = '', table = ''] = file.split('.');
      const failure = failing[file];
      if (failure) return failure(init);
      const oe = OE_TABLE_FILES[file];
      if (oe !== undefined) return new Response(oe);
      if (table !== 'series') {
        keys.add(`${table}_code`);
        const header = [...COMPOSITE_KEYS, `${table}_code`];
        return new Response(`${header.join('\t')}\tlabel_text\n${row(header)}\tDecoded\n`);
      }
      const header = [...keys];
      return new Response(
        `series_id\tseries_title\tseasonal\t${header.join('\t')}\n${abbr.toUpperCase()}NEW\tSeries ${abbr}\tS\t${row(header)}\n`,
      );
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    return { requested, lines, failing };
  }

  /** Persist a complete index holding `{ABBR}OLD` for every configured survey, completed `ageHours` ago. */
  async function seedComplete(path: string, ageHours: number): Promise<void> {
    const store = createCatalogStore(path);
    await store.applyBatch(
      surveys.map((abbr) =>
        toMirrorRow({
          seriesId: `${abbr.toUpperCase()}OLD`,
          title: `Old ${abbr}`,
          surveyAbbr: abbr.toUpperCase(),
          seasonal: true,
        }),
      ),
      [],
    );
    await store.writeState({
      status: 'complete',
      completedAt: new Date(Date.now() - ageHours * HOUR).toISOString(),
      total: surveys.length,
      checkpoint: catalogSurveyList(false),
    });
    await store.close();
  }

  /**
   * A service over a stale complete index whose first check harvests every
   * survey and fails JT's `.series` (HTTP 503) — JT's first failure.
   */
  async function afterJtFails(ttlHours = 168) {
    const path = join(tmpDir, `retry-${dbCounter++}.db`);
    await seedComplete(path, 200);
    const served = serveSurveys();
    served.failing['jt.series'] = unavailable;
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, ttlHours, false);
    await svc.load(1);
    return { ...served, svc, path };
  }

  /** The files one more check requests. */
  async function nextCheck(svc: BlsCatalogService, requested: string[]): Promise<string[]> {
    const before = requested.length;
    await svc.load(1);
    return requested.slice(before);
  }

  async function has(svc: BlsCatalogService, id: string): Promise<boolean> {
    return (await svc.lookupByIds([id])).has(id);
  }

  it('retries only the failed survey and its declared tables on the next check of a warm index', async () => {
    const { svc, requested } = await afterJtFails();
    expect(await has(svc, 'JTOLD')).toBe(true);
    expect(await has(svc, 'CUOLD')).toBe(false);
    expect(await has(svc, 'CUNEW')).toBe(true);

    const retry = await nextCheck(svc, requested);
    expect(retry).toContain('jt.series');
    expect(retry.length).toBeGreaterThan(1);
    expect(retry.filter((f) => !f.startsWith('jt.'))).toEqual([]);
    await svc.shutdown();
  });

  /** A 200 whose body errors on its first read, as a connection reset after the headers does. */
  const unreadable: Served = () => Promise.resolve(erroringBody(new Error('connection reset')));

  it.each([
    ['an unreadable body', 168, [1, 3, 7, 15], unreadable],
    ['HTTP 503', 4, [1, 3, 7, 11, 15], unavailable],
  ])(
    'backs off a survey whose .series keeps failing (%s, TTL %i h): one download at checks %j after its first failure',
    async (_, ttlHours, retries, failure) => {
      const { svc, requested, failing } = await afterJtFails(ttlHours);
      failing['jt.series'] = failure;
      const hits: number[] = [];
      for (let check = 1; check <= 16; check++) {
        const files = await nextCheck(svc, requested);
        expect(files.filter((f) => !f.startsWith('jt.'))).toEqual([]);
        const downloads = files.filter((f) => f === 'jt.series').length;
        expect(downloads).toBeLessThanOrEqual(1);
        if (downloads > 0) hits.push(check);
      }
      expect(hits).toEqual(retries);
      await svc.shutdown();
    },
  );

  it('returns a recovered survey to TTL scheduling', async () => {
    const { svc, requested, failing } = await afterJtFails();
    for (let check = 1; check < 7; check++) await nextCheck(svc, requested);
    delete failing['jt.series'];
    expect(await nextCheck(svc, requested)).toContain('jt.series'); // check 7 succeeds
    expect(await has(svc, 'JTNEW')).toBe(true);

    for (let check = 8; check <= 30; check++) expect(await nextCheck(svc, requested)).toEqual([]);
    vi.setSystemTime(T0 + 169 * HOUR);
    expect(await nextCheck(svc, requested)).toContain('jt.series');
    await svc.shutdown();
  });

  it('re-harvests the healthy surveys once when their TTL lapses while another still fails', async () => {
    const { svc, requested } = await afterJtFails();
    await nextCheck(svc, requested); // check 1: JT retries and fails again; next JT retry at check 3

    vi.setSystemTime(T0 + 169 * HOUR);
    const lapsed = await nextCheck(svc, requested); // check 2
    expect(lapsed.filter((f) => f.endsWith('.series')).sort()).toEqual(healthySeries.sort());

    vi.setSystemTime(T0 + 170 * HOUR);
    const next = await nextCheck(svc, requested); // check 3: JT's retry only
    expect(next.filter((f) => f.endsWith('.series'))).toEqual(['jt.series']);
    await svc.shutdown();
  });

  it('makes one attempt per survey on a warm index when every .series fails, and keeps serving', async () => {
    const path = join(tmpDir, `outage-${dbCounter++}.db`);
    await seedComplete(path, 200);
    const { requested, failing } = serveSurveys();
    for (const abbr of surveys) failing[`${abbr}.series`] = unavailable;
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);

    await svc.load(); // the default three attempts apply only to an index with no series
    for (const abbr of surveys) {
      expect(requested.filter((f) => f === `${abbr}.series`)).toHaveLength(1);
    }
    expect(svc.readiness).toEqual({ status: 'ready' });
    expect(svc.totalSeries).toBe(surveys.length);
    expect(await has(svc, 'CUOLD')).toBe(true);
    await svc.shutdown();
  });

  it('retries an index with no series at every check and omits a survey that keeps failing', async () => {
    const { requested, failing } = serveSurveys();
    for (const abbr of surveys) failing[`${abbr}.series`] = unavailable;
    const svc = new BlsCatalogService(
      LABSTAT_URL,
      'ua/1.0',
      join(tmpDir, `cold-${dbCounter++}.db`),
    );
    for (let check = 1; check <= 3; check++) {
      const files = await nextCheck(svc, requested);
      expect(files.filter((f) => f.endsWith('.series')).sort()).toEqual(
        surveys.map((a) => `${a}.series`).sort(),
      );
    }

    for (const abbr of surveys) if (abbr !== 'jt') delete failing[`${abbr}.series`];
    await nextCheck(svc, requested);
    expect(await has(svc, 'CUNEW')).toBe(true);
    expect(svc.indexedSurveys).not.toContain('JT');
    expect((await nextCheck(svc, requested)).filter((f) => f.endsWith('.series'))).toEqual([
      'jt.series',
    ]);
    expect(svc.indexedSurveys).not.toContain('JT');
    await svc.shutdown();
  });

  it('deletes no row of a configured survey outside a retry, and still removes unconfigured surveys', async () => {
    const { svc, requested, failing } = await afterJtFails();
    await storeOf(svc).applyBatch(
      [
        toMirrorRow({ seriesId: 'OEUN1', title: 'OES', surveyAbbr: 'OE', seasonal: false }),
        toMirrorRow({ seriesId: 'CUEXTRA', title: 'Extra', surveyAbbr: 'CU', seasonal: false }),
      ],
      [],
    );
    delete failing['jt.series'];

    expect((await nextCheck(svc, requested)).filter((f) => f.endsWith('.series'))).toEqual([
      'jt.series',
    ]);
    expect(await has(svc, 'JTNEW')).toBe(true);
    expect(await has(svc, 'JTOLD')).toBe(false);
    expect(await has(svc, 'CUNEW')).toBe(true);
    expect(await has(svc, 'CUEXTRA')).toBe(true);
    expect(await has(svc, 'OEUN1')).toBe(false);
    await svc.shutdown();
  });

  it('writes complete only once every survey succeeded, with completedAt the oldest success', async () => {
    const { svc, requested, failing, path } = await afterJtFails();
    const stateOf = async () => {
      const store = createCatalogStore(path);
      const state = await store.readState();
      await store.close();
      return state;
    };
    const seeded = new Date(T0 - 200 * HOUR).toISOString();
    expect(await stateOf()).toMatchObject({ status: 'error', completedAt: seeded });

    delete failing['jt.series'];
    vi.setSystemTime(T0 + HOUR);
    await nextCheck(svc, requested);
    expect(await stateOf()).toMatchObject({
      status: 'complete',
      completedAt: new Date(T0).toISOString(),
      checkpoint: catalogSurveyList(false),
    });
    await svc.shutdown();
  });

  it('reports a failed .series request or body read on one stderr line with the file, cause, and next retry', async () => {
    const { svc, requested, lines, failing } = await afterJtFails();
    const jtLines = (from: number) => lines.slice(from).filter((l) => l.includes('jt.series'));
    const prefix = '[bls-labor-mcp-server] Catalog: jt.series unavailable';
    expect(jtLines(0)).toEqual([
      `${prefix} (HTTP 503) — its indexed rows are kept; next retry at the next hourly check.\n`,
    ]);

    failing['jt.series'] = () => Promise.resolve(erroringBody(new Error('body failure')));
    let from = lines.length;
    await nextCheck(svc, requested); // check 1
    expect(jtLines(from)).toEqual([
      `${prefix} (body read failed: body failure) — its indexed rows are kept; next retry in 2 hourly checks.\n`,
    ]);

    failing['jt.series'] = () => Promise.reject(new Error('network down'));
    await nextCheck(svc, requested); // check 2: not due
    from = lines.length;
    await nextCheck(svc, requested); // check 3
    expect(jtLines(from)).toEqual([
      `${prefix} (request failed: network down) — its indexed rows are kept; next retry in 4 hourly checks.\n`,
    ]);
    await svc.shutdown();
  });

  it('harvests every survey after a restart over an incomplete index', async () => {
    const { svc, requested, path } = await afterJtFails();
    await svc.shutdown();
    const restarted = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);
    const files = await nextCheck(restarted, requested);
    expect(files.filter((f) => f.endsWith('.series')).sort()).toEqual(
      surveys.map((a) => `${a}.series`).sort(),
    );
    await restarted.shutdown();
  });

  it('stops an in-flight retry on shutdown without a later write', async () => {
    const { svc, failing } = await afterJtFails();
    failing['jt.series'] = hang;
    const jtRequested = requestOf('jt.series');
    const writeState = vi.spyOn(storeOf(svc), 'writeState');
    const retry = svc.load(1).then(
      () => 'resolved',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await jtRequested;
    await svc.shutdown();
    expect(await retry).toMatch(/stopped by shutdown/);
    expect(writeState).not.toHaveBeenCalled();
  });
});

describe('BlsCatalogService.load — title synthesis for title-less surveys (#63)', () => {
  it('composes JT titles from the ordered dimension list and decodes the state as the area', async () => {
    const { svc } = await harvestFrom(JT_FILES);
    const rows = await svc.lookupByIds([
      'JTS000000000000000QUR',
      'JTS000000060000000JOR',
      'JTS000000MW0000000HIL',
      'JTS100000000000001HIL',
    ]);

    expect(rows.get('JTS000000000000000QUR')).toMatchObject({
      title: 'JOLTS - Quits - Total nonfarm - Total US - All size classes - Rate',
      areaName: 'Total US',
      surveyAbbr: 'JT',
      seasonal: true,
    });
    expect(rows.get('JTS000000060000000JOR')).toMatchObject({
      title: 'JOLTS - Job openings - Total nonfarm - California - All size classes - Rate',
      areaName: 'California',
    });
    expect(rows.get('JTS000000MW0000000HIL')).toMatchObject({
      title:
        'JOLTS - Hires - Total nonfarm - Midwest region - All size classes - Level - In Thousands',
      areaName: 'Midwest region',
    });
    expect(rows.get('JTS100000000000001HIL')?.title).toBe(
      'JOLTS - Hires - Total private - Total US - 1 to 9 employees - Level - In Thousands',
    );
  });

  it('gives every JT row a distinct title + seasonal pair and never the constant "All areas"', async () => {
    const { svc } = await harvestFrom(JT_FILES);
    const ids = [...JT_FILES['jt.series']!.matchAll(/^(JT\w+)/gm)].map((m) => m[1]!);
    expect(ids).toHaveLength(11);
    expect(await distinctTitleSeasonal(svc, ids)).toBe(ids.length);
    const rows = await svc.lookupByIds(ids);
    for (const s of rows.values()) expect(s.areaName).not.toBe('All areas');
  });

  it('gives PR distinct titles even without the seasonal flag, under the program name', async () => {
    const { svc } = await harvestFrom(PR_FILES);
    const ids = [...PR_FILES['pr.series']!.matchAll(/^(PR\w+)/gm)].map((m) => m[1]!);
    const rows = await svc.lookupByIds(ids);
    expect(new Set([...rows.values()].map((s) => s.title)).size).toBe(ids.length);
    expect(rows.get('PRS85006093')?.title).toBe(
      'Major Sector Productivity and Costs - Labor productivity (output per hour) - Nonfarm Business - Index (2017=100)',
    );
    expect(rows.get('PRS30006093')?.title).toBe(
      'Major Sector Productivity and Costs - Labor productivity (output per hour) - Manufacturing - Index (2017=100)',
    );
  });

  it('decodes EC through comp_code → ec.compensation and the space-delimited ec.group', async () => {
    const { svc } = await harvestFrom(EC_FILES);
    const ids = [...EC_FILES['ec.series']!.matchAll(/^(EC\w+)/gm)].map((m) => m[1]!);
    expect(await distinctTitleSeasonal(svc, ids)).toBe(ids.length);
    const rows = await svc.lookupByIds(ids);
    expect(rows.get('ECS22302I')?.title).toBe(
      'ECI (SIC basis, ended 2005) - Wages and salaries - Construction - Private industry - Index number',
    );
    expect(rows.get('ECS10001I')?.title).toBe(
      'ECI (SIC basis, ended 2005) - Total compensation - All workers - Civilian - Index number',
    );
    expect(rows.get('ECS20002Q')?.title).toBe(
      'ECI (SIC basis, ended 2005) - Wages and salaries - All workers - Private industry - 3 month percent chan',
    );
    expect(rows.get('ECS22402I')?.title).toContain('- Manufacturing -');
  });

  it('ranks the national quits rate in the top 5 for "quits rate total nonfarm"', async () => {
    const { svc } = await harvestFrom(JT_FILES);
    const result = await svc.search(searchInput('quits rate total nonfarm', { limit: 5 }));
    expect(result.series.map((s) => s.seriesId)).toContain('JTS000000000000000QUR');
  });

  it('reaches JT state series through the area filter', async () => {
    const { svc } = await harvestFrom(JT_FILES);
    const result = await svc.search(
      searchInput('job openings', { survey: 'JT', area: 'California', limit: 5 }),
    );
    const ids = result.series.map((s) => s.seriesId);
    expect(ids).toContain('JTS000000060000000JOL');
    expect(ids).toContain('JTS000000060000000JOR');
    expect(result.series.every((s) => s.areaName === 'California')).toBe(true);
  });

  it('separates JT job-openings rows from other data elements for a bare "job openings" query', async () => {
    const { svc } = await harvestFrom(JT_FILES);
    const result = await svc.search(searchInput('job openings', { survey: 'JT', limit: 4 }));
    expect(result.series.map((s) => s.seriesId).sort()).toEqual([
      'JTS000000000000000JOL',
      'JTS000000060000000JOL',
      'JTS000000060000000JOR',
      'JTS300000000000000JOR',
    ]);
  });
});

/** Space-separated LABSTAT fields: a header, or a run of codes that hold no spaces. */
function fields(text: string): string[] {
  return text.split(' ');
}

/**
 * A real SM row: its code columns (state, area, supersector, industry, data
 * type) as one space-separated string, its seasonal flag, and its first year;
 * every row here closes on the 2025 benchmark and 2026 M09.
 */
function smRow(id: string, codes: string, seasonal: string, beginYear = '1990'): string[] {
  return [id, ...fields(codes), seasonal, '2025', '', beginYear, 'M01', '2026', 'M09'];
}

/**
 * Real rows of the catalog-only surveys (2026-11-01), with the code tables each
 * declares. SM and EE ship no `series_title`; EE's rows carry a footnote field
 * (`n`) its header does not name.
 */
const CATALOG_ONLY_FILES: Record<string, string> = {
  'sm.series': tsv(
    fields(
      'series_id state_code area_code supersector_code industry_code data_type_code seasonal benchmark_year footnote_codes begin_year begin_period end_year end_period',
    ),
    smRow('SMS00000000000000021', '00 00000 00 00000000 21', 'S', '1991'),
    smRow('SMS11477640000000001', '11 47764 00 00000000 01', 'S'),
    smRow('SMS48000000000000001', '48 00000 00 00000000 01', 'S'),
    smRow('SMS53000000000000001', '53 00000 00 00000000 01', 'S'),
    smRow('SMS53426600000000001', '53 42660 00 00000000 01', 'S'),
    smRow('SMU48000000500000003', '48 00000 05 05000000 03', 'U', '2007'),
    smRow('SMU53000000000000001', '53 00000 00 00000000 01', 'U', '1939'),
    smRow('SMU53426600000000001', '53 42660 00 00000000 01', 'U'),
  ),
  'sm.state': tsv(
    ['state_code', 'state_name'],
    ['00', 'All States'],
    ['11', 'District of Columbia'],
    ['48', 'Texas'],
    ['53', 'Washington'],
  ),
  'sm.area': tsv(
    ['area_code', 'area_name'],
    ['00000', 'Statewide'],
    ['42660', 'Seattle-Tacoma-Bellevue, WA'],
    ['47764', 'Washington, DC-MD Metropolitan Division'],
  ),
  'sm.data_type': tsv(
    ['data_type_code', 'data_type_text'],
    ['01', 'All Employees, In Thousands'],
    ['03', 'Average Hourly Earnings of All Employees, In Dollars'],
    ['21', 'Diffusion Indexes, 1-month span, seasonally adjusted, total nonfarm'],
  ),
  'sm.industry': tsv(
    ['industry_code', 'industry_name'],
    ['00000000', 'Total Nonfarm'],
    ['05000000', 'Total Private'],
  ),
  'ee.series': tsv(
    fields(
      'series_id industry_code data_type_code seasonal begin_year begin_period end_year end_period',
    ),
    fields('EES00000001 000000 01 S n 1939 M01 2003 M04'),
    fields('EEU00000001 000000 01 U n 1919 M13 2003 M04'),
    fields('EES00500001 005000 01 S n 1939 M01 2003 M04'),
    fields('EES20000003 200000 03 S n 1947 M01 2003 M04'),
  ),
  // A blank second line, and industry rows wider than their header, as upstream ships them.
  'ee.datatype': tsv(
    ['data_type_code', 'data_type_text'],
    [''],
    ['01', 'ALL EMPLOYEES, THOUSANDS'],
    ['03', 'PRODUCTION WORKERS, THOUSANDS'],
  ),
  'ee.industry': tsv(
    ['industry_code', 'SIC_code', 'publishing_status', 'industry_name'],
    [''],
    ['000000', 'N/A', 'B', 'Total nonfarm', '1 ', 'T', '1    '],
    ['005000', 'N/A', 'A', 'Total private', '1 ', 'T', '2    '],
    ['200000', '15-17', 'A', 'Construction', '2 ', 'T', '17   '],
  ),
  'bd.series': tsv(
    fields(
      'series_id seasonal msa_code state_code county_code industry_code unitanalysis_code dataelement_code sizeclass_code dataclass_code ratelevel_code periodicity_code ownership_code series_title footnote_codes begin_year begin_period end_year end_period',
    ),
    [
      ...fields('BDS0000000000000000110001LQ5 S 00000 00 000 000000 1 1 00 01 L Q 5'),
      'Quarterly gross job gains for the total private sector in the U.S. (rounded to the nearest thousands)',
      ...fields('1 1992 Q03 2026 Q01'),
    ],
    [
      ...fields('BDU0000000000000000110001RA5 U 00000 00 000 000000 1 1 00 01 R A 5'),
      'Percent of gross job gains for the total private sector in the U.S. (as a percentage of employment in this sector)',
      ...fields('1 1994 Q01 2026 Q01'),
    ],
    [
      ...fields('BDU0000000000000000110001RQ5 U 00000 00 000 000000 1 1 00 01 R Q 5'),
      'Percent of gross job gains for the total private sector in the U.S. (as a percentage of employment in this sector)',
      ...fields('1 1992 Q03 2026 Q01'),
    ],
    [
      ...fields('BDS0000053000000000110001LQ5 S 00000 53 000 000000 1 1 00 01 L Q 5'),
      'Gross job gains',
      ...fields('1 1992 Q03 2026 Q01'),
    ],
  ),
  'bd.state': tsv(['state_code', 'state_name'], ['00', 'U.S. totals'], ['53', 'Washington']),
  'bd.industry': tsv(
    ['industry_code', 'industry_name', 'display_level', 'selectable', 'sort_sequence'],
    ['000000', 'Total private', '0', 'T', '1'],
  ),
  'bd.periodicity': tsv(
    ['periodicity_code', 'periodicity_name'],
    ['A', 'Annual'],
    ['Q', 'Quarterly'],
  ),
  'ip.series': tsv(
    fields(
      'series_id seasonal sector_code industry_code measure_code duration_code base_year type_code area_code series_title footnote_codes begin_year begin_period end_year end_period',
    ),
    [
      ...fields('IPUAN1111__L011000000 U A N1111__ L01 1 - R 000000'),
      'Annual percent change of hours worked for NAICS 1111, oilseed and grain farming, U.S. total',
      ...fields('A 1988 A01 2024 A01'),
    ],
    [
      ...fields('IPUAN1111__L201000000 U A N1111__ L20 1 - R 000000'),
      'Annual percent change of hours worked for NAICS 1111, oilseed and grain farming, U.S. total',
      ...fields('A 1988 A01 2024 A01'),
    ],
    [
      ...fields('IPUZN______L000010000 U Z N______ L00 0 2017 I 010000'),
      'Annual labor productivity (index, 2017=100) for private nonfarm, Alabama',
      '',
      ...fields('2007 A01 2025 A01'),
    ],
  ),
  'ip.area': tsv(
    ['area_code', 'area_text', 'display_level', 'selectable', 'sort_sequence'],
    ['000000', 'U.S. Total', '1', 'T', '1'],
    ['010000', 'Alabama', '3', 'T', '2'],
  ),
  'ip.measure': tsv(
    ['measure_code', 'measure_text', 'display_level', 'selectable', 'sort_sequence'],
    ['L00', 'Labor productivity (Index, 2017=100)', '0', 'T', '2'],
    ['L01', 'Hours worked (Index, 2017=100)', '0', 'T', '7'],
    ['L20', 'Hours worked (Millions of hours)', '0', 'T', '31'],
  ),
  'le.series': tsv(
    fields(
      'series_id lfst_code fips_code series_title tdata_code pcts_code earn_code cert_code class_code unin_code indy_code occupation_code education_code ages_code race_code orig_code sexs_code born_code seasonal footnote_codes begin_year begin_period end_year end_period',
    ),
    [
      ...fields('LEU0252881500 25 00'),
      '(unadj)- Median usual weekly earnings (second quartile), Employed full time, Wage and salary workers',
      ...fields('00 00 01 00 16 0 0000 0000 00 00 00 00 0 00 U'),
      '',
      ...fields('1979 Q01 2026 Q03'),
    ],
    [
      ...fields('LEU0252881553 25 53'),
      '(unadj)- Median weekly earnings, Full-time wage and salary workers, Washington',
      ...fields('00 00 01 00 16 0 0000 0000 00 00 00 00 0 00 U'),
      '',
      ...fields('2012 A01 2025 A01'),
    ],
  ),
  'le.fips': tsv(['fips_code', 'fips_text'], ['00', 'U.S. Total'], ['53', 'Washington']),
  'lu.series': tsv(
    fields(
      'series_id lfst_code fips_code series_title tdata_code pcts_code earn_code class_code unin_code indy_code occupation_code education_code ages_code race_code orig_code sexs_code seasonal footnote_codes begin_year begin_period end_year end_period',
    ),
    [
      ...fields('LUU0201CEBE00 20 00'),
      '(unadj)- Percent of employed, Private wage and salary workers, Represented by unions, Broadcasting and content providers',
      ...fields('01 05 00 17 2 6671 0000 00 00 00 00 0 U'),
      '',
      ...fields('2025 A01 2025 A01'),
    ],
    [
      ...fields('LUU0203161853 20 53'),
      '(unadj)- Employed wage and salary workers, Members of unions, (WA) Washington',
      ...fields('00 00 00 16 1 0000 0000 00 00 00 00 0 U'),
      '',
      ...fields('2000 A01 2025 A01'),
    ],
  ),
  'lu.fips': tsv(['fips_code', 'fips_text'], ['00', 'U.S. Total'], ['53', 'Washington']),
  'su.series': tsv(
    fields(
      'series_id area_code item_code seasonal periodicity_code base_code base_period series_title footnote_codes begin_year begin_period end_year end_period',
    ),
    [
      ...fields('SUUR0000SA0 0000 SA0 U R S'),
      'DECEMBER 1999=100',
      'All items in U.S. city average, all urban consumers, chained, not seasonally adjusted',
      '',
      ...fields('1999 M12 2026 M09'),
    ],
  ),
  'su.area': tsv(
    ['area_code', 'area_name', 'display_level', 'selectable', 'sort_sequence'],
    ['0000', 'U.S. city average', '0', 'T', '1'],
  ),
  'su.item': tsv(
    ['item_code', 'item_name', 'display_level', 'selectable', 'sort_sequence'],
    ['SA0', 'All items', '0', 'T', '1'],
  ),
  'ei.series': tsv(
    fields(
      'series_id seasonal index_code series_name base_period series_title footnote_codes begin_year begin_period end_year end_period',
    ),
    [
      ...fields('EIUCDCANMANU U CD Canada-Manufacturing'),
      'December 2020=100',
      'Monthly export price index by destination for NAICS, Manufacturing, Canada, not seasonally adjusted',
      '',
      ...fields('2020 M12 2026 M09'),
    ],
  ),
};

const CATALOG_ONLY_SURVEYS = ['SM', 'LE', 'EI', 'SU', 'IP', 'BD', 'LU', 'EE'];

describe('BlsCatalogService.load — catalog-only surveys (#120)', () => {
  it('harvests all eight and returns each one under its survey filter', async () => {
    const { svc, requested } = await harvestFrom(CATALOG_ONLY_FILES);
    for (const abbr of CATALOG_ONLY_SURVEYS) {
      expect(requested).toContain(`${abbr.toLowerCase()}.series`);
    }
    expect(svc.indexedSurveys).toEqual([...CATALOG_ONLY_SURVEYS].sort());
    expect(svc.totalSeries).toBe(25);
    for (const survey of CATALOG_ONLY_SURVEYS) {
      const result = await svc.search(searchInput(survey, { survey, limit: 50 }));
      const ids = [...CATALOG_ONLY_FILES[`${survey.toLowerCase()}.series`]!.matchAll(/^(\w+)/gm)]
        .map((m) => m[1]!)
        .slice(1);
      expect(result.series.map((s) => s.seriesId).sort()).toEqual(ids.sort());
    }
  });

  it('titles SM rows from the data type, industry, and area; a statewide row takes its state as the area', async () => {
    const { svc } = await harvestFrom(CATALOG_ONLY_FILES);
    const ids = [...CATALOG_ONLY_FILES['sm.series']!.matchAll(/^(SM\w+)/gm)].map((m) => m[1]!);
    const rows = await svc.lookupByIds(ids);
    expect(rows.get('SMS53000000000000001')).toEqual({
      seriesId: 'SMS53000000000000001',
      title:
        'SAE - State and Area Employment, Hours, and Earnings - All Employees, In Thousands - Total Nonfarm - Washington',
      surveyAbbr: 'SM',
      areaName: 'Washington',
      itemName: 'Total Nonfarm',
      seasonal: true,
      startYear: 1990,
      endYear: 2026,
      endPeriod: 'M09',
    });
    expect(rows.get('SMU53426600000000001')).toMatchObject({
      title:
        'SAE - State and Area Employment, Hours, and Earnings - All Employees, In Thousands - Total Nonfarm - Seattle-Tacoma-Bellevue, WA',
      areaName: 'Seattle-Tacoma-Bellevue, WA',
      seasonal: false,
    });
    expect(rows.get('SMS11477640000000001')?.areaName).toBe(
      'Washington, DC-MD Metropolitan Division',
    );
    expect(rows.get('SMU48000000500000003')).toMatchObject({
      title:
        'SAE - State and Area Employment, Hours, and Earnings - Average Hourly Earnings of All Employees, In Dollars - Total Private - Texas',
      areaName: 'Texas',
      itemName: 'Total Private',
    });
    expect(rows.get('SMS00000000000000021')?.areaName).toBe('All States');
    for (const s of rows.values()) expect(s.areaName).not.toBe('Statewide');
    expect(await distinctTitleSeasonal(svc, ids)).toBe(ids.length);
  });

  it('titles EE rows from ee.datatype and ee.industry and reads coverage past the unlabeled footnote', async () => {
    const { svc } = await harvestFrom(CATALOG_ONLY_FILES);
    const rows = await svc.lookupByIds(['EES00000001', 'EEU00000001', 'EES20000003']);
    expect(rows.get('EES00000001')).toEqual({
      seriesId: 'EES00000001',
      title: 'CES (SIC basis, ended 2003) - ALL EMPLOYEES, THOUSANDS - Total nonfarm',
      surveyAbbr: 'EE',
      seasonal: true,
      startYear: 1939,
      endYear: 2003,
      endPeriod: 'M04',
    });
    expect(rows.get('EEU00000001')).toMatchObject({ startYear: 1919, endPeriod: 'M04' });
    expect(rows.get('EES20000003')?.title).toBe(
      'CES (SIC basis, ended 2003) - PRODUCTION WORKERS, THOUSANDS - Construction',
    );
  });

  it('decodes the BD area, industry, and frequency, separating twins that share a title', async () => {
    const { svc } = await harvestFrom(CATALOG_ONLY_FILES);
    const rows = await svc.lookupByIds([
      'BDU0000000000000000110001RA5',
      'BDU0000000000000000110001RQ5',
      'BDS0000053000000000110001LQ5',
    ]);
    const annual = rows.get('BDU0000000000000000110001RA5');
    const quarterly = rows.get('BDU0000000000000000110001RQ5');
    expect(annual).toMatchObject({
      areaName: 'U.S. totals',
      itemName: 'Total private',
      frequency: 'Annual',
      startYear: 1994,
    });
    expect(quarterly).toMatchObject({ areaName: 'U.S. totals', frequency: 'Quarterly' });
    expect(annual?.title).toBe(quarterly?.title);
    expect(rows.get('BDS0000053000000000110001LQ5')).toMatchObject({
      title: 'Gross job gains',
      areaName: 'Washington',
      frequency: 'Quarterly',
    });
  });

  it('decodes the IP area and measure, separating rows that share a title', async () => {
    const { svc } = await harvestFrom(CATALOG_ONLY_FILES);
    const rows = await svc.lookupByIds([
      'IPUAN1111__L011000000',
      'IPUAN1111__L201000000',
      'IPUZN______L000010000',
    ]);
    const index = rows.get('IPUAN1111__L011000000');
    const hours = rows.get('IPUAN1111__L201000000');
    expect(index).toMatchObject({
      areaName: 'U.S. Total',
      itemName: 'Hours worked (Index, 2017=100)',
      startYear: 1988,
      endYear: 2024,
      endPeriod: 'A01',
    });
    expect(hours).toMatchObject({
      areaName: 'U.S. Total',
      itemName: 'Hours worked (Millions of hours)',
    });
    expect(index?.title).toBe(hours?.title);
    expect(rows.get('IPUZN______L000010000')?.areaName).toBe('Alabama');
  });

  it('keeps series_title for LE, LU, SU, and EI, decoding LE and LU areas from their fips tables', async () => {
    const { svc } = await harvestFrom(CATALOG_ONLY_FILES);
    const rows = await svc.lookupByIds([
      'LEU0252881500',
      'LEU0252881553',
      'LUU0201CEBE00',
      'LUU0203161853',
      'SUUR0000SA0',
      'EIUCDCANMANU',
    ]);
    expect(rows.get('LEU0252881500')).toEqual({
      seriesId: 'LEU0252881500',
      title:
        '(unadj)- Median usual weekly earnings (second quartile), Employed full time, Wage and salary workers',
      surveyAbbr: 'LE',
      areaName: 'U.S. Total',
      seasonal: false,
      startYear: 1979,
      endYear: 2026,
      endPeriod: 'Q03',
    });
    expect(rows.get('LEU0252881553')?.areaName).toBe('Washington');
    expect(rows.get('LUU0201CEBE00')).toMatchObject({ surveyAbbr: 'LU', areaName: 'U.S. Total' });
    expect(rows.get('LUU0203161853')).toMatchObject({
      title: '(unadj)- Employed wage and salary workers, Members of unions, (WA) Washington',
      areaName: 'Washington',
    });
    expect(rows.get('SUUR0000SA0')).toEqual({
      seriesId: 'SUUR0000SA0',
      title:
        'All items in U.S. city average, all urban consumers, chained, not seasonally adjusted',
      surveyAbbr: 'SU',
      areaName: 'U.S. city average',
      itemName: 'All items',
      seasonal: false,
      startYear: 1999,
      endYear: 2026,
      endPeriod: 'M09',
    });
    expect(rows.get('EIUCDCANMANU')).toEqual({
      seriesId: 'EIUCDCANMANU',
      title:
        'Monthly export price index by destination for NAICS, Manufacturing, Canada, not seasonally adjusted',
      surveyAbbr: 'EI',
      seasonal: false,
      startYear: 2020,
      endYear: 2026,
      endPeriod: 'M09',
    });
  });

  it.each([
    ['LE', 'U.S. Total'],
    ['BD', 'U.S. totals'],
    ['SM', 'All States'],
  ])('ranks the national %s row (%s) above a state row that ties it', async (survey, national) => {
    // The one-word state area keeps its title shorter in tokens, so bm25 puts it first.
    const svc = await seedAndLoad([
      {
        seriesId: `${survey}STATE`,
        title: 'Median weekly earnings, Washington',
        surveyAbbr: survey,
        seasonal: false,
        areaName: 'Washington',
      },
      {
        seriesId: `${survey}NATIONAL`,
        title: `Median weekly earnings, ${national}`,
        surveyAbbr: survey,
        seasonal: false,
        areaName: national,
      },
    ]);
    const result = await svc.search(searchInput('median weekly earnings'));
    expect(result.series.map((s) => s.seriesId)).toEqual([`${survey}NATIONAL`, `${survey}STATE`]);
  });
});

describe('BlsCatalogService.load — header-keyed code-table joins (#83)', () => {
  it('decodes the LAUS area from la.area, whose first column is area_type_code', async () => {
    const { svc } = await harvestFrom({
      'la.series': tsv(
        [
          'series_id                     ',
          'area_type_code',
          'area_code',
          'measure_code',
          'seasonal',
          'srd_code',
          'series_title',
          'footnote_codes',
          'begin_year',
          'begin_period',
          'end_year',
          'end_period',
        ],
        [
          'LASST480000000000003          ',
          'A',
          'ST4800000000000',
          '03',
          'S',
          '48',
          'Unemployment Rate: Texas (S)',
          '',
          '1976',
          'M01',
          '2026',
          'M08',
        ],
        [
          'LAUST060000000000006          ',
          'A',
          'ST0600000000000',
          '06',
          'U',
          '06',
          'Labor Force: California (U)',
          '',
          '1976',
          'M01',
          '2026',
          'M08',
        ],
      ),
      'la.area': tsv(
        [
          'area_type_code',
          'area_code',
          'area_text',
          'display_level',
          'selectable',
          'sort_sequence',
        ],
        ['A', 'ST0600000000000', 'California', '0', 'T', '388'],
        ['A', 'ST4800000000000', 'Texas', '0', 'T', '6710'],
      ),
      // Served so the no-item assertion below can fail: a declared la.measure
      // item dimension would decode these codes.
      'la.measure': tsv(
        ['measure_code', 'measure_text'],
        ['03', 'unemployment rate'],
        ['06', 'labor force'],
      ),
    });

    const rows = await svc.lookupByIds(['LASST480000000000003', 'LAUST060000000000006']);
    expect(rows.get('LASST480000000000003')).toMatchObject({
      title: 'Unemployment Rate: Texas (S)',
      areaName: 'Texas',
    });
    expect(rows.get('LAUST060000000000006')?.areaName).toBe('California');
    // The measure already opens every LAUS title; it is not repeated as the item.
    expect(rows.get('LASST480000000000003')?.itemName).toBeUndefined();
  });

  it('joins pc.product on the composite industry_code + product_code key', async () => {
    const pcRow = (id: string, industry: string, product: string, title: string) => [
      id,
      industry,
      product,
      'U',
      '198112',
      title,
      '',
      '1981',
      'M12',
      '2026',
      'M08',
    ];
    const { svc } = await harvestFrom({
      'pc.series': tsv(
        [
          'series_id                     ',
          'industry_code',
          'product_code',
          'seasonal',
          'base_date',
          'series_title',
          'footnote_codes',
          'begin_year',
          'begin_period',
          'end_year',
          'end_period',
        ],
        pcRow(
          'PCU113310113310',
          '113310',
          '113310',
          'PPI industry data for Logging, not seasonally adjusted',
        ),
        pcRow(
          'PCU113310113310P',
          '113310',
          '113310P',
          'PPI industry data for Logging-Primary products, not seasonally adjusted',
        ),
      ),
      'pc.product': tsv(
        ['industry_code', 'product_code', 'product_name'],
        ['113310', '113310', 'Logging'],
        ['113310', '113310M', 'Miscellaneous receipts'],
        ['113310', '113310P', 'Primary products'],
        // The same product code under another industry: a join on product_code
        // alone would take this later label.
        ['221111', '113310P', 'Hydroelectric power generation'],
      ),
    });

    const rows = await svc.lookupByIds(['PCU113310113310', 'PCU113310113310P']);
    expect(rows.get('PCU113310113310')?.itemName).toBe('Logging');
    expect(rows.get('PCU113310113310P')).toMatchObject({
      itemName: 'Primary products',
      title: 'PPI industry data for Logging-Primary products, not seasonally adjusted',
    });
  });

  it('joins wp.item on group_code + item_code, where item_code alone is ambiguous', async () => {
    const wpRow = (id: string, group: string, item: string, seasonal: string, title: string) => [
      id,
      group,
      item,
      seasonal,
      '198506',
      title,
      '',
      '1985',
      'M06',
      '2026',
      'M08',
    ];
    const { svc } = await harvestFrom({
      'wp.series': tsv(
        [
          'series_id                     ',
          'group_code',
          'item_code',
          'seasonal',
          'base_date',
          'series_title',
          'footnote_codes',
          'begin_year',
          'begin_period',
          'end_year',
          'end_period',
        ],
        wpRow(
          'WPU08710101',
          '08',
          '710101',
          'U',
          'PPI Commodity data for Lumber and wood products-Wood poles, piles, and posts owned and treated by the same establishment, not seasonally adjusted',
        ),
        wpRow(
          'WPU57710101',
          '57',
          '710101',
          'U',
          'PPI Commodity data for Wholesale trade services-Apparel wholesaling, not seasonally adjusted',
        ),
        wpRow('WPS01', '01', '-', 'S', 'PPI Commodity data for Farm products, seasonally adjusted'),
      ),
      'wp.item': tsv(
        ['group_code', 'item_code', 'item_name'],
        ['01', '-', 'Farm products'],
        ['08', '-', 'Lumber and wood products'],
        [
          '08',
          '710101',
          'Wood poles, piles, and posts owned and treated by the same establishment',
        ],
        ['57', '-', 'Wholesale trade services'],
        ['57', '710101', 'Apparel wholesaling'],
      ),
    });

    const rows = await svc.lookupByIds(['WPU08710101', 'WPU57710101', 'WPS01']);
    expect(rows.get('WPU08710101')?.itemName).toBe(
      'Wood poles, piles, and posts owned and treated by the same establishment',
    );
    expect(rows.get('WPU57710101')?.itemName).toBe('Apparel wholesaling');
    expect(rows.get('WPS01')?.itemName).toBe('Farm products');
  });

  it('decodes the CES industry from ce.industry, whose label is its fourth column', async () => {
    const ceRow = (id: string, supersector: string, industry: string, title: string) => [
      id,
      supersector,
      industry,
      '01',
      'S',
      title,
      '',
      '1939',
      'M01',
      '2026',
      'M08',
    ];
    const { svc } = await harvestFrom({
      'ce.series': tsv(
        [
          'series_id        ',
          'supersector_code',
          'industry_code',
          'data_type_code',
          'seasonal',
          'series_title',
          'footnote_codes',
          'begin_year',
          'begin_period',
          'end_year',
          'end_period',
        ],
        ceRow(
          'CES2000000001    ',
          '20',
          '20000000',
          'All employees, thousands, construction, seasonally adjusted',
        ),
        ceRow(
          'CES0500000001    ',
          '05',
          '05000000',
          'All employees, thousands, total private, seasonally adjusted',
        ),
      ),
      'ce.industry': tsv(
        [
          'industry_code',
          'naics_code',
          'publishing_status',
          'industry_name',
          'display_level',
          'selectable',
          'sort_sequence',
        ],
        ['05000000', '-', 'A', 'Total private', '1', 'T', '2'],
        ['20000000', '23', 'A', 'Construction', '2', 'T', '28'],
      ),
      'ce.datatype': CE_DATATYPE,
    });
    const rows = await svc.lookupByIds(['CES2000000001', 'CES0500000001']);
    expect(rows.get('CES2000000001')?.itemName).toBe('Construction');
    expect(rows.get('CES0500000001')?.itemName).toBe('Total private');
  });

  it('decodes the MP sector as the item', async () => {
    const { svc } = await harvestFrom({
      'mp.series': tsv(
        [
          'series_id        ',
          'sector_code',
          'measure_code',
          'duration_code',
          'base_year',
          'series_title',
          'footnote_codes',
          'begin_year',
          'begin_period',
          'end_year',
          'end_period',
        ],
        [
          'MPU0011012       ',
          '0011',
          '01',
          '2',
          '2017',
          'Total factor productivity for Agriculture, forestry, fishing, and hunting (NAICS 11), Indexes = 100.000',
          '04',
          '1987',
          'A01',
          '2024',
          'A01',
        ],
      ),
      'mp.sector': tsv(
        ['sector_code', 'sector_name', 'display_level', 'selectable', 'sort_sequence'],
        ['0011', 'Agriculture, forestry, fishing, and hunting (NAICS 11)', '1', 'T', '3'],
      ),
      'mp.measure': MP_MEASURE,
    });
    const row = (await svc.lookupByIds(['MPU0011012'])).get('MPU0011012');
    expect(row?.itemName).toBe('Agriculture, forestry, fishing, and hunting (NAICS 11)');
  });

  it('requests only code tables that exist in the LABSTAT survey directories', async () => {
    /** Non-data files listed in each survey directory on download.bls.gov (2026-09-23). */
    const LISTED: Record<string, string> = {
      ap: 'area item period seasonal series',
      ce: 'datatype industry period seasonal series supersector',
      cu: 'area aspect base item period periodicity seasonal series',
      cw: 'area aspect base item period periodicity seasonal series',
      cm: 'area aspect contacts datatype estimate footnote industry occupation owner seasonal series subcell',
      ci: 'area aspect contacts estimate footnote industry occupation owner periodicity seasonal series subcell',
      ec: 'compensation group ownership period periodicity seasonal series',
      jt: 'area dataelement industry period ratelevel seasonal series sizeclass state',
      la: 'area area_type areamaps map_info measure period seasonal series state_region_division',
      ln: 'absn activity ages aspect born cert chld class disa duration education entr expr hheader hour indy jdes lfst look mari mjhs occupation orig pcts periodicity race rjnw rnlf rwns seasonal seek series sexs tdat tlwk vets wkst',
      mp: 'duration measure period seasonal sector series',
      oe: 'area areatype datatype industry occupation release seasonal sector series',
      pc: 'industry period product seasonal series',
      pr: 'class duration measure period seasonal sector series',
      wp: 'group item period seasonal series',
      // The catalog-only surveys, listed 2026-11-01 (#120).
      bd: 'contacts county dataclass dataelement footnote industry msa ownership periodicity ratelevel seasonal series sizeclass state unitanalysis',
      ee: 'contacts datatype footnote industry period seasonal series',
      ei: 'contacts footnote index period seasonal series',
      ip: 'area contacts duration footnote industry measure seasonal sector series type',
      le: 'ages born cert class contacts earn education fips footnote indy lfst occupation orig pcts race seasonal series sexs tdata unin',
      lu: 'ages class contacts earn education fips footnote indy lfst occupation orig pcts periodicity race seasonal series sexs tdata unin',
      sm: 'area contacts data_type footnote industry period seasonal series state supersector',
      su: 'area base footnote item periodicity seasonal series',
    };
    const listed = new Set(
      Object.entries(LISTED).flatMap(([abbr, names]) =>
        names.split(' ').map((n) => `${abbr}.${n}`),
      ),
    );
    const files = Object.fromEntries([...listed].map((f) => [f, 'header_only\r\n']));

    const { requested } = await harvestFrom(files, { includeOes: true });
    expect(requested.filter((f) => f.endsWith('.series'))).toHaveLength(23);
    expect(requested.filter((f) => !listed.has(f))).toEqual([]);
  });

  it('omits a cold survey whose declared code table 404s, reporting the table on stderr', async () => {
    const { 'jt.state': _dropped, ...withoutState } = JT_FILES;
    const { svc, warnings } = await harvestFrom(withoutState);

    const row = (await svc.lookupByIds(['JTS000000060000000JOR'])).get('JTS000000060000000JOR');
    expect(row).toBeUndefined();
    expect(warnings.filter((w) => w.includes('jt.state'))).toEqual([
      '[bls-labor-mcp-server] Catalog: jt.state unavailable (HTTP 404) — its indexed rows are kept.\n',
    ]);
  });

  it('reports a code table whose header lacks the declared key column', async () => {
    const { svc, warnings } = await harvestFrom({
      ...JT_FILES,
      'jt.sizeclass': tsv(['size_code', 'sizeclass_text'], ['00', 'All size classes']),
    });

    const row = (await svc.lookupByIds(['JTS000000000000000QUR'])).get('JTS000000000000000QUR');
    expect(row).toBeUndefined();
    expect(warnings.some((w) => w.includes('jt.sizeclass header lacks sizeclass_code'))).toBe(true);
  });
});

describe('BlsCatalogService.load — index version upgrade (#63)', () => {
  /** The catalog schema an earlier release persisted: same columns, no index version (1). */
  function legacyStore(path: string) {
    return sqliteMirrorStore({
      path,
      table: 'bls_catalog',
      primaryKey: 'series_id',
      columns: {
        series_id: 'TEXT',
        title: 'TEXT',
        survey_abbr: 'TEXT',
        area_name: 'TEXT',
        item_name: 'TEXT',
        seasonal: 'INTEGER',
      },
      fts: ['series_id', 'title', 'area_name', 'item_name'],
      indexes: [{ columns: ['survey_abbr'] }, { columns: ['seasonal'] }],
    });
  }

  const LEGACY_TITLE = 'JOLTS - Job Openings and Labor Turnover - All areas';

  /**
   * Persist a fresh (inside-TTL) legacy index holding the pre-fix JT QUR row,
   * with the configured survey list, so only the index version marks it stale.
   */
  async function seedLegacy(path: string): Promise<void> {
    const legacy = legacyStore(path);
    await legacy.applyBatch(
      [
        {
          series_id: 'JTS000000000000000QUR',
          title: LEGACY_TITLE,
          survey_abbr: 'JT',
          area_name: 'All areas',
          item_name: null,
          seasonal: 1,
        },
      ],
      [],
    );
    await legacy.writeState({
      status: 'complete',
      completedAt: new Date().toISOString(),
      total: 1,
      checkpoint: catalogSurveyList(false),
    });
    await legacy.close();
  }

  it('re-harvests a fresh legacy index, serves it meanwhile, and retries its incomplete refresh', async () => {
    const dbPath = join(tmpDir, 'upgrade.db');
    await seedLegacy(dbPath);

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      await gate;
      const body = JT_FILES[u.slice(u.lastIndexOf('/') + 1)];
      return body === undefined ? new Response('', { status: 404 }) : new Response(body);
    });
    const held = requestOf();

    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    const loading = svc.load(1);

    // The harvest is in flight (held at the gate); the old index serves meanwhile.
    await held;
    expect(svc.isLoaded).toBe(true);
    const during = await svc.search(searchInput('JTS000000000000000QUR'));
    expect(during.series[0]?.title).toBe(LEGACY_TITLE);

    release();
    await loading;
    const after = (await svc.lookupByIds(['JTS000000000000000QUR'])).get('JTS000000000000000QUR');
    expect(after?.title).toBe('JOLTS - Quits - Total nonfarm - Total US - All size classes - Rate');
    expect(after?.areaName).toBe('Total US');
    await svc.shutdown();

    // JT succeeded, but other surveys failed: the upgraded schema persists and the harvest retries.
    fetchSpy.mockClear();
    const next = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    await next.load(1);
    expect(fetchSpy).toHaveBeenCalled();
    await next.shutdown();
  });

  it('keeps serving the old index when the upgrade harvest fetches nothing, and retries next boot', async () => {
    const dbPath = join(tmpDir, 'upgrade-fail.db');
    await seedLegacy(dbPath);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response('', { status: 503 })));

    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    await svc.load(1);
    expect(fetchSpy).toHaveBeenCalled();
    expect(svc.isLoaded).toBe(true);
    expect(svc.readiness).toEqual({ status: 'ready' });
    const kept = (await svc.lookupByIds(['JTS000000000000000QUR'])).get('JTS000000000000000QUR');
    expect(kept?.title).toBe(LEGACY_TITLE);
    await svc.shutdown();

    fetchSpy.mockClear();
    const next = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    await next.load(1);
    expect(fetchSpy).toHaveBeenCalled();
    await next.shutdown();
  });
});

// ---------------------------------------------------------------------------
// Publication frequency (#85)
// ---------------------------------------------------------------------------

const CU_HEADER = [
  'series_id        ',
  'area_code',
  'item_code',
  'seasonal',
  'periodicity_code',
  'base_code',
  'base_period',
  'series_title',
  'footnote_codes',
  'begin_year',
  'begin_period',
  'end_year',
  'end_period',
];

/** A CPI-family `.series` row (CU and CW share the layout). */
const cpiRow = (id: string, area: string, seasonal: string, periodicity: string, title: string) => [
  id,
  area,
  'SA0',
  seasonal,
  periodicity,
  'S',
  '1982-84=100',
  title,
  '',
  '1947',
  'M01',
  '2026',
  'M08',
];

/** CPI periodicity table as upstream ships it: `periodicity_name` labels. */
const CPI_PERIODICITY = tsv(
  ['periodicity_code', 'periodicity_name'],
  ['R', 'Monthly'],
  ['S', 'Semi-Annual'],
);

const CPI_AREA = tsv(
  ['area_code', 'area_name', 'display_level', 'selectable', 'sort_sequence'],
  ['0000', 'U.S. city average', '0', 'T', '1'],
  ['S49D', 'Seattle-Tacoma-Bellevue, WA', '1', 'T', '79'],
);
const CPI_ITEM = tsv(
  ['item_code', 'item_name', 'display_level', 'selectable', 'sort_sequence'],
  ['SA0', 'All items', '0', 'T', '1'],
);

const US_NSA = 'All items in U.S. city average, all urban consumers, not seasonally adjusted';
const SEA_NSA =
  'All items in Seattle-Tacoma-Bellevue, WA, all urban consumers, not seasonally adjusted';
const CW_NSA =
  'All items in U.S. city average, urban wage earners and clerical workers, not seasonally adjusted';

/**
 * Real cu/cw/ln rows (2026-09-23): monthly/semiannual CPI twins that share a
 * title, and CPS monthly/quarterly twins plus an annual-only series. `ln.periodicity`
 * labels its codes in `periodicity_text`, the CPI tables in `periodicity_name`.
 */
const FREQUENCY_FILES: Record<string, string> = {
  'cu.series': tsv(
    CU_HEADER,
    cpiRow(
      'CUSR0000SA0      ',
      '0000',
      'S',
      'R',
      'All items in U.S. city average, all urban consumers, seasonally adjusted',
    ),
    cpiRow('CUUR0000SA0      ', '0000', 'U', 'R', US_NSA),
    cpiRow('CUUS0000SA0      ', '0000', 'U', 'S', US_NSA),
    cpiRow('CUURS49DSA0      ', 'S49D', 'U', 'R', SEA_NSA),
    cpiRow('CUUSS49DSA0      ', 'S49D', 'U', 'S', SEA_NSA),
    // A code the periodicity table does not list: the row keeps no frequency.
    cpiRow(
      'CUUX0000SA0      ',
      '0000',
      'U',
      'X',
      'All items test row with an unlisted periodicity',
    ),
  ),
  'cu.periodicity': CPI_PERIODICITY,
  'cu.area': CPI_AREA,
  'cu.item': CPI_ITEM,
  'cw.series': tsv(
    CU_HEADER,
    cpiRow('CWUR0000SA0      ', '0000', 'U', 'R', CW_NSA),
    cpiRow('CWUS0000SA0      ', '0000', 'U', 'S', CW_NSA),
  ),
  'cw.periodicity': CPI_PERIODICITY,
  'cw.area': CPI_AREA,
  'cw.item': CPI_ITEM,
  'ln.series': tsv(
    [
      'series_id        ',
      'lfst_code',
      'periodicity_code',
      'series_title',
      'seasonal',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
      'tdat_code',
    ],
    [
      'LNS14000000      ',
      '40',
      'M',
      '(Seas) Unemployment Rate',
      'S',
      '',
      '1948',
      'M01',
      '2026',
      'M08',
      '01',
    ],
    [
      'LNS14000000Q     ',
      '40',
      'Q',
      '(Seas) Unemployment Rate',
      'S',
      '',
      '1948',
      'Q01',
      '2026',
      'Q02',
      '01',
    ],
    [
      'LNU04000000      ',
      '40',
      'M',
      '(Unadj) Unemployment Rate',
      'U',
      '',
      '1948',
      'M01',
      '2026',
      'M08',
      '01',
    ],
    [
      'LNU04000000Q     ',
      '40',
      'Q',
      '(Unadj) Unemployment Rate',
      'U',
      '',
      '1948',
      'Q01',
      '2026',
      'Q02',
      '01',
    ],
    [
      'LNU04079823      ',
      '40',
      'A',
      '(unadj) Unemployment rate - Divorced',
      'U',
      '',
      '1994',
      'A01',
      '2025',
      'A01',
      '01',
    ],
  ),
  'ln.periodicity': tsv(
    ['periodicity_code', 'periodicity_text'],
    ['A', 'Annual'],
    ['M', 'Monthly'],
    ['Q', 'Quarterly'],
  ),
  'ln.tdat': LN_TDAT,
};

describe('BlsCatalogService.load — publication frequency (#85)', () => {
  it('decodes CU, CW, and LN periodicity codes into a frequency and leaves titles unchanged', async () => {
    const { svc, requested } = await harvestFrom(FREQUENCY_FILES);
    const rows = await svc.lookupByIds([
      'CUSR0000SA0',
      'CUUR0000SA0',
      'CUUS0000SA0',
      'CWUR0000SA0',
      'CWUS0000SA0',
      'LNS14000000',
      'LNS14000000Q',
      'LNU04079823',
    ]);
    const freq = Object.fromEntries([...rows].map(([id, s]) => [id, s.frequency]));
    expect(freq).toEqual({
      CUSR0000SA0: 'Monthly',
      CUUR0000SA0: 'Monthly',
      CUUS0000SA0: 'Semi-Annual',
      CWUR0000SA0: 'Monthly',
      CWUS0000SA0: 'Semi-Annual',
      LNS14000000: 'Monthly',
      LNS14000000Q: 'Quarterly',
      LNU04079823: 'Annual',
    });
    expect(rows.get('CUUS0000SA0')?.title).toBe(US_NSA);
    expect(rows.get('CWUS0000SA0')?.title).toBe(CW_NSA);
    expect(rows.get('LNS14000000Q')?.title).toBe('(Seas) Unemployment Rate');
    expect(requested).toEqual(
      expect.arrayContaining(['cu.periodicity', 'cw.periodicity', 'ln.periodicity']),
    );
  });

  it('separates every twin that shares a title and seasonal flag', async () => {
    const { svc } = await harvestFrom(FREQUENCY_FILES);
    const ids = [
      ...Object.values(FREQUENCY_FILES)
        .join('\n')
        .matchAll(/^((?:CU|CW|LN)\w+)/gm),
    ].map((m) => m[1]!);
    const rows = [...(await svc.lookupByIds(ids)).values()];
    expect(rows).toHaveLength(ids.length);
    const withFrequency = new Set(rows.map((s) => `${s.title}|${s.seasonal}|${s.frequency}`));
    expect(withFrequency.size).toBe(ids.length);
    expect(new Set(rows.map((s) => `${s.title}|${s.seasonal}`)).size).toBeLessThan(ids.length);
  });

  it('leaves the frequency unset for an unlisted code and for surveys without the dimension', async () => {
    const { svc } = await harvestFrom({ ...FREQUENCY_FILES, ...EC_FILES, ...CM_CI_FILES });
    const rows = await svc.lookupByIds(['CUUX0000SA0', 'ECS20002Q', 'CIU1010000000000A']);
    expect(rows.size).toBe(3);
    // CI's periodicity_code is a measure type (12-month percent change), not a frequency.
    for (const s of rows.values()) expect(s).not.toHaveProperty('frequency');
  });
});

describe('BlsCatalogService.search — frequency words (#85)', () => {
  /**
   * Regional monthly/semiannual CPI twins and monthly/quarterly/annual CPS rows,
   * semiannual and quarterly seeded first. No row is a `COMMON_SERIES` headline,
   * whose own boost would decide the order.
   */
  const cpiTwin = (seriesId: string, areaName: string, frequency: string): CatalogSeries => ({
    seriesId,
    title: `All items in ${areaName}, all urban consumers, not seasonally adjusted`,
    surveyAbbr: 'CU',
    seasonal: false,
    areaName,
    itemName: 'All items',
    frequency,
  });
  const lnRow = (seriesId: string, title: string, frequency?: string): CatalogSeries => ({
    seriesId,
    title,
    surveyAbbr: 'LN',
    seasonal: false,
    ...(frequency && { frequency }),
  });
  const ROWS: CatalogSeries[] = [
    cpiTwin('CUUS0100SA0', 'Northeast urban', 'Semi-Annual'),
    cpiTwin('CUUR0100SA0', 'Northeast urban', 'Monthly'),
    cpiTwin('CUUSS49DSA0', 'Seattle-Tacoma-Bellevue, WA', 'Semi-Annual'),
    cpiTwin('CUURS49DSA0', 'Seattle-Tacoma-Bellevue, WA', 'Monthly'),
    lnRow('LNU04000000Q', '(Unadj) Unemployment Rate', 'Quarterly'),
    lnRow('LNU04000000', '(Unadj) Unemployment Rate', 'Monthly'),
    lnRow('LNU04079823', '(unadj) Unemployment rate - Divorced', 'Annual'),
    lnRow('LNU04000001', '(Unadj) Unemployment Rate - test'),
  ];
  const idsFor = async (svc: BlsCatalogService, query: string, survey?: string) =>
    (await svc.search(search(query, survey ? { survey } : {}))).series.map((s) => s.seriesId);

  it('keeps candidate order at equal score when the query names no frequency — never a tie-break', async () => {
    const svc = await seedAndLoad(ROWS);
    expect(await idsFor(svc, 'all items', 'CU')).toEqual([
      'CUUS0100SA0',
      'CUUR0100SA0',
      'CUUSS49DSA0',
      'CUURS49DSA0',
    ]);
    expect((await idsFor(svc, 'unemployment rate', 'LN')).slice(0, 2)).toEqual([
      'LNU04000000Q',
      'LNU04000000',
    ]);
  });

  it.each(['monthly all items', 'all items monthly', 'MONTHLY all items'])(
    '%j lifts the monthly twins over their semiannual twins',
    async (query) => {
      const svc = await seedAndLoad(ROWS);
      expect(await idsFor(svc, query, 'CU')).toEqual([
        'CUUR0100SA0',
        'CUURS49DSA0',
        'CUUS0100SA0',
        'CUUSS49DSA0',
      ]);
    },
  );

  it.each(['semiannual all items', 'semi-annual all items', 'semi annual all items'])(
    '%j keeps the semiannual twins first and lifts them over equal monthly rows',
    async (query) => {
      const svc = await seedAndLoad([...ROWS].reverse());
      const ids = await idsFor(svc, query, 'CU');
      expect(ids.slice(0, 2).sort()).toEqual(['CUUS0100SA0', 'CUUSS49DSA0']);
    },
  );

  it('lifts the quarterly twin for "quarterly unemployment rate"', async () => {
    const svc = await seedAndLoad([...ROWS].reverse());
    const ids = await idsFor(svc, 'quarterly unemployment rate', 'LN');
    expect(ids.indexOf('LNU04000000Q')).toBeLessThan(ids.indexOf('LNU04000000'));
  });

  it('never matches "annual", which names the annual-average period monthly series also carry', async () => {
    const svc = await seedAndLoad(ROWS);
    expect(await idsFor(svc, 'annual all items', 'CU')).toEqual(
      await idsFor(svc, 'all items', 'CU'),
    );
    expect(await idsFor(svc, 'annual unemployment rate', 'LN')).toEqual(
      await idsFor(svc, 'unemployment rate', 'LN'),
    );
  });

  it('matches frequency words only as whole words', async () => {
    const svc = await seedAndLoad(ROWS);
    expect(await idsFor(svc, 'bimonthly all items', 'CU')).toEqual(
      await idsFor(svc, 'all items', 'CU'),
    );
  });

  it('qualifies a match but never makes one: a frequency word alone surfaces no headline row', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'LNS14000000',
        title: '(Seas) Unemployment Rate',
        surveyAbbr: 'LN',
        seasonal: true,
        frequency: 'Monthly',
      },
      {
        seriesId: 'TEST_BANANA_01',
        title: 'Banana retail price',
        surveyAbbr: 'AP',
        seasonal: false,
      },
    ]);
    expect(await idsFor(svc, 'monthly banana')).toEqual(['TEST_BANANA_01']);
  });

  it('returns the stored frequency on each result', async () => {
    const svc = await seedAndLoad(ROWS);
    const result = await svc.search(search('LNU04000000Q'));
    expect(result.series[0]).toMatchObject({ seriesId: 'LNU04000000Q', frequency: 'Quarterly' });
    const plain = await svc.search(search('LNU04000001'));
    expect(plain.series[0]).not.toHaveProperty('frequency');
  });
});

describe('queryFrequencies (#85)', () => {
  it('names each frequency word once, normalized', () => {
    expect([...queryFrequencies('semi-annual and semi annual and semiannual cpi')]).toEqual([
      'semiannual',
    ]);
    expect([...queryFrequencies('monthly vs quarterly')].sort()).toEqual(['monthly', 'quarterly']);
    expect([...queryFrequencies('annual average bimonthly semiannually')]).toEqual([]);
  });
});

describe('BlsCatalogService.load — index version 4 adds frequency and coverage columns (#85, #90)', () => {
  /** The catalog store as 0.5.x persisted it: index version 2, no frequency column. */
  function v2Store(path: string) {
    return sqliteMirrorStore({
      path,
      version: 2,
      table: 'bls_catalog',
      primaryKey: 'series_id',
      columns: {
        series_id: 'TEXT',
        title: 'TEXT',
        survey_abbr: 'TEXT',
        area_name: 'TEXT',
        item_name: 'TEXT',
        seasonal: 'INTEGER',
      },
      fts: ['series_id', 'title', 'area_name', 'item_name'],
      indexes: [{ columns: ['survey_abbr'] }, { columns: ['seasonal'] }],
    });
  }

  async function columnsOf(dbPath: string): Promise<{ columns: string[]; version: number }> {
    const store = createCatalogStore(dbPath);
    const db = await store.raw();
    const columns = db
      .prepare<{ name: string }>('PRAGMA table_info(bls_catalog)')
      .all()
      .map((c) => c.name);
    const version = db
      .prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version')
      .get()?.v;
    await store.close();
    return { columns, version: version ?? 0 };
  }

  it('adds the column to a fresh v2 index, re-harvests once, and serves the old rows meanwhile', async () => {
    const dbPath = join(tmpDir, 'v2.db');
    const legacy = v2Store(dbPath);
    await legacy.applyBatch(
      [
        {
          series_id: 'LNS14000000Q',
          title: '(Seas) Unemployment Rate',
          survey_abbr: 'LN',
          area_name: null,
          item_name: null,
          seasonal: 1,
        },
      ],
      [],
    );
    await legacy.writeState({
      status: 'complete',
      completedAt: new Date().toISOString(),
      total: 1,
      checkpoint: catalogSurveyList(false),
    });
    await legacy.close();

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      await gate;
      const body = FREQUENCY_FILES[u.slice(u.lastIndexOf('/') + 1)];
      return body === undefined ? new Response('', { status: 404 }) : new Response(body);
    });
    const held = requestOf();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    const loading = svc.load(1);
    await held;
    const during = await svc.search(searchInput('LNS14000000Q'));
    expect(during.series[0]).toMatchObject({
      seriesId: 'LNS14000000Q',
      title: '(Seas) Unemployment Rate',
    });
    expect(during.series[0]).not.toHaveProperty('frequency');

    release();
    await loading;
    expect((await svc.lookupByIds(['LNS14000000Q'])).get('LNS14000000Q')?.frequency).toBe(
      'Quarterly',
    );
    await svc.shutdown();

    const { columns, version } = await columnsOf(dbPath);
    expect(columns.filter((c) => c === 'frequency')).toHaveLength(1);
    for (const name of ['start_year', 'end_year', 'end_period'])
      expect(columns.filter((c) => c === name)).toHaveLength(1);
    expect(version).toBe(5);

    fetchSpy.mockClear();
    const next = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    await next.load(1);
    expect(fetchSpy).toHaveBeenCalled();
    await next.shutdown();
  });

  it('creates the column on a fresh database, which the migration tolerates, and runs it once', async () => {
    const dbPath = join(tmpDir, 'fresh-v3.db');
    const { columns, version } = await columnsOf(dbPath);
    expect(columns.filter((c) => c === 'frequency')).toHaveLength(1);
    for (const name of ['start_year', 'end_year', 'end_period'])
      expect(columns.filter((c) => c === name)).toHaveLength(1);
    expect(version).toBe(5);

    const store = createCatalogStore(dbPath);
    const completedAt = new Date().toISOString();
    await store.writeState({ status: 'complete', completedAt, total: 0 });
    await store.close();
    const reopened = createCatalogStore(dbPath);
    expect((await reopened.readState()).completedAt).toBe(completedAt);
    await reopened.close();
  });

  it('upgrades a v3 database with only some coverage columns without duplicating them', async () => {
    const dbPath = join(tmpDir, 'partial-columns.db');
    const legacy = sqliteMirrorStore({
      path: dbPath,
      version: 3,
      table: 'bls_catalog',
      primaryKey: 'series_id',
      columns: {
        series_id: 'TEXT',
        title: 'TEXT',
        survey_abbr: 'TEXT',
        area_name: 'TEXT',
        item_name: 'TEXT',
        seasonal: 'INTEGER',
        frequency: 'TEXT',
        start_year: 'INTEGER',
      },
      fts: ['series_id', 'title', 'area_name', 'item_name'],
    });
    await legacy.writeState({
      status: 'complete',
      completedAt: new Date().toISOString(),
      checkpoint: catalogSurveyList(false),
    });
    await legacy.close();
    const upgraded = createCatalogStore(dbPath);
    expect((await upgraded.readState()).completedAt).toBeUndefined();
    await upgraded.close();
    for (let open = 0; open < 2; open++) {
      const { columns, version } = await columnsOf(dbPath);
      for (const name of ['frequency', 'start_year', 'end_year', 'end_period'])
        expect(columns.filter((c) => c === name)).toHaveLength(1);
      expect(version).toBe(5);
    }
  });
});

describe('BlsCatalogService.load — index version 5 adds the measure column (#127)', () => {
  it('adds the column to a fresh v4 index once and re-harvests it with the measure decoded', async () => {
    const dbPath = join(tmpDir, 'v4.db');
    const v4 = sqliteMirrorStore({
      path: dbPath,
      version: 4,
      table: 'bls_catalog',
      primaryKey: 'series_id',
      columns: {
        series_id: 'TEXT',
        title: 'TEXT',
        survey_abbr: 'TEXT',
        area_name: 'TEXT',
        item_name: 'TEXT',
        seasonal: 'INTEGER',
        frequency: 'TEXT',
        start_year: 'INTEGER',
        end_year: 'INTEGER',
        end_period: 'TEXT',
      },
      fts: ['series_id', 'title', 'area_name', 'item_name'],
      indexes: [{ columns: ['survey_abbr'] }, { columns: ['seasonal'] }],
    });
    await v4.applyBatch(
      [
        {
          series_id: 'CES0000000001',
          title: 'All employees, thousands, total nonfarm, seasonally adjusted',
          survey_abbr: 'CE',
          area_name: null,
          item_name: 'Total nonfarm',
          seasonal: 1,
        },
      ],
      [],
    );
    await v4.writeState({
      status: 'complete',
      completedAt: new Date().toISOString(),
      total: 1,
      checkpoint: catalogSurveyList(false),
    });
    await v4.close();

    serveLabstat(MEASURE_FILES);
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    await svc.load(1);
    expect((await svc.lookupByIds(['CES0000000001'])).get('CES0000000001')?.measure).toBe(
      'ALL EMPLOYEES, THOUSANDS',
    );
    await svc.shutdown();

    for (let open = 0; open < 2; open++) {
      const store = createCatalogStore(dbPath);
      const db = await store.raw();
      const columns = db
        .prepare<{ name: string }>('PRAGMA table_info(bls_catalog)')
        .all()
        .map((c) => c.name);
      const version = db
        .prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version')
        .get()?.v;
      await store.close();
      expect(columns.filter((c) => c === 'measure')).toHaveLength(1);
      expect(version).toBe(5);
    }
  });
});

// ---------------------------------------------------------------------------
// Area filter before the candidate cap (#69)
// ---------------------------------------------------------------------------

/** Search input with every filter spelled out; `offset` omitted unless given. */
function search(
  query: string,
  opts: { survey?: string; area?: string; limit?: number; offset?: number } = {},
): Parameters<BlsCatalogService['search']>[0] {
  return {
    query,
    survey: opts.survey,
    area: opts.area,
    seasonal_adjustment: undefined,
    limit: opts.limit ?? 10,
    ...(opts.offset !== undefined && { offset: opts.offset }),
  };
}

/**
 * 1,001 LA decoys whose repeated query terms outrank every area row on bm25,
 * filling the whole 1,000-row candidate window (the #35 decoy pattern).
 */
const AREA_DECOYS: CatalogSeries[] = Array.from({ length: 1001 }, (_, i) => ({
  seriesId: `LADECOY${String(i).padStart(5, '0')}`,
  title: `Unemployment rate unemployment rate ${i}`,
  surveyAbbr: 'LA',
  seasonal: false,
}));

const SEATTLE: CatalogSeries[] = [
  {
    seriesId: 'LAUCT536300000000003',
    title: 'Unemployment Rate: Seattle city, WA (U)',
    surveyAbbr: 'LA',
    seasonal: false,
    areaName: 'Seattle city, WA',
  },
  {
    seriesId: 'LAUMT534266000000003',
    title: 'Unemployment Rate: Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area (U)',
    surveyAbbr: 'LA',
    seasonal: false,
    areaName: 'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area',
  },
  // No decoded area: matched through its title.
  {
    seriesId: 'CETESTSEA01',
    title: 'Insured unemployment rate, Seattle area test series',
    surveyAbbr: 'CE',
    seasonal: false,
  },
];

/** Code-style area rows: matched only through their series_id. */
const WASHINGTON: CatalogSeries[] = [
  {
    seriesId: 'LASST530000000000003',
    title: 'Unemployment Rate: Washington (S)',
    surveyAbbr: 'LA',
    seasonal: true,
    areaName: 'Washington',
  },
  {
    seriesId: 'LAUST530000000000003',
    title: 'Unemployment Rate: Washington (U)',
    surveyAbbr: 'LA',
    seasonal: false,
    areaName: 'Washington',
  },
];

/** Rows an unescaped `_`, `%`, or `\` would match, plus rows holding those characters literally. */
const WILDCARD_ROWS: CatalogSeries[] = [
  {
    seriesId: 'TESTSTX53ROW',
    title: 'Unemployment rate stx53 row',
    surveyAbbr: 'LN',
    seasonal: false,
  },
  {
    seriesId: 'TEST100ROW',
    title: 'Unemployment rate index 100 base',
    surveyAbbr: 'LN',
    seasonal: false,
  },
  { seriesId: 'TESTABROW', title: 'Unemployment rate lab row', surveyAbbr: 'LN', seasonal: false },
  {
    seriesId: 'TESTLITERAL1',
    title: 'Unemployment rate st_53 literal',
    surveyAbbr: 'LN',
    seasonal: false,
  },
  {
    seriesId: 'TESTLITERAL2',
    title: 'Unemployment rate 100% literal',
    surveyAbbr: 'LN',
    seasonal: false,
  },
  {
    seriesId: 'TESTLITERAL3',
    title: 'Unemployment rate a\\b literal',
    surveyAbbr: 'LN',
    seasonal: false,
  },
];

describe('BlsCatalogService.search — area before the candidate cap (#69)', () => {
  it('returns every area row that 1,001 outranking decoys push past the cap, with an exact total', async () => {
    const svc = await seedAndLoad([...AREA_DECOYS, ...SEATTLE]);
    const unfiltered = await svc.search(search('unemployment rate', { limit: 50 }));
    expect(unfiltered.capped).toBe(true);
    expect(unfiltered.series.some((s) => SEATTLE.some((a) => a.seriesId === s.seriesId))).toBe(
      false,
    );

    const result = await svc.search(search('unemployment rate', { area: 'Seattle', limit: 50 }));
    expect(result.series.map((s) => s.seriesId).sort()).toEqual([
      'CETESTSEA01',
      'LAUCT536300000000003',
      'LAUMT534266000000003',
    ]);
    expect(result.total).toBe(3);
    expect(result.capped).toBe(false);
  });

  it('combines survey and area under the same decoys', async () => {
    const svc = await seedAndLoad([...AREA_DECOYS, ...SEATTLE]);
    const result = await svc.search(search('unemployment rate', { survey: 'LA', area: 'seattle' }));
    expect(result.series.map((s) => s.seriesId).sort()).toEqual([
      'LAUCT536300000000003',
      'LAUMT534266000000003',
    ]);
    expect(result.total).toBe(2);
    expect(result.capped).toBe(false);
  });

  it('matches a code-style area by series_id substring, case-insensitively', async () => {
    const svc = await seedAndLoad([...AREA_DECOYS, ...SEATTLE, ...WASHINGTON]);
    for (const area of ['ST53', 'st53']) {
      const result = await svc.search(search('unemployment rate', { area }));
      expect(result.series.map((s) => s.seriesId).sort()).toEqual([
        'LASST530000000000003',
        'LAUST530000000000003',
      ]);
      expect(result.total).toBe(2);
    }
  });

  it('matches %, _, and \\ in the area literally', async () => {
    const svc = await seedAndLoad([...AREA_DECOYS, ...WILDCARD_ROWS]);
    const idsFor = async (area: string) =>
      (await svc.search(search('unemployment rate', { area }))).series.map((s) => s.seriesId);
    expect(await idsFor('st_53')).toEqual(['TESTLITERAL1']);
    expect(await idsFor('100%')).toEqual(['TESTLITERAL2']);
    expect(await idsFor('a\\b')).toEqual(['TESTLITERAL3']);
    expect(await idsFor('stx_53')).toEqual([]);
    expect(await idsFor('%')).toEqual(['TESTLITERAL2']);
    expect(await idsFor('_')).toEqual(['TESTLITERAL1']);
  });

  it('reports capped with an area only when at least 1,000 area rows match', async () => {
    const ohio: CatalogSeries[] = Array.from({ length: 1001 }, (_, i) => ({
      seriesId: `LAOHIO${String(i).padStart(5, '0')}`,
      title: `Unemployment Rate: Ohio county ${i} (U)`,
      surveyAbbr: 'LA',
      seasonal: false,
      areaName: `Ohio county ${i}`,
    }));
    const svc = await seedAndLoad([...AREA_DECOYS, ...ohio, ...SEATTLE]);
    const capped = await svc.search(search('unemployment rate', { area: 'Ohio' }));
    expect(capped.capped).toBe(true);
    expect(capped.total).toBe(1000);
    expect(capped.series.every((s) => s.areaName?.startsWith('Ohio county'))).toBe(true);

    const small = await svc.search(search('unemployment rate', { area: 'Seattle' }));
    expect(small.capped).toBe(false);
    expect(small.total).toBe(3);
  });

  it('gates the unioned headline rows by area; an exact SeriesID still wins (characterization)', async () => {
    const svc = await seedAndLoad([
      ...SEATTLE,
      {
        seriesId: 'LNS14000000',
        title: 'Unemployment Rate',
        surveyAbbr: 'LN',
        seasonal: true,
      },
    ]);
    // The exact-id match scores before the area gate, so it survives any area.
    const exact = await svc.search(search('LNS14000000', { area: 'Seattle' }));
    expect(exact.series.map((s) => s.seriesId)).toEqual(['LNS14000000']);
    const headline = await svc.search(search('unemployment rate', { area: 'Seattle' }));
    expect(headline.series.map((s) => s.seriesId)).not.toContain('LNS14000000');
    expect(headline.total).toBe(3);
  });

  it('keeps the rescore order within the area-filtered list', async () => {
    const svc = await seedAndLoad([...AREA_DECOYS, ...SEATTLE]);
    const result = await svc.search(search('Seattle unemployment rate', { area: 'Seattle' }));
    // Full-query-free rows: the two LAUS titles and the CE row each score on the
    // tokens; the CE title repeats no extra token, so bm25 + rescore decide.
    expect(result.series.map((s) => s.seriesId)).toEqual([
      'LAUCT536300000000003',
      'LAUMT534266000000003',
      'CETESTSEA01',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Area codes and states (#110)
// ---------------------------------------------------------------------------

/**
 * Catalog rows of the 2026-11-01 files, as `[SeriesID, title, survey, area]`,
 * that an area code or state selects or a substring would wrongly reach.
 */
const AREA_GRAMMAR_ROWS: CatalogSeries[] = (
  [
    ['LASST480000000000003', 'Unemployment Rate: Texas (S)', 'LA', 'Texas'],
    [
      'LAUCN480010000000003',
      'Unemployment Rate: Anderson County, TX (U)',
      'LA',
      'Anderson County, TX',
    ],
    ['LAUCN292150000000003', 'Unemployment Rate: Texas County, MO (U)', 'LA', 'Texas County, MO'],
    ['LNU0404952648', '(Unadj) Unemployment Rate - Veterans, 18 years and over, Texas', 'LN'],
    ['LNU0404960148', '(Unadj) Unemployment Rate - Nonveterans, 18 years and over, Texas', 'LN'],
    ['LNS14000048', '(Seas) Unemployment Rate - 25 yrs. & over', 'LN'],
    ['LNS14024887', '(Seas) Unemployment Rate - 16-24 yrs.', 'LN'],
    ['LNS14000000', 'Unemployment Rate', 'LN'],
    ['LNU04050008', '(Unadj) Unemployment Rate - Veterans, Gulf War Era, 25 to 34 years', 'LN'],
    ['LNU04096935', '(unadj) Unemployment rate - Experienced, Dishwashers', 'LN'],
    ['LNU04083444', '(unadj) Unemployment rate - Dominican', 'LN'],
    ['LNU04027990', '(unadj) Unemployment rate - Never married', 'LN'],
    [
      'JTS000000480000000QUR',
      'JOLTS - Quits - Total nonfarm - Texas - All size classes - Rate',
      'JT',
      'Texas',
    ],
    [
      'JTS000000060000000QUR',
      'JOLTS - Quits - Total nonfarm - California - All size classes - Rate',
      'JT',
      'California',
    ],
    [
      'JTS000000000000000QUR',
      'JOLTS - Quits - Total nonfarm - Total US - All size classes - Rate',
      'JT',
      'Total US',
    ],
    [
      'JTS000000NE0000000QUR',
      'JOLTS - Quits - Total nonfarm - Northeast region - All size classes - Rate',
      'JT',
      'Northeast region',
    ],
    ['LASST530000000000003', 'Unemployment Rate: Washington (S)', 'LA', 'Washington'],
    ['LASST060000000000003', 'Unemployment Rate: California (S)', 'LA', 'California'],
    ['LAUCT536300000000003', 'Unemployment Rate: Seattle city, WA (U)', 'LA', 'Seattle city, WA'],
    [
      'LAUCS253630000000003',
      'Unemployment Rate: Longmeadow town, MA (U)',
      'LA',
      'Longmeadow town, MA',
    ],
    [
      'LAUMT534266000000003',
      'Unemployment Rate: Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area (U)',
      'LA',
      'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area',
    ],
    ['LAUCS234266000000003', 'Unemployment Rate: Madison town, ME (U)', 'LA', 'Madison town, ME'],
    [
      'LAUCA535000000000003',
      'Unemployment Rate: Seattle-Tacoma, WA Combined Statistical Area (U)',
      'LA',
      'Seattle-Tacoma, WA Combined Statistical Area',
    ],
    ['LAUCN530330000000003', 'Unemployment Rate: King County, WA (U)', 'LA', 'King County, WA'],
    [
      'CIU20100000000LLA',
      'Total compensation for private industry workers in the Seattle-Tacoma, WA CSA, 12-month percent change, current dollars',
      'CI',
      'Seattle-Tacoma, WA CSA',
    ],
    [
      'CUURS49DSA0',
      'All items in Seattle-Tacoma-Bellevue, WA, all urban consumers, not seasonally adjusted',
      'CU',
      'Seattle-Tacoma-Bellevue WA',
    ],
    [
      'CUUR0000SA0',
      'All items in U.S. city average, all urban consumers, not seasonally adjusted',
      'CU',
      'U.S. city average',
    ],
    [
      'CUUR0100SA0',
      'All items in Northeast urban, all urban consumers, not seasonally adjusted',
      'CU',
      'Northeast',
    ],
  ] as const
).map(([seriesId, title, surveyAbbr, areaName]) => ({
  seriesId,
  title,
  surveyAbbr,
  seasonal: seriesId[2] === 'S',
  ...(areaName !== undefined && { areaName }),
}));

describe('BlsCatalogService.search — area codes and states (#110)', () => {
  const idsFor = async (svc: BlsCatalogService, query: string, area: string) =>
    (await svc.search(search(query, { area, limit: 50 }))).series.map((s) => s.seriesId).sort();

  it.each(['48', 'TX', 'tx'])(
    'area %j is Texas: its statewide row, the areas in it, and titles naming it',
    async (area) => {
      const svc = await seedAndLoad(AREA_GRAMMAR_ROWS);
      // Not the CPS rows whose IDs hold 48, nor Texas County, MO.
      expect(await idsFor(svc, 'unemployment rate', area)).toEqual([
        'JTS000000480000000QUR',
        'LASST480000000000003',
        'LAUCN480010000000003',
        'LNU0404952648',
        'LNU0404960148',
      ]);
      const quits = await svc.search(search('quits rate', { area }));
      expect(quits.series[0]?.seriesId).toBe('JTS000000480000000QUR');
    },
  );

  it('reads a USPS code as the state, never as letters inside a word', async () => {
    const svc = await seedAndLoad(AREA_GRAMMAR_ROWS);
    expect(await idsFor(svc, 'unemployment rate', 'WA')).toEqual([
      'LASST530000000000003',
      'LAUCA535000000000003',
      'LAUCN530330000000003',
      'LAUCT536300000000003',
      'LAUMT534266000000003',
    ]);
    // CPI names a metro with its state after a space, not a comma.
    expect(await idsFor(svc, 'all items', 'Wa')).toEqual(['CUURS49DSA0']);
    expect(await idsFor(svc, 'unemployment rate', 'CA')).toEqual([
      'JTS000000060000000QUR',
      'LASST060000000000003',
    ]);
  });

  it('resolves 5- and 7-digit codes to the area they name, in every survey that decodes it', async () => {
    const svc = await seedAndLoad(AREA_GRAMMAR_ROWS);
    // 42660 sits inside Madison town's county-subdivision code; 5363000 inside Longmeadow's.
    expect(await idsFor(svc, 'unemployment rate', '42660')).toEqual(['LAUMT534266000000003']);
    expect(await idsFor(svc, 'all items', '42660')).toEqual(['CUURS49DSA0']);
    expect(await idsFor(svc, 'unemployment rate', '5363000')).toEqual(['LAUCT536300000000003']);
    expect(await idsFor(svc, 'unemployment rate', '53033')).toEqual(['LAUCN530330000000003']);
  });

  it('resolves a 3-digit CSA and a 4-digit CPI area code across surveys', async () => {
    const svc = await seedAndLoad(AREA_GRAMMAR_ROWS);
    expect(await idsFor(svc, 'unemployment rate', '500')).toEqual(['LAUCA535000000000003']);
    expect(await idsFor(svc, 'total compensation', '500')).toEqual(['CIU20100000000LLA']);
    expect(await idsFor(svc, 'all items', '0000')).toEqual(['CUUR0000SA0']);
    // Not the national CPS headline, whose SeriesID holds 0000.
    expect(await idsFor(svc, 'unemployment rate', '0000')).not.toContain('LNS14000000');
    // The CPI Northeast region is the JOLTS Northeast region ("All size classes" matches "all").
    expect(await idsFor(svc, 'all items', '0100')).toEqual([
      'CUUR0100SA0',
      'JTS000000NE0000000QUR',
    ]);
    expect(await idsFor(svc, 'quits rate', '0100')).toEqual(['JTS000000NE0000000QUR']);
  });

  it.each(['99', '000', '00000', '0000000'])(
    'returns no rows for %j, a well-formed code naming no indexed area; an exact SeriesID still wins',
    async (area) => {
      const svc = await seedAndLoad(AREA_GRAMMAR_ROWS);
      const result = await svc.search(search('unemployment rate', { area }));
      expect(result.series).toEqual([]);
      expect(result.total).toBe(0);
      expect(await idsFor(svc, 'LNS14000000', area)).toEqual(['LNS14000000']);
    },
  );

  it('admits no in-area headline that matches no query word (#129)', async () => {
    const svc = await seedAndLoad(AREA_GRAMMAR_ROWS);
    expect(await idsFor(svc, 'unemployment rate', '0000')).toEqual([]);
    expect(await idsFor(svc, 'breweries', 'U.S. city average')).toEqual([]);
    expect(await idsFor(svc, 'all items', '0000')).toEqual(['CUUR0000SA0']);
  });

  it('keeps an exact SeriesID first under a state code (characterization)', async () => {
    const svc = await seedAndLoad(AREA_GRAMMAR_ROWS);
    const result = await svc.search(search('LNS14000000', { area: '48' }));
    expect(result.series[0]?.seriesId).toBe('LNS14000000');
  });

  it('matches any other all-digit value and any text as a substring (characterization)', async () => {
    const svc = await seedAndLoad(AREA_GRAMMAR_ROWS);
    expect(await idsFor(svc, 'unemployment rate', '9')).toEqual([
      'LAUCN292150000000003',
      'LNU04027990',
      'LNU0404952648',
      'LNU0404960148',
      'LNU04096935',
    ]);
    expect(await idsFor(svc, 'unemployment rate', '123456')).toEqual([]);
    expect(await idsFor(svc, 'unemployment rate', 'Texas')).toEqual([
      'JTS000000480000000QUR',
      'LASST480000000000003',
      'LAUCN292150000000003',
      'LNU0404952648',
      'LNU0404960148',
    ]);
    expect(await idsFor(svc, 'all items', 's49d')).toEqual(['CUURS49DSA0']);
    expect(await idsFor(svc, 'unemployment rate', 'ST48')).toEqual(['LASST480000000000003']);
  });

  it('filters a state before the candidate cap: 1,001 outranking decoys holding 48 stay out', async () => {
    const svc = await seedAndLoad([...AREA_DECOYS, ...AREA_GRAMMAR_ROWS]);
    const result = await svc.search(search('unemployment rate', { area: '48', limit: 50 }));
    expect(result.series.map((s) => s.seriesId).sort()).toEqual([
      'JTS000000480000000QUR',
      'LASST480000000000003',
      'LAUCN480010000000003',
      'LNU0404952648',
      'LNU0404960148',
    ]);
    expect(result.total).toBe(5);
    expect(result.capped).toBe(false);
  });
});

describe('BlsCatalogService.search — geographic preference (#98)', () => {
  const national: CatalogSeries = {
    seriesId: 'LNS14000000',
    title: 'Unemployment Rate',
    surveyAbbr: 'LN',
    seasonal: true,
  };
  const place = (name: string, i = 0): CatalogSeries => ({
    seriesId: `LA_PLACE_${i}`,
    title: `Unemployment Rate: ${name} (U)`,
    areaName: name,
    surveyAbbr: 'LA',
    seasonal: false,
  });
  const names = [
    'Seattle',
    'Baltimore',
    'Chicago',
    'Philadelphia',
    'Denver',
    'Texas',
    'California',
    'Honolulu',
  ];

  it('keeps the bare headline and exact IDs ahead (characterization)', async () => {
    const svc = await seedAndLoad([national, ...names.map(place)]);
    expect((await svc.search(search('unemployment rate'))).series[0]?.seriesId).toBe('LNS14000000');
    expect((await svc.search(search('LNS14000000'))).series[0]?.seriesId).toBe('LNS14000000');
  });

  it.each(names)('prefers decoded %s without filtering national matches', async (name) => {
    const svc = await seedAndLoad([national, ...names.map(place)]);
    const result = await svc.search(search(`${name} unemployment rate`, { limit: 50 }));
    expect(result.series.slice(0, 5).some((s) => s.areaName === name)).toBe(true);
    expect(result.series[0]?.areaName).toBe(name);
    expect(result.series.some((s) => s.seriesId === national.seriesId)).toBe(true);
    const again = await svc.search(search(`${name} unemployment rate`, { limit: 1, offset: 1 }));
    expect(again.series).toEqual(result.series.slice(1, 2));
    const first = result.series[0];
    expect(first).toBeDefined();
    if (first) first.areaName = 'caller mutation';
    expect((await svc.search(search(`${name} unemployment rate`))).series[0]?.areaName).toBe(name);
  });

  it('admits a decoded place before the candidate cap', async () => {
    const decoys = Array.from({ length: 1001 }, (_, i) => ({
      ...national,
      seriesId: `LN_GEO_${i}`,
      title: 'Seattle unemployment rate',
    }));
    const target = {
      ...place('Seattle city, WA'),
      title: `Unemployment Rate: Seattle city, WA ${'details '.repeat(30)}`,
    };
    const svc = await seedAndLoad([...decoys, national, target]);
    const result = await svc.search(search('seattle unemployment rate'));
    expect(result.capped).toBe(true);
    expect(result.series[0]?.seriesId).toBe(target.seriesId);
  });

  it.each([
    'all',
    'area',
    'city',
    'county',
    'division',
    'metropolitan',
    'micropolitan',
    'combined',
    'nonmetropolitan',
    'region',
    'state',
    'statistical',
    'town',
    'township',
    'parish',
    'borough',
    'municipality',
    'new',
    'north',
    'south',
    'east',
    'west',
    'seatt',
    'WA',
    'united',
    'national',
    'average',
  ])('does not infer geography from %s', async (word) => {
    // The place rows match every query word (#122), so an outscoring row that
    // does too is what they must stay behind: a named place would lead it.
    const everyWord = {
      ...national,
      seriesId: 'LN_EVERY_WORD',
      title: `Unemployment Rate ${word}`,
    };
    const svc = await seedAndLoad([
      national,
      everyWord,
      place('Allentown Dallas Seattle city, WA'),
      ...(word === 'seatt' ? [] : [place(`${word} county`, 1)]),
      place('United States (National)', 2),
    ]);
    expect((await svc.search(search(`${word} unemployment rate`))).series[0]?.seriesId).toBe(
      everyWord.seriesId,
    );
  });

  it('recognizes New York while retaining whole geographic boundaries', async () => {
    const svc = await seedAndLoad([national, place('New York'), place('Yorkshire', 1)]);
    expect((await svc.search(search('new york unemployment rate'))).series[0]?.areaName).toBe(
      'New York',
    );
  });

  it('keeps exact IDs and structured filters ahead of geographic preference', async () => {
    const exact = { ...national, seriesId: 'Seattle', title: 'Employment level' };
    const svc = await seedAndLoad([national, exact, place('Seattle')]);
    expect((await svc.search(search('Seattle'))).series[0]?.seriesId).toBe('Seattle');
    const input = search('Seattle unemployment rate', { survey: 'LN' });
    expect((await svc.search(input)).series.map((s) => s.seriesId)).toEqual([
      national.seriesId,
      exact.seriesId,
    ]);
    expect(
      (await svc.search({ ...input, survey: undefined, seasonal_adjustment: true })).series.map(
        (s) => s.seriesId,
      ),
    ).toEqual([national.seriesId, exact.seriesId]);
    const terms = [
      'unemployment',
      'rate',
      ...Array.from({ length: 30 }, (_, i) => `zz${i}`),
      'Seattle',
    ];
    expect((await svc.search(search(terms.join(' ')))).series[0]?.seriesId).toBe('LNS14000000');
  });

  it.each(['seattleé', 'éSeattle', 'seattle𐐀', '𐐀Seattle'])(
    'requires whole query words: %s',
    async (word) => {
      // Seattle's row matches every query token, so it must stay behind an outscoring row that does too.
      const everyWord = {
        ...national,
        seriesId: 'LN_EVERY_WORD',
        title: 'Unemployment Rate Seattle',
      };
      const svc = await seedAndLoad([national, everyWord, place('Seattle')]);
      expect((await svc.search(search(`${word} unemployment rate`))).series[0]?.seriesId).toBe(
        everyWord.seriesId,
      );
    },
  );

  it.each<TextShape>([['a long digit run', (n) => '9'.repeat(n)], ...LINE_BREAK_SHAPES])(
    'keeps the geographic scanner bounded on a place followed by %s',
    async (label, text) => {
      const svc = await seedAndLoad([national, place('Seattle')]);
      await expectLinearCpuTimeAsync(
        (query) => svc.search(search(query)),
        (n) => `seattle ${text(n - 8)}`,
        label,
        250,
      );
    },
  );

  it('rebuilds vocabulary when refreshed decoded areas change', async () => {
    const files: Record<string, string> = {
      'la.series': tsv(
        ['series_id', 'area_code', 'measure_code', 'seasonal', 'series_title'],
        ['LA_PLACE', '01', '03', 'U', 'Unemployment Rate'],
      ),
      'la.area': tsv(['area_code', 'area_text'], ['01', 'Seattle']),
      'la.measure': tsv(['measure_code', 'measure_text'], ['03', 'unemployment rate']),
      'ln.series': tsv(
        ['series_id', 'periodicity_code', 'seasonal', 'series_title', 'tdat_code'],
        ['LNS14000000', 'M', 'S', 'Unemployment Rate', '01'],
      ),
      'ln.periodicity': tsv(['periodicity_code', 'periodicity_text'], ['M', 'Monthly']),
      'ln.tdat': LN_TDAT,
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const file = String(url).split('/').at(-1) ?? '';
      return new Response(files[file] ?? '', { status: files[file] ? 200 : 404 });
    });
    const svc = new BlsCatalogService(
      'https://fixture',
      'test',
      join(tmpDir, 'geo-refresh.db'),
      -1,
    );
    await svc.load(1);
    expect((await svc.search(search('seattle unemployment rate'))).series[0]?.seriesId).toBe(
      'LA_PLACE',
    );
    files['la.area'] = tsv(['area_code', 'area_text'], ['01', 'Honolulu']);
    await svc.load(1);
    expect((await svc.search(search('seattle unemployment rate'))).series[0]?.seriesId).toBe(
      'LNS14000000',
    );
    expect((await svc.search(search('honolulu unemployment rate'))).series[0]?.seriesId).toBe(
      'LA_PLACE',
    );
    await svc.shutdown();
  });
});

describe('BlsCatalogService.search — place words need every other query word (#105)', () => {
  const US = 'U.S. city average';
  const laus = (seriesId: string, measure: string, areaName: string): CatalogSeries => ({
    seriesId,
    title: `${measure}: ${areaName} (U)`,
    surveyAbbr: 'LA',
    seasonal: false,
    areaName,
  });
  const cps = (seriesId: string, label: string): CatalogSeries => ({
    seriesId,
    title: `(Seas) Unemployment Rate${label ? ` - ${label}` : ''}`,
    surveyAbbr: 'LN',
    seasonal: true,
  });
  /** Real 2026-11-01 titles: each query's answer beside the place rows whose names share a query word. */
  const ROWS: CatalogSeries[] = [
    {
      seriesId: 'CUUR0000SA0',
      title: 'All items in U.S. city average, all urban consumers, not seasonally adjusted',
      surveyAbbr: 'CU',
      seasonal: false,
      areaName: US,
      itemName: 'All items',
    },
    {
      seriesId: 'CUSR0000SA0',
      title: 'All items in U.S. city average, all urban consumers, seasonally adjusted',
      surveyAbbr: 'CU',
      seasonal: true,
      areaName: US,
      itemName: 'All items',
    },
    {
      seriesId: 'CUUR0000SA0L1E',
      title:
        'All items less food and energy in U.S. city average, all urban consumers, not seasonally adjusted',
      surveyAbbr: 'CU',
      seasonal: false,
      areaName: US,
      itemName: 'All items less food and energy',
    },
    {
      seriesId: 'APU0000708111',
      title:
        'Eggs, grade A, large, per doz. in U.S. city average, average price, not seasonally adjusted',
      surveyAbbr: 'AP',
      seasonal: false,
      areaName: US,
      itemName: 'Eggs, grade A, large, per doz.',
    },
    {
      seriesId: 'CIS1020000000000I',
      title: 'Wages and salaries for all civilian workers, current dollar index',
      surveyAbbr: 'CI',
      seasonal: true,
      areaName: 'United States (National)',
      itemName: 'Wages and salaries',
    },
    cps('LNS14000000', ''),
    cps('LNS14000003', 'White'),
    cps('LNS14000006', 'Black or African American'),
    laus('LAUCN550990000000003', 'Unemployment Rate', 'Price County, WI'),
    laus('LAUCN550990000000004', 'Unemployment', 'Price County, WI'),
    laus('LAUCN190130000000003', 'Unemployment Rate', 'Black Hawk County, IA'),
    laus('LAUCN051450000000003', 'Unemployment Rate', 'White County, AR'),
    laus('LAUCN021640000000005', 'Employment', 'Lake and Peninsula Borough, AK'),
    laus('LASBS390000000000004', 'Unemployment', 'Balance of Ohio, state less Cleveland MSA'),
  ];
  const firstFor = async (svc: BlsCatalogService, query: string) =>
    (await svc.search(search(query))).series[0]?.seriesId;

  it.each([
    ['consumer price index all items', ['CUUR0000SA0', 'CUSR0000SA0']],
    ['price of eggs', ['APU0000708111']],
    ['black unemployment rate', ['LNS14000006']],
    ['employment cost index wages and salaries', ['CIS1020000000000I']],
    ['all items less food and energy', ['CUUR0000SA0L1E']],
  ])('%j leads with its answer, not a place sharing one word', async (query, answers) => {
    const svc = await seedAndLoad(ROWS);
    expect(answers).toContain(await firstFor(svc, query));
  });

  it('weighs a function word below a content word, so "price of eggs" keeps the AP row over an EI title holding "of"', async () => {
    // Real 2026-11-01 EI title: it matches `price` and `eggs` too, and `of` only in "products of animal".
    const ei: CatalogSeries = {
      seriesId: 'EIUID04',
      title:
        'Monthly export price index for Harmonized 04, Dairy produce; birds eggs; natural honey; edible products of animal origin, not elsewhere specified or included, not seasonally adjusted',
      surveyAbbr: 'EI',
      seasonal: false,
    };
    const svc = await seedAndLoad([...ROWS, ei]);
    expect(await firstFor(svc, 'price of eggs')).toBe('APU0000708111');
  });

  it('never reads a CPS demographic label alone as a place', async () => {
    const svc = await seedAndLoad(ROWS);
    // White County's rows match every word of the query, yet `white` names the CPS group.
    expect(await firstFor(svc, 'white unemployment rate')).toBe('LNS14000003');
  });

  it('names a place only by every distinctive word of one part of its name', async () => {
    const svc = await seedAndLoad(ROWS);
    expect(await firstFor(svc, 'black hawk county unemployment rate')).toBe('LAUCN190130000000003');
    expect(await firstFor(svc, 'price county unemployment rate')).toBe('LAUCN550990000000003');
  });

  it('admits a row with no decoded area on bm25 when the query holds a place word', async () => {
    // 1,001 area-bearing rows that hold "producer price" fill the pool ahead of area-less rows.
    const decoys = Array.from({ length: 1001 }, (_, i) =>
      laus(`LADECOYPRICE${String(i).padStart(5, '0')}`, 'Producer price decoy', `Decoy ${i}, WI`),
    );
    const target: CatalogSeries = {
      seriesId: 'WPUSI012011',
      title:
        'PPI Commodity data for Special indexes-Construction materials, not seasonally adjusted',
      surveyAbbr: 'WP',
      seasonal: false,
    };
    const svc = await seedAndLoad([...decoys, ...ROWS, target]);
    const result = await svc.search(search('construction materials producer price'));
    expect(result.capped).toBe(true);
    expect(result.series[0]?.seriesId).toBe('WPUSI012011');
  });
});

describe('escapeLike (#69)', () => {
  it('escapes the LIKE wildcards and the escape character, leaving other text alone', () => {
    expect(escapeLike('100%_a\\b')).toBe('100\\%\\_a\\\\b');
    expect(escapeLike('Seattle-Tacoma, WA')).toBe('Seattle-Tacoma, WA');
  });

  it.each<TextShape>([
    ['%', (n) => '%'.repeat(n)],
    ['\\', (n) => '\\'.repeat(n)],
    ['_', (n) => '_'.repeat(n)],
    ...LINE_BREAK_SHAPES,
  ])(
    'runs in linear time on worst-case caller text: %s',
    (label, text) => {
      expectLinearCpuTime(escapeLike, text, label, 100);
    },
    0,
  );

  it.each(['%', '\\', '_'])('escapes every character of a long run of %s', (ch) => {
    expect(escapeLike(ch.repeat(80_000))).toHaveLength(160_000);
  });
});

// ---------------------------------------------------------------------------
// Offset paging (#62)
// ---------------------------------------------------------------------------

describe('BlsCatalogService.search — offset paging (#62)', () => {
  const ROWS: CatalogSeries[] = Array.from({ length: 137 }, (_, i) => ({
    seriesId: `PAGE${String(i).padStart(4, '0')}`,
    title: i % 3 === 0 ? `Quits rate total nonfarm ${i}` : `Quits level ${i}`,
    surveyAbbr: 'JT',
    seasonal: i % 2 === 0,
  }));

  it('concatenates pages at offset 0, 50, 100 into the unpaged rescored list', async () => {
    const svc = await seedAndLoad(ROWS);
    const unpaged = await svc.search(search('quits rate', { limit: 1_000 }));
    expect(unpaged.total).toBe(137);

    const pages: string[] = [];
    for (const offset of [0, 50, 100]) {
      const page = await svc.search(search('quits rate', { limit: 50, offset }));
      expect(page.total).toBe(137);
      pages.push(...page.series.map((s) => s.seriesId));
    }
    expect(pages).toEqual(unpaged.series.map((s) => s.seriesId));
    expect(new Set(pages).size).toBe(137);
  });

  it('returns total - offset rows on the last page and none past the end', async () => {
    const svc = await seedAndLoad(ROWS);
    const last = await svc.search(search('quits rate', { limit: 50, offset: 100 }));
    expect(last.series).toHaveLength(37);
    const past = await svc.search(search('quits rate', { limit: 50, offset: 137 }));
    expect(past.series).toEqual([]);
    expect(past.total).toBe(137);
  });

  it('offset 0 and an omitted offset return the same page', async () => {
    const svc = await seedAndLoad(ROWS);
    const omitted = await svc.search(search('quits rate', { limit: 20 }));
    const zero = await svc.search(search('quits rate', { limit: 20, offset: 0 }));
    expect(zero).toEqual(omitted);
  });

  it('pages the area-filtered list', async () => {
    const svc = await seedAndLoad([...AREA_DECOYS, ...SEATTLE]);
    const all = await svc.search(search('unemployment rate', { area: 'Seattle', limit: 50 }));
    const second = await svc.search(
      search('unemployment rate', { area: 'Seattle', limit: 2, offset: 2 }),
    );
    expect(second.total).toBe(3);
    expect(second.series.map((s) => s.seriesId)).toEqual(
      all.series.slice(2).map((s) => s.seriesId),
    );
  });
});

// ---------------------------------------------------------------------------
// Indexed-survey set (#64)
// ---------------------------------------------------------------------------

describe('BlsCatalogService.indexedSurveys (#64)', () => {
  it('lists the distinct survey codes in the index, sorted', async () => {
    const svc = await seedAndLoad(FIXTURES);
    expect(svc.indexedSurveys).toEqual(['CE', 'CU', 'LN']);
  });

  it('omits a survey whose .series download failed during the harvest', async () => {
    const { svc } = await harvestFrom({
      ...JT_FILES,
      'pr.series': PR_FILES['pr.series']!,
      'pr.measure': PR_FILES['pr.measure']!,
      'pr.sector': PR_FILES['pr.sector']!,
      'pr.duration': PR_FILES['pr.duration']!,
    });
    expect(svc.indexedSurveys).toEqual(['JT', 'PR']);
  });

  it('picks up surveys a refresh harvest adds, without a restart', async () => {
    const dbPath = join(tmpDir, 'stale.db');
    const store = createCatalogStore(dbPath);
    await store.applyBatch(FIXTURES.map(toMirrorRow), []);
    await store.writeState({
      status: 'complete',
      completedAt: new Date(Date.now() - 1_000 * 3_600_000).toISOString(),
      total: FIXTURES.length,
      checkpoint: catalogSurveyList(false),
    });
    await store.close();

    serveLabstat(JT_FILES);
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    await svc.load(1);
    expect(svc.indexedSurveys).toEqual(['CE', 'CU', 'JT', 'LN']);
    expect(svc.totalSeries).toBe(FIXTURES.length + 11);
  });

  it('is empty before any index loads', () => {
    expect(new BlsCatalogService('http://unused', 'ua/1.0').indexedSurveys).toEqual([]);
  });

  it('exposes the OES opt-in', () => {
    expect(new BlsCatalogService('http://unused', 'ua/1.0', '', 168, true).includeOes).toBe(true);
    expect(new BlsCatalogService('http://unused', 'ua/1.0').includeOes).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// National-first tie-break when area is omitted
// ---------------------------------------------------------------------------

describe('BlsCatalogService.search — national rows first at equal score', () => {
  const jt = (state: string, name: string, element = 'QU', label = 'Quits'): CatalogSeries => ({
    seriesId: `JTS000000${state}0000000${element}R`,
    title: `JOLTS - ${label} - Total nonfarm - ${name} - All size classes - Rate`,
    surveyAbbr: 'JT',
    seasonal: true,
    areaName: name,
  });
  const STATES = [
    jt('01', 'Alabama'),
    jt('02', 'Alaska'),
    jt('04', 'Arizona'),
    jt('00', 'Total US'),
    jt('MW', 'Midwest region'),
    jt('01', 'Alabama', 'HI', 'Hires'),
    jt('00', 'Total US', 'HI', 'Hires'),
  ];

  it('ranks the national JOLTS row above state rows that tie it', async () => {
    const svc = await seedAndLoad(STATES);
    const quits = await svc.search(search('quits'));
    expect(quits.series[0]!.seriesId).toBe('JTS000000000000000QUR');
    const hires = await svc.search(search('hires'));
    expect(hires.series[0]!.seriesId).toBe('JTS000000000000000HIR');
  });

  it('ranks the U.S. city average and undecoded-area rows above metro rows that tie them', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'CUURA421SAF',
        title: 'Food in Seattle-Tacoma-Bellevue, WA, all urban consumers, not seasonally adjusted',
        surveyAbbr: 'CU',
        seasonal: false,
        areaName: 'Seattle-Tacoma-Bellevue, WA',
      },
      {
        seriesId: 'CUUR0000SAF',
        title: 'Food in U.S. city average, all urban consumers, not seasonally adjusted',
        surveyAbbr: 'CU',
        seasonal: false,
        areaName: 'U.S. city average',
      },
    ]);
    const result = await svc.search(search('food urban consumers'));
    expect(result.series.map((s) => s.seriesId)).toEqual(['CUUR0000SAF', 'CUURA421SAF']);
  });

  it('ranks the opt-in OEWS "National" area above a state row that ties it', async () => {
    // Same-length titles tie on score and bm25, so candidate order puts Texas first.
    const svc = await seedAndLoad([
      {
        seriesId: 'OEUS480000000000029114104',
        title: 'Annual mean wage for Registered Nurses in All Industries in Texas',
        surveyAbbr: 'OE',
        seasonal: false,
        areaName: 'Texas',
      },
      {
        seriesId: 'OEUN000000000000029114104',
        title: 'Annual mean wage for Registered Nurses in All Industries in National',
        surveyAbbr: 'OE',
        seasonal: false,
        areaName: 'National',
      },
    ]);
    const result = await svc.search(search('registered nurses annual mean wage'));
    expect(result.series.map((s) => s.seriesId)).toEqual([
      'OEUN000000000000029114104',
      'OEUS480000000000029114104',
    ]);
  });

  it('never lifts a national row over a higher-scoring state row', async () => {
    const svc = await seedAndLoad(STATES);
    const result = await svc.search(search('quits alabama'));
    expect(result.series[0]!.seriesId).toBe('JTS000000010000000QUR');
  });

  it('leaves the order of an area-filtered list unchanged', async () => {
    const svc = await seedAndLoad(STATES);
    const noTieBreak = await svc.search(search('quits', { area: 'a' }));
    // Every row matches "a" (its title says "All size classes"); the national row
    // keeps its bm25 place among the ties instead of moving to the front.
    const order = noTieBreak.series.map((s) => s.seriesId);
    expect(order[0]).not.toBe('JTS000000000000000QUR');
    // The five quits rows lead; the "quits" alias admits the JT hires rows inside the area behind them (#136).
    expect(order.slice(0, 5).every((id) => id.endsWith('QUR'))).toBe(true);
    expect(order.slice(5).sort()).toEqual(['JTS000000000000000HIR', 'JTS000000010000000HIR']);
    expect(noTieBreak.total).toBe(7);
  });
});

describe('BlsCatalogService.search — currency, the JOLTS aggregate, and core measures (#122)', () => {
  const ids = async (svc: BlsCatalogService, input: Parameters<BlsCatalogService['search']>[0]) =>
    (await svc.search(input)).series.map((s) => s.seriesId);
  const jt = (seriesId: string, element: string, industry: string, area = 'Total US') => ({
    seriesId,
    title: `JOLTS - ${element} - ${industry} - ${area} - All size classes - Rate`,
    surveyAbbr: 'JT',
    seasonal: true,
    areaName: area,
    endYear: area === 'Total US' ? 2026 : 2025,
  });
  /** Real 2026-11-01 JT rows; the breakdowns seed first, so they lead on candidate order alone. */
  const JOLTS: CatalogSeries[] = [
    jt('JTS230000000000000QUR', 'Quits', 'Construction'),
    jt('JTS300000000000000QUR', 'Quits', 'Manufacturing'),
    jt('JTS000000010000000QUR', 'Quits', 'Total nonfarm', 'Alabama'),
    jt('JTS000000000000000QUR', 'Quits', 'Total nonfarm'),
    jt('JTS230000000000000JOR', 'Job openings', 'Construction'),
    jt('JTS000000000000000JOR', 'Job openings', 'Total nonfarm'),
    {
      seriesId: 'JTS000000000000000JOL',
      title:
        'JOLTS - Job openings - Total nonfarm - Total US - All size classes - Level - In Thousands',
      surveyAbbr: 'JT',
      seasonal: true,
      areaName: 'Total US',
      endYear: 2026,
    },
  ];

  it.each<[string, string | undefined]>([
    ['quits rate', 'JT'],
    ['quits rate', undefined],
    ['job openings rate', 'JT'],
    ['job openings rate', undefined],
  ])('ranks the Total nonfarm row first for %j (survey %j)', async (query, survey) => {
    const svc = await seedAndLoad(JOLTS);
    const element = query.startsWith('quits') ? 'QUR' : 'JOR';
    const result = await ids(svc, search(query, survey ? { survey } : {}));
    expect(result[0]).toBe(`JTS000000000000000${element}`);
    // The breakdown stays in the list, behind the aggregate.
    expect(result.indexOf(`JTS230000000000000${element}`)).toBeGreaterThan(0);
  });

  it('never lifts the aggregate over a better-scoring breakdown', async () => {
    const svc = await seedAndLoad(JOLTS);
    expect((await ids(svc, search('quits rate construction')))[0]).toBe('JTS230000000000000QUR');
  });

  it('ranks a series that ended more than a year before its survey below current ties, hiding none', async () => {
    const egg = (seriesId: string, seasonal: boolean, startYear: number, endYear: number) => ({
      seriesId,
      title: `PPI Commodity data for Farm products-Chicken eggs, ${seasonal ? '' : 'not '}seasonally adjusted`,
      surveyAbbr: 'WP',
      seasonal,
      itemName: 'Chicken eggs',
      startYear,
      endYear,
    });
    // Real rows: the seasonally adjusted pair ended in 2012 and leads on bm25 (shorter titles).
    const svc = await seedAndLoad([
      egg('WPS017', true, 1967, 2012),
      egg('WPS0171', true, 1991, 2012),
      egg('WPU017', false, 1926, 2026),
    ]);
    const result = await svc.search(search('eggs'));
    expect(result.series.map((s) => s.seriesId)).toEqual(['WPU017', 'WPS017', 'WPS0171']);
    expect(result.total).toBe(3);
  });

  it('applies currency only at equal score: a better-scoring ended row still leads', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'ENDED',
        title: 'Chicken eggs',
        surveyAbbr: 'WP',
        seasonal: false,
        itemName: 'Chicken eggs',
        endYear: 2012,
      },
      {
        seriesId: 'CURRENT',
        title: 'Chicken eggs',
        surveyAbbr: 'WP',
        seasonal: false,
        endYear: 2026,
      },
    ]);
    expect(await ids(svc, search('eggs'))).toEqual(['ENDED', 'CURRENT']);
  });

  it.each<[string, number]>([
    ['MP', 2025],
    ['JT', 2026],
    ['LN', 2026],
  ])(
    'counts a %s row ending a year before its survey newest (%i) as current',
    async (survey, newest) => {
      // Identical titles tie on score and bm25, so candidate order is seed order.
      const row = (seriesId: string, endYear?: number): CatalogSeries => ({
        seriesId,
        title: 'Currency probe',
        surveyAbbr: survey,
        seasonal: false,
        ...(endYear !== undefined && { endYear }),
      });
      const svc = await seedAndLoad([
        row('ENDED', newest - 2),
        row('BEHIND', newest - 1),
        row('NEWEST', newest),
        row('UNKNOWN'),
      ]);
      expect(await ids(svc, search('currency probe'))).toEqual([
        'BEHIND',
        'NEWEST',
        'UNKNOWN',
        'ENDED',
      ]);
    },
  );

  it('measures currency against each survey separately', async () => {
    // Every EC row ends in 2005, so they are current against EC, not against CU's 2026.
    const row = (seriesId: string, surveyAbbr: string, endYear: number): CatalogSeries => ({
      seriesId,
      title: 'Survey probe',
      surveyAbbr,
      seasonal: false,
      endYear,
    });
    const svc = await seedAndLoad([
      row('CU_OLD', 'CU', 2017),
      row('EC_ROW', 'EC', 2005),
      row('CU_ROW', 'CU', 2026),
    ]);
    expect(await ids(svc, search('survey probe'))).toEqual(['EC_ROW', 'CU_ROW', 'CU_OLD']);
  });

  it.each([
    ['black unemployment rate', 'LNS14000006'],
    ['labor force participation rate women', 'LNS11300002'],
  ])('leads %j within LN with the demographic row (characterization)', async (query, answer) => {
    const svc = await seedAndLoad([
      {
        seriesId: 'LNS14000000',
        title: '(Seas) Unemployment Rate',
        surveyAbbr: 'LN',
        seasonal: true,
      },
      {
        seriesId: 'LNS11300000',
        title: '(Seas) Labor Force Participation Rate',
        surveyAbbr: 'LN',
        seasonal: true,
      },
      {
        seriesId: 'LNS12000000',
        title: '(Seas) Employment Level',
        surveyAbbr: 'LN',
        seasonal: true,
      },
      {
        seriesId: 'LNS14000006',
        title: '(Seas) Unemployment Rate - Black or African American',
        surveyAbbr: 'LN',
        seasonal: true,
      },
      {
        seriesId: 'LNS11300002',
        title: '(Seas) Labor Force Participation Rate - Women',
        surveyAbbr: 'LN',
        seasonal: true,
      },
    ]);
    expect((await ids(svc, search(query, { survey: 'LN' })))[0]).toBe(answer);
  });

  const cpi = (seriesId: string, item: string, area = 'U.S. city average') => ({
    seriesId,
    title: `${item} in ${area}, all urban consumers, ${seriesId[2] === 'S' ? '' : 'not '}seasonally adjusted`,
    surveyAbbr: 'CU',
    seasonal: seriesId[2] === 'S',
    areaName: area,
    itemName: item,
  });
  const ppi = (seriesId: string, item: string) => ({
    seriesId,
    title: `PPI Commodity data for ${item}, ${seriesId[2] === 'S' ? '' : 'not '}seasonally adjusted`,
    surveyAbbr: 'WP',
    seasonal: seriesId[2] === 'S',
    itemName: item,
  });
  /** Real 2026-11-01 rows: the headlines, the core measures, and the "Fiber cores" rows `core` also matches. */
  const CORE: CatalogSeries[] = [
    {
      seriesId: 'PCU32221932221982',
      title:
        'PPI industry data for Other paperboard container manufacturing-Fiber cores and tubes, not seasonally adjusted',
      surveyAbbr: 'PC',
      seasonal: false,
      itemName: 'Fiber cores and tubes',
    },
    {
      seriesId: 'WPU09150732',
      title:
        'PPI Commodity data for Pulp, paper, and allied products-Fiber cores and tubes, not seasonally adjusted',
      surveyAbbr: 'WP',
      seasonal: false,
      itemName: 'Fiber cores and tubes',
    },
    cpi('CUUR0000SA0', 'All items'),
    cpi('CUSR0000SA0', 'All items'),
    cpi('CUUR0100SA0L1E', 'All items less food and energy', 'Northeast'),
    cpi('CUUR0000SA0L1E', 'All items less food and energy'),
    cpi('CUSR0000SA0L1E', 'All items less food and energy'),
    cpi('CUUR0000SA0L12E', 'All items less food, shelter, and energy'),
    ppi('WPUFD4', 'Final demand'),
    ppi('WPUFD49104', 'Final demand less foods and energy'),
    ppi('WPSFD49104', 'Final demand less foods and energy'),
    ppi('WPUFD49116', 'Final demand less foods, energy, and trade services'),
    ppi('WPUFD413', 'Final demand goods less foods and energy'),
  ];
  /** Each survey's national core rows (the leaders), then every core row of it. */
  const CU_CORE = [['CUSR0000SA0L1E', 'CUUR0000SA0L1E'], ['CUUR0100SA0L1E']];
  const WP_CORE = [['WPSFD49104', 'WPUFD49104', 'WPUFD49116'], []];

  it('leads "core inflation" (survey "CU") with its core measure, every other CU row below the core rows', async () => {
    const svc = await seedAndLoad(CORE);
    const result = await ids(svc, search('core inflation', { survey: 'CU', limit: 50 }));
    const [leaders = [], rest = []] = CU_CORE;
    expect(new Set(result.slice(0, leaders.length))).toEqual(new Set(leaders));
    const core = [...leaders, ...rest].map((id) => result.indexOf(id));
    expect(Math.min(...core)).toBeGreaterThanOrEqual(0);
    // The survey filter admits every CU row through the alias (#136); the near-miss item ranks below the core rows.
    expect(result.indexOf('CUUR0000SA0L12E')).toBeGreaterThan(Math.max(...core));
  });

  it.each<[string, string | undefined, string[][]]>([
    ['core inflation', undefined, CU_CORE],
    ['core cpi', undefined, CU_CORE],
    ['CPI core', undefined, CU_CORE],
    ['core ppi', undefined, WP_CORE],
    ['core producer prices', undefined, WP_CORE],
  ])(
    'leads %j (survey %j) with its core measure',
    async (query, survey, [leaders = [], rest = []]) => {
      const svc = await seedAndLoad(CORE);
      const result = await ids(svc, search(query, { ...(survey && { survey }), limit: 50 }));
      expect(new Set(result.slice(0, leaders.length))).toEqual(new Set(leaders));
      // Every core row of the survey joins; a near-miss item ("less food, shelter, and energy") never does.
      expect(result).toEqual(expect.arrayContaining(rest));
      expect(result).not.toContain('CUUR0000SA0L12E');
    },
  );

  it('keeps the survey, seasonal, and area filters on the core rows', async () => {
    const svc = await seedAndLoad(CORE);
    expect(
      await ids(svc, { ...search('core inflation'), seasonal_adjustment: false }),
    ).not.toContain('CUSR0000SA0L1E');
    expect(await ids(svc, search('core inflation', { area: 'Northeast' }))).toEqual([
      'CUUR0100SA0L1E',
    ]);
    expect(
      (await ids(svc, search('core inflation', { survey: 'WP' }))).some((id) =>
        id.startsWith('CU'),
      ),
    ).toBe(false);
  });

  it.each(['core', 'cores ppi'])(
    'leaves %j to its own words: no alias, or no whole word "core" (characterization)',
    async (query) => {
      const svc = await seedAndLoad(CORE);
      const result = await ids(svc, search(query, { limit: 50 }));
      expect(new Set(result.slice(0, 2))).toEqual(new Set(['PCU32221932221982', 'WPU09150732']));
      if (query === 'core') expect(result).toHaveLength(2);
    },
  );
});

describe('BlsCatalogService.search — survey aggregates lead their breakdowns (#128, #132)', () => {
  const ids = async (svc: BlsCatalogService, input: Parameters<BlsCatalogService['search']>[0]) =>
    (await svc.search(input)).series.map((s) => s.seriesId);
  /** A current row; the third SeriesID character is the seasonal flag in every survey here. */
  const row = (
    seriesId: string,
    surveyAbbr: string,
    title: string,
    areaName: string,
    itemName?: string,
    frequency?: string,
  ): CatalogSeries => ({
    seriesId,
    title,
    surveyAbbr,
    seasonal: seriesId[2] === 'S',
    areaName,
    ...(itemName && { itemName }),
    ...(frequency && { frequency }),
    endYear: 2026,
  });
  const US = 'United States (National)';
  const cm = (seriesId: string, title: string, item = 'Total compensation') =>
    row(seriesId, 'CM', title, US, item);
  const ci = (seriesId: string, title: string, item = 'Total compensation') =>
    row(seriesId, 'CI', title, US, item);

  /** Real 0.7.1 rows. Every row ties the totals on score; the percent rows lead on bm25. */
  const ECEC: CatalogSeries[] = [
    cm(
      'CMU1010000000000P',
      'Total compensation as a percent of total compensation for civilian workers',
    ),
    cm(
      'CMU2010000000000P',
      'Total compensation as a percent of total compensation for private industry workers',
    ),
    cm(
      'CMU1270000000000P',
      "Workers' compensation as a percent of total compensation for civilian workers",
      "Workers' compensation",
    ),
    cm('CMU1010000000000D', 'Total compensation cost per hour worked for civilian workers'),
  ];

  it.each(['ecec total compensation', 'compensation'])(
    'leads %j with the civilian total compensation cost per hour, over its percent rows',
    async (query) => {
      const svc = await seedAndLoad(ECEC);
      expect((await ids(svc, search(query)))[0]).toBe('CMU1010000000000D');
      expect(await ids(svc, search(query, { limit: 1 }))).toEqual(['CMU1010000000000D']);
    },
  );

  /**
   * Real 0.7.1 CM and CI rows. The percentile rows say "costs" and the totals
   * "cost", which a "costs" query also matches as its singular (#137).
   */
  const PRIVATE: CatalogSeries[] = [
    cm(
      'CMU2010000000000N',
      'Total compensation costs per hour worked at 90th percentile for private industry workers, current dollar',
    ),
    cm(
      'CMU2010000000000P',
      'Total compensation as a percent of total compensation for private industry workers',
    ),
    ci(
      'CIS2012300000000I',
      'Total compensation for private industry workers in the construction industry, current dollar index',
    ),
    ci(
      'CIS2013000000000I',
      'Total compensation for private industry workers in the manufacturing industry, current dollar index',
    ),
    cm('CMU2010000000000D', 'Total compensation cost per hour worked for private industry workers'),
    ci(
      'CIS2010000000000I',
      'Total compensation for all private industry workers, current dollar index',
    ),
    cm(
      'CMU1010000000000N',
      'Total compensation costs per hour worked at 90th percentile for civilian workers, current dollar',
    ),
    ci(
      'CIS1013000000000I',
      'Total compensation for civilian workers in the manufacturing industry, current dollar index',
    ),
    ci('CIS1010000000000I', 'Total compensation for all civilian workers, current dollar index'),
    ci(
      'CIS1020000000000I',
      'Wages and salaries for all civilian workers, current dollar index',
      'Wages and salaries',
    ),
  ];

  it('ranks the CM and CI totals above the equal-score industry breakdowns', async () => {
    const svc = await seedAndLoad(PRIVATE);
    const result = await ids(
      svc,
      search('employer costs total compensation private industry', { limit: 50 }),
    );
    // The private total ties its 90th-percentile row once "costs" matches "cost", and leads it as the aggregate (#137).
    expect(result[0]).toBe('CMU2010000000000D');
    const lastTotal = Math.max(
      result.indexOf('CMU2010000000000D'),
      result.indexOf('CIS2010000000000I'),
    );
    for (const breakdown of ['CIS2012300000000I', 'CIS2013000000000I', 'CMU2010000000000P']) {
      expect(result.indexOf(breakdown)).toBeGreaterThan(lastTotal);
    }
  });

  it.each([
    ['employer cost total compensation private industry', 'CMU2010000000000D'],
    ['employment cost index wages and salaries', 'CIS1020000000000I'],
    // A named breakdown outscores the total it breaks down.
    ['employer costs total compensation 90th percentile', 'CMU1010000000000N'],
    ['employment cost index manufacturing', 'CIS1013000000000I'],
  ])('keeps %j led by %s (characterization)', async (query, leader) => {
    const svc = await seedAndLoad(PRIVATE);
    expect((await ids(svc, search(query)))[0]).toBe(leader);
  });

  const bd = (seriesId: string, title: string, item: string, frequency = 'Quarterly') =>
    row(seriesId, 'BD', title, 'U.S. totals', item, frequency);
  /**
   * 1,001 national industry rows titled only "Gross job gains" (or losses), as
   * 1,310 real rows are: they outrank the totals' longer titles on bm25 and fill
   * the 1,000-row candidate pool ahead of them.
   */
  const breakdowns = (dataClass: string, label: string) =>
    Array.from({ length: 1001 }, (_, i) =>
      bd(`BDS0000000000${300000 + i}1100${dataClass}LQ5`, label, `Industry ${i}`),
    );
  const TOTALS = {
    gains: [
      bd(
        'BDS0000000000000000110001LQ5',
        'Quarterly gross job gains for the total private sector in the U.S. (rounded to the nearest thousands)',
        'Total private',
      ),
      bd(
        'BDU0000000000000000110001LQ5',
        'Quarterly gross job gains for the total private sector in the U.S. (rounded to the nearest thousands)',
        'Total private',
      ),
      bd('BDU0000000000000000110001LA5', 'Gross job gains', 'Total private', 'Annual'),
    ],
    losses: [
      ['BDS0000000000000000110004LQ5', 'Quarterly'],
      ['BDU0000000000000000110004LQ5', 'Quarterly'],
      ['BDU0000000000000000110004LA5', 'Annual'],
    ].map(([id = '', frequency]) =>
      bd(
        id,
        'Gross job losses for the total private sector in the U.S. (rounded to the nearest thousands)',
        'Total private',
        frequency,
      ),
    ),
  };

  it.each<[string, '01' | '04', keyof typeof TOTALS]>([
    ['gross job gains', '01', 'gains'],
    ['gross job losses', '04', 'losses'],
  ])(
    'admits and leads %j with the total-private rows past 1,001 tied industry rows',
    async (query, dataClass, key) => {
      const label = query.charAt(0).toUpperCase() + query.slice(1);
      const totals = TOTALS[key].map((s) => s.seriesId);
      const svc = await seedAndLoad([...breakdowns(dataClass, label), ...TOTALS[key]]);
      const result = await svc.search(search(query, { limit: totals.length }));
      expect(new Set(result.series.map((s) => s.seriesId))).toEqual(new Set(totals));
      expect(result.capped).toBe(true);
      const first = result.series[0]!.seriesId;
      expect(await ids(svc, search(query, { limit: 1 }))).toEqual([first]);
      expect(await ids(svc, search(query, { limit: 2 }))).toEqual(
        result.series.slice(0, 2).map((s) => s.seriesId),
      );
    },
  );

  it('admits the area’s own totals first under an explicit area, where no national key applies', async () => {
    // Real Texas rows share the breakdowns' title; the totals' two-word item loses on bm25.
    const texas = (seriesId: string, item: string, frequency = 'Quarterly') =>
      row(seriesId, 'BD', 'Gross job gains', 'Texas', item, frequency);
    const totals = [
      texas('BDS0000048000000000110001LQ5', 'Total private'),
      texas('BDU0000048000000000110001LQ5', 'Total private'),
      texas('BDU0000048000000000110001LA5', 'Total private', 'Annual'),
    ];
    const svc = await seedAndLoad([
      ...Array.from({ length: 1001 }, (_, i) =>
        texas(`BDS0000048000${300000 + i}110001LQ5`, `Industry${i}`),
      ),
      ...totals,
    ]);
    const result = await ids(svc, search('gross job gains', { area: 'Texas', limit: 3 }));
    expect(new Set(result)).toEqual(new Set(totals.map((s) => s.seriesId)));
  });

  it('keeps a named industry ahead of the totals (characterization)', async () => {
    const svc = await seedAndLoad([
      ...TOTALS.gains,
      bd(
        'BDS0000000000100030110001LQ5',
        'Gross job gains for the manufacturing sector in the U.S. (rounded to the nearest thousands)',
        'Manufacturing',
      ),
    ]);
    expect((await ids(svc, search('gross job gains manufacturing')))[0]).toBe(
      'BDS0000000000100030110001LQ5',
    );
  });

  /** 1,000 JOLTS aggregates, national (`Total US`) or one per state, matching "nonfarm". */
  const joltsAggregates = (national: boolean) =>
    Array.from({ length: 1000 }, (_, i) => {
      const area = national ? 'Total US' : `State ${i}`;
      return row(
        `JTS000000${String(i).padStart(7, '0')}00HIL`,
        'JT',
        `JOLTS - Hires - Total nonfarm - ${area} - All size classes - Level - In Thousands`,
        area,
      );
    });

  it('admits aggregates first only among rows matching every word', async () => {
    /**
     * The aggregates match "nonfarm" alone. Admitted ahead of the partial
     * matches, they would fill the pool and push out the productivity rows.
     */
    const mp = (seriesId: string, measure: string) => ({
      seriesId,
      title: `${measure} for Private Nonfarm Business Sector (NAICS 113-81), Indexes = 100.000`,
      surveyAbbr: 'MP',
      seasonal: false,
      itemName: 'Private Nonfarm Business Sector (NAICS XG)',
      endYear: 2025,
    });
    const svc = await seedAndLoad([
      ...joltsAggregates(true),
      mp('MPU4910062', 'Labor productivity'),
      mp('MPU4910012', 'Total factor productivity'),
    ]);
    const result = await ids(svc, search('productivity growth nonfarm business'));
    expect(new Set(result.slice(0, 2))).toEqual(new Set(['MPU4910062', 'MPU4910012']));
  });

  it('admits a state aggregate on bm25, behind the national rows the rescore ranks above it', async () => {
    // Real CE rows; the "nonfarm" alias names CE, so they outscore every JOLTS row.
    const ce = (seriesId: string, title: string) => ({
      seriesId,
      title,
      surveyAbbr: 'CE',
      seasonal: seriesId[2] === 'S',
      itemName: 'Total nonfarm',
      endYear: 2026,
    });
    const svc = await seedAndLoad([
      ...joltsAggregates(false),
      ce('CES0000000010', 'Women employees, thousands, total nonfarm, seasonally adjusted'),
      ce('CEU0000000001', 'All employees, thousands, total nonfarm, not seasonally adjusted'),
    ]);
    const result = await ids(svc, search('nonfarm'));
    expect(new Set(result.slice(0, 2))).toEqual(new Set(['CES0000000010', 'CEU0000000001']));
  });

  const CONSUMERS: Record<string, string> = {
    CU: 'all urban consumers',
    CW: 'urban wage earners and clerical workers',
    SU: 'all urban consumers, chained',
  };
  /** A CU, CW, or SU row as its survey titles it, national (area `0000`) or Seattle (`S49D`). */
  const cpi = (seriesId: string, item: string, frequency?: string) => {
    const survey = seriesId.slice(0, 2);
    const [area, place] =
      seriesId.slice(4, 8) === '0000'
        ? ['U.S. city average', 'U.S. city average']
        : ['Seattle-Tacoma-Bellevue WA', 'Seattle-Tacoma-Bellevue, WA'];
    const adjusted = seriesId[2] === 'S' ? 'seasonally adjusted' : 'not seasonally adjusted';
    const title = `${item} in ${place}, ${CONSUMERS[survey]}, ${adjusted}`;
    return row(seriesId, survey, title, area, item, frequency);
  };
  /** Real 0.7.1 Seattle CU rows: every one ties the All items rows for a Seattle CPI query. */
  const CPI: CatalogSeries[] = [
    cpi('CUURS49DSA0E', 'Energy'),
    cpi('CUURS49DSAA', 'Apparel'),
    cpi('CUURS49DSAC', 'Commodities'),
    cpi('CUURS49DSAD', 'Durables'),
    cpi('CUURS49DSAF1', 'Food'),
    cpi('CUURS49DSA0L1E', 'All items less food and energy'),
    cpi('CUURS49DSA0', 'All items'),
    cpi('CUUSS49DSA0', 'All items', 'Semi-Annual'),
    cpi('CUUR0000SA0', 'All items'),
    cpi('CUSR0000SA0', 'All items'),
  ];
  const SEATTLE_ALL_ITEMS = new Set(['CUURS49DSA0', 'CUUSS49DSA0']);

  it.each(['seattle cpi', 'seattle inflation', 'seattle consumer price index'])(
    'leads %j with the Seattle All items rows, ahead of the area’s item indexes',
    async (query) => {
      const svc = await seedAndLoad(CPI);
      const result = await ids(svc, search(query));
      expect(new Set(result.slice(0, 2))).toEqual(SEATTLE_ALL_ITEMS);
      expect(await ids(svc, search(query, { limit: 1 }))).toEqual([result[0]]);
      expect(await ids(svc, search(query, { limit: 2 }))).toEqual(result.slice(0, 2));
    },
  );

  it.each([
    ['seattle cpi energy', undefined, 'CUURS49DSA0E'],
    ['seattle cpi food', undefined, 'CUURS49DSAF1'],
    ['all items', 'Seattle', 'CUURS49DSA0'],
  ])(
    'keeps %j (area %j) led by %s: a named item, or the All items row under an area (characterization)',
    async (query, area, leader) => {
      const svc = await seedAndLoad(CPI);
      expect((await ids(svc, search(query, area ? { area } : {})))[0]).toBe(leader);
    },
  );

  it.each(['cpi', 'inflation'])(
    'keeps the national CPI-U All items headlines first for %j',
    async (query) => {
      const svc = await seedAndLoad(CPI);
      expect(new Set((await ids(svc, search(query))).slice(0, 2))).toEqual(
        new Set(['CUUR0000SA0', 'CUSR0000SA0']),
      );
    },
  );

  it('leads a CW Seattle query with its All items rows', async () => {
    const svc = await seedAndLoad([
      cpi('CWURS49DSA0E', 'Energy'),
      cpi('CWURS49DSAA', 'Apparel'),
      cpi('CWURS49DSA0', 'All items'),
      cpi('CWUSS49DSA0', 'All items', 'Semi-Annual'),
    ]);
    const result = await ids(svc, search('seattle', { survey: 'CW' }));
    expect(new Set(result.slice(0, 2))).toEqual(new Set(['CWURS49DSA0', 'CWUSS49DSA0']));
  });

  it('leads the chained CPI with its All items row', async () => {
    const svc = await seedAndLoad([
      cpi('SUUR0000SA0E', 'Energy'),
      cpi('SUUR0000SAF1', 'Food'),
      cpi('SUUR0000SAA', 'Apparel'),
      cpi('SUUR0000SA0L1E', 'All items less food and energy'),
      cpi('SUUR0000SA0', 'All items'),
    ]);
    expect((await ids(svc, search('chained', { survey: 'SU' })))[0]).toBe('SUUR0000SA0');
  });

  it('ranks a national breakdown above an area’s aggregate at equal score: the national key comes first', async () => {
    const seattle = cpi('CUURS49DSA0', 'All items');
    const food = cpi('CUUR0000SAF1', 'Food');
    for (const order of [
      [seattle, food],
      [food, seattle],
    ]) {
      const svc = await seedAndLoad(order);
      expect(await ids(svc, search('urban consumers'))).toEqual(['CUUR0000SAF1', 'CUURS49DSA0']);
    }
  });

  /** An SM All Employees row as its survey titles it. */
  const sm = (seriesId: string, industry: string, area: string) =>
    row(
      seriesId,
      'SM',
      `SAE - State and Area Employment, Hours, and Earnings - All Employees, In Thousands - ${industry} - ${area}`,
      area,
      industry,
    );
  /**
   * Real 0.8.0 rows. No SM title says "jobs"; the IP row does, and the CE rows
   * answer to the "jobs" alias. Each area's construction row seeds before its
   * total nonfarm, so candidate order alone would lead with it.
   */
  const JOBS: CatalogSeries[] = [
    sm('SMS06000002000000001', 'Construction', 'California'),
    sm('SMS06000004200000001', 'Retail Trade', 'California'),
    sm('SMS06000000000000001', 'Total Nonfarm', 'California'),
    sm('SMS53426602000000001', 'Construction', 'Seattle-Tacoma-Bellevue, WA'),
    sm('SMS53426600000000001', 'Total Nonfarm', 'Seattle-Tacoma-Bellevue, WA'),
    {
      seriesId: 'IPUZN______W200060000',
      title: 'Annual employment (thousands of jobs) for private nonfarm, California',
      surveyAbbr: 'IP',
      seasonal: false,
      areaName: 'California',
      itemName: 'Employment (Thousands of jobs)',
      endYear: 2025,
    },
    {
      seriesId: 'CES4200000001',
      title: 'All employees, thousands, retail trade, seasonally adjusted',
      surveyAbbr: 'CE',
      seasonal: true,
      itemName: 'Retail trade',
      endYear: 2026,
    },
    {
      seriesId: 'CES0000000001',
      title: 'All employees, thousands, total nonfarm, seasonally adjusted',
      surveyAbbr: 'CE',
      seasonal: true,
      itemName: 'Total nonfarm',
      endYear: 2026,
    },
  ];

  it.each([
    ['california jobs', 'SMS06000000000000001'],
    ['nonfarm payrolls california', 'SMS06000000000000001'],
    ['seattle jobs', 'SMS53426600000000001'],
    ['retail jobs california', 'SMS06000004200000001'],
  ])(
    'leads %j with the place’s SM row, its total nonfarm over the industries it ties (#139)',
    async (query, leader) => {
      const svc = await seedAndLoad(JOBS);
      expect((await ids(svc, search(query)))[0]).toBe(leader);
    },
  );

  it.each([
    ['jobs', 'CES0000000001'],
    ['nonfarm payrolls', 'CES0000000001'],
    ['retail jobs', 'CES4200000001'],
  ])(
    'keeps the national CE row first for %j, which names no place (characterization)',
    async (query, leader) => {
      const svc = await seedAndLoad(JOBS);
      expect((await ids(svc, search(query)))[0]).toBe(leader);
    },
  );

  /** An SM row as its survey titles it, for one of SM's data types. */
  const SM_DATA_TYPES: Record<string, string> = {
    '01': 'All Employees, In Thousands',
    '02': 'Average Weekly Hours of All Employees',
    '03': 'Average Hourly Earnings of All Employees, In Dollars',
    '11': 'Average Weekly Earnings of All Employees, In Dollars',
  };
  const smOf = (seriesId: string, industry: string, area: string) =>
    row(
      seriesId,
      'SM',
      `SAE - State and Area Employment, Hours, and Earnings - ${SM_DATA_TYPES[seriesId.slice(-2)]} - ${industry} - ${area}`,
      area,
      industry,
    );
  /**
   * Real 0.8.0 rows in SeriesID order, as a harvest writes them. Every title
   * says "Hours, and Earnings", so a one-word hours or earnings query ties an
   * area's rows; SM publishes hours and earnings for Total Private (industry
   * `05000000`), not Total Nonfarm. Total Private employment (data type 01) is
   * no aggregate. The IP row says "hours" in its item too, and outscores them.
   */
  const SEATTLE = 'Seattle-Tacoma-Bellevue, WA';
  const HOURS_EARNINGS: CatalogSeries[] = [
    smOf('SMS06000000000000001', 'Total Nonfarm', 'California'),
    smOf('SMS06000000500000001', 'Total Private', 'California'),
    smOf('SMS06000002000000001', 'Construction', 'California'),
    smOf('SMS39000000000000001', 'Total Nonfarm', 'Ohio'),
    smOf('SMS48000000000000001', 'Total Nonfarm', 'Texas'),
    smOf('SMS48000002000000001', 'Construction', 'Texas'),
    smOf('SMS53426600000000001', 'Total Nonfarm', SEATTLE),
    smOf('SMU06000000000000001', 'Total Nonfarm', 'California'),
    smOf('SMU06000000500000001', 'Total Private', 'California'),
    smOf('SMU06000000500000002', 'Total Private', 'California'),
    smOf('SMU06000000500000003', 'Total Private', 'California'),
    smOf('SMU06000000500000011', 'Total Private', 'California'),
    smOf('SMU06000002000000002', 'Construction', 'California'),
    smOf('SMU06000002000000003', 'Construction', 'California'),
    smOf('SMU06000002000000011', 'Construction', 'California'),
    smOf('SMU39000000000000001', 'Total Nonfarm', 'Ohio'),
    smOf('SMU39000000500000001', 'Total Private', 'Ohio'),
    smOf('SMU39000000500000002', 'Total Private', 'Ohio'),
    smOf('SMU39000002000000002', 'Construction', 'Ohio'),
    smOf('SMU48000000000000001', 'Total Nonfarm', 'Texas'),
    smOf('SMU48000000500000003', 'Total Private', 'Texas'),
    smOf('SMU48000002000000003', 'Construction', 'Texas'),
    smOf('SMU53426600000000001', 'Total Nonfarm', SEATTLE),
    smOf('SMU53426600500000001', 'Total Private', SEATTLE),
    smOf('SMU53426600500000002', 'Total Private', SEATTLE),
    smOf('SMU53426600500000003', 'Total Private', SEATTLE),
    smOf('SMU53426600500000011', 'Total Private', SEATTLE),
    smOf('SMU53426600600000001', 'Goods Producing', SEATTLE),
    smOf('SMU53426603000000001', 'Manufacturing', SEATTLE),
    smOf('SMU53426604200000001', 'Retail Trade', SEATTLE),
    {
      seriesId: 'IPUZN______L200390000',
      title: 'Annual hours worked (millions of hours) for private nonfarm, Ohio',
      surveyAbbr: 'IP',
      seasonal: false,
      areaName: 'Ohio',
      itemName: 'Hours worked (Millions of hours)',
      endYear: 2025,
    },
  ];
  /** State (4–5) and area (6–10), then industry and data type. */
  const TOTAL_NONFARM = /^SM[SU]\d{7}0{8}01$/;
  const TOTAL_PRIVATE_HOURS_EARNINGS = /^SM[SU]\d{7}05000000(02|03|11)$/;
  /** The SM rows of a result, in order. */
  const smIds = (result: string[]) => result.filter((id) => id.startsWith('SM'));

  it.each<[string, { survey?: string; area: string }, string[]]>([
    // Both earnings totals say "Earnings" twice; the weekly hours total says it once, as total nonfarm does.
    ['earnings', { area: 'CA' }, ['SMU06000000500000003', 'SMU06000000500000011']],
    ['earnings', { survey: 'SM', area: 'TX' }, ['SMU48000000500000003']],
    ['hours', { area: 'OH' }, ['SMU39000000500000002']],
    ['hours', { survey: 'SM', area: 'OH' }, ['SMU39000000500000002']],
  ])(
    'leads the SM rows of a bare %j (%j) with the area’s Total Private hours or earnings, over its total nonfarm employment (#145)',
    async (query, filter, leaders) => {
      const svc = await seedAndLoad(HOURS_EARNINGS);
      const sm = smIds(await ids(svc, search(query, { ...filter, limit: 50 })));
      expect(new Set(sm.slice(0, leaders.length))).toEqual(new Set(leaders));
      expect(sm.some((id) => TOTAL_NONFARM.test(id))).toBe(true);
    },
  );

  it('keeps the IP hours row, which matches "hours" in its item too, above the SM rows (characterization)', async () => {
    const svc = await seedAndLoad(HOURS_EARNINGS);
    expect((await ids(svc, search('hours', { area: 'OH' })))[0]).toBe('IPUZN______L200390000');
  });

  it.each<[string, string, string?]>([
    ['average hourly earnings california', 'SMU06000000500000003'],
    ['average weekly hours ohio', 'SMU39000000500000002'],
    ['average hourly earnings', 'SMU06000000500000003', 'CA'],
  ])(
    'leads %j with the Total Private row over the industries it ties (#145)',
    async (query, leader, area) => {
      const svc = await seedAndLoad(HOURS_EARNINGS);
      expect((await ids(svc, search(query, area ? { area } : {})))[0]).toBe(leader);
    },
  );

  it.each<[string, { survey?: string; area?: string }, string]>([
    ['jobs', { area: 'CA' }, 'SMS06000000000000001'],
    ['nonfarm payrolls', { area: 'TX' }, 'SMS48000000000000001'],
    ['employment', { area: 'CA' }, 'SMS06000000000000001'],
    ['jobs', { survey: 'SM', area: 'OH' }, 'SMS39000000000000001'],
    ['california jobs', {}, 'SMS06000000000000001'],
  ])(
    'keeps %j (%j) led by total nonfarm employment, its hours and earnings totals behind it (#139, #145)',
    async (query, filter, leader) => {
      const svc = await seedAndLoad(HOURS_EARNINGS);
      const result = await ids(svc, search(query, { ...filter, limit: 50 }));
      expect(smIds(result)[0]).toBe(leader);
      // Every Total Private hours or earnings row the query reaches ranks behind the area's total nonfarm.
      const totals = result.filter((id) => TOTAL_PRIVATE_HOURS_EARNINGS.test(id));
      expect(totals.length).toBeGreaterThan(0);
      for (const id of totals) {
        expect(result.indexOf(id)).toBeGreaterThan(result.indexOf(leader));
      }
    },
  );

  it('leads `total private` (area CA) with Total Private employment: no hours or earnings word lifts its hours and earnings (#145)', async () => {
    const svc = await seedAndLoad(HOURS_EARNINGS);
    expect((await ids(svc, search('total private', { area: 'CA' }))).slice(0, 2)).toEqual([
      'SMS06000000500000001',
      'SMU06000000500000001',
    ]);
  });

  it.each([
    ['california jobs', 'SMS06000000000000001'],
    ['seattle jobs', 'SMS53426600000000001'],
    ['nonfarm payrolls california', 'SMS06000000000000001'],
  ])(
    'leads %j with %s and keeps the hours and earnings totals out of its top 5 (#139, #145)',
    async (query, leader) => {
      const svc = await seedAndLoad(HOURS_EARNINGS);
      const top = await ids(svc, search(query, { limit: 5 }));
      expect(top).toHaveLength(5);
      expect(top[0]).toBe(leader);
      expect(top.filter((id) => TOTAL_PRIVATE_HOURS_EARNINGS.test(id))).toEqual([]);
    },
  );

  it('ranks a Total Private hours or earnings row as a breakdown for a query naming neither (#145)', async () => {
    // Every Texas title says "Employees"; the construction row's shorter title leads in candidate order.
    const svc = await seedAndLoad(HOURS_EARNINGS);
    const result = await ids(svc, search('employees', { area: 'TX', limit: 50 }));
    expect(smIds(result).slice(0, 2)).toEqual(['SMS48000000000000001', 'SMU48000000000000001']);
    expect(result.indexOf('SMU48000002000000003')).toBeGreaterThan(-1);
    expect(result.indexOf('SMU48000002000000003')).toBeLessThan(
      result.indexOf('SMU48000000500000003'),
    );
  });

  it('lifts the weekly earnings total over total nonfarm for `hourly earnings` (area Seattle) (#145)', async () => {
    const svc = await seedAndLoad(HOURS_EARNINGS);
    const sm = smIds(await ids(svc, search('hourly earnings', { area: 'Seattle', limit: 50 })));
    expect(sm[0]).toBe('SMU53426600500000003');
    expect(sm.indexOf('SMU53426600500000011')).toBeGreaterThan(-1);
    expect(sm.indexOf('SMU53426600500000011')).toBeLessThan(sm.indexOf('SMS53426600000000001'));
  });

  /** The SM hours and earnings aggregate patterns, which a query names by a word starting "hour" or "earning". */
  const HOURS_EARNINGS_PATTERNS = ['02', '03', '07', '08', '11', '30'].map(
    (type) => `SM????????05000000${type}`,
  );

  it.each<[string, { survey?: string; area?: string }, boolean]>([
    ['unemployment rate', { area: 'CA' }, false],
    ['employees', { area: 'TX' }, false],
    ['jobs', { area: 'CA' }, false],
    ['total private', { area: 'CA' }, false],
    // A word containing "hours" or starting "earn" without "earning" names neither.
    ['workhours earn', { area: 'CA' }, false],
    ['earnings', { area: 'CA' }, true],
    ['EARNINGS', { area: 'CA' }, true],
    ['hourly', { area: 'Seattle' }, true],
    ['hours', { survey: 'SM', area: 'OH' }, true],
    ['average weekly hours ohio', {}, true],
  ])(
    'binds total nonfarm, and the hours and earnings totals only for a word starting "hour" or "earning": %j (%j) → %s (#145)',
    async (query, filter, named) => {
      const svc = await seedAndLoad(HOURS_EARNINGS);
      const { statements } = await preparedStatements(svc);
      await svc.search(search(query, filter));
      const params = statements.flatMap(({ all }) => all.mock.calls.flat());
      expect(params).toContain('SM????????0000000001');
      expect(HOURS_EARNINGS_PATTERNS.filter((p) => params.includes(p))).toEqual(
        named ? HOURS_EARNINGS_PATTERNS : [],
      );
    },
  );

  /**
   * The area's total nonfarm, 1,001 industries' hourly earnings, then its Total
   * Private hourly earnings, seeded last. Each industry's one-word name gives
   * it a shorter title, so bm25 fills the 1,000-row pool with them ahead of
   * the Total Private row: only admission as an aggregate brings it in.
   */
  const pastTheBound = () => [
    smOf('SMU06000000000000001', 'Total Nonfarm', 'California'),
    ...Array.from({ length: 1001 }, (_, i) =>
      smOf(`SMU0600000${10_000_000 + i}03`, `Industry${i}`, 'California'),
    ),
    smOf('SMU06000000500000003', 'Total Private', 'California'),
  ];

  it('admits an area’s Total Private earnings past 1,001 tied industry earnings rows, and leads with it (#145)', async () => {
    // The rescore's aggregate key then lifts it over total nonfarm, which says "Earnings" once.
    const svc = await seedAndLoad(pastTheBound());
    const result = await svc.search(search('earnings', { area: 'California', limit: 3 }));
    expect(result.capped).toBe(true);
    expect(result.series.map((s) => s.seriesId).slice(0, 2)).toEqual([
      'SMU06000000500000003',
      'SMU06000000000000001',
    ]);
  });

  it('leaves the Total Private earnings past the bound for a query naming no hours or earnings (#145)', async () => {
    // Every title says "Employees"; admitted as a breakdown, the Total Private row loses the pool to the industries.
    const svc = await seedAndLoad(pastTheBound());
    const result = await svc.search(search('employees', { area: 'California', limit: 2000 }));
    expect(result.capped).toBe(true);
    const found = result.series.map((s) => s.seriesId);
    expect(found[0]).toBe('SMU06000000000000001');
    expect(found).not.toContain('SMU06000000500000003');
  });
});

describe('BlsCatalogService.search — rows matching more of the query words lead (#131)', () => {
  const ids = async (svc: BlsCatalogService, input: Parameters<BlsCatalogService['search']>[0]) =>
    (await svc.search(input)).series.map((s) => s.seriesId);
  /** Real 0.7.1 rows. Of the nurses query, the CE headline matches only "wage", through the CE alias. */
  const CES_HEADLINE: CatalogSeries = {
    seriesId: 'CES0000000001',
    title: 'All employees, thousands, total nonfarm, seasonally adjusted',
    surveyAbbr: 'CE',
    seasonal: true,
    itemName: 'Total nonfarm',
    endYear: 2026,
  };
  const le = (seriesId: string, suffix = ''): CatalogSeries => ({
    seriesId,
    title: `(unadj)- Employed full time, Wage and salary workers, Registered nurses${suffix}`,
    surveyAbbr: 'LE',
    seasonal: false,
    areaName: 'U.S. Total',
    endYear: 2025,
  });
  /**
   * Of the five words, each LE row matches three, the CE hourly row two (one
   * through the alias), and the headline one (through the alias). On score the
   * CE rows lead: the alias boost, and the headline boost on top.
   */
  const NURSES: CatalogSeries[] = [
    le('LEU0254594700', ', Men'),
    {
      seriesId: 'CES0500000003',
      title: 'Average hourly earnings of all employees, total private, seasonally adjusted',
      surveyAbbr: 'CE',
      seasonal: true,
      itemName: 'Total private',
      endYear: 2026,
    },
    CES_HEADLINE,
    le('LEU0254487900'),
  ];
  const NURSES_QUERY = 'registered nurses hourly mean wage';
  const NURSES_ORDER = ['LEU0254487900', 'LEU0254594700', 'CES0500000003', 'CES0000000001'];

  it('ranks rows by how many query words they match, ahead of score', async () => {
    const svc = await seedAndLoad(NURSES);
    expect(await ids(svc, search(NURSES_QUERY))).toEqual(NURSES_ORDER);
  });

  it.each([1, 2, 3])('keeps that order in the first %i rows', async (limit) => {
    const svc = await seedAndLoad(NURSES);
    expect(await ids(svc, search(NURSES_QUERY, { limit }))).toEqual(NURSES_ORDER.slice(0, limit));
    expect(await ids(svc, search(NURSES_QUERY, { limit: 1, offset: limit }))).toEqual(
      NURSES_ORDER.slice(limit, limit + 1),
    );
  });

  const mp = (seriesId: string, measure: string): CatalogSeries => ({
    seriesId,
    title: `${measure} for Private Nonfarm Business Sector (NAICS 113-81), Indexes = 100.000`,
    surveyAbbr: 'MP',
    seasonal: false,
    itemName: 'Private Nonfarm Business Sector (NAICS XG)',
    endYear: 2025,
  });

  it('leads "productivity growth nonfarm business" with the MP rows over the CE headline', async () => {
    // Each MP row matches three of the four words; the headline matches only "nonfarm", and outscores them.
    const svc = await seedAndLoad([
      CES_HEADLINE,
      mp('MPU4910062', 'Labor productivity'),
      mp('MPU4910012', 'Total factor productivity'),
    ]);
    const query = 'productivity growth nonfarm business';
    const result = await ids(svc, search(query));
    expect(new Set(result.slice(0, 2))).toEqual(new Set(['MPU4910062', 'MPU4910012']));
    expect(result[2]).toBe('CES0000000001');
    expect(await ids(svc, search(query, { limit: 1 }))).toEqual([result[0]]);
    expect(await ids(svc, search(query, { limit: 2 }))).toEqual(result.slice(0, 2));
  });

  it('ranks the partial matches below an all-word place row by their word count', async () => {
    // The LN headline matches two of the five words and outscores the LA level row, which matches four.
    const svc = await seedAndLoad([
      {
        seriesId: 'LNS14000000',
        title: '(Seas) Unemployment Rate',
        surveyAbbr: 'LN',
        seasonal: true,
        frequency: 'Monthly',
      },
      {
        seriesId: 'LAUCN190130000000004',
        title: 'Unemployment: Black Hawk County, IA (U)',
        surveyAbbr: 'LA',
        seasonal: false,
        areaName: 'Black Hawk County, IA',
      },
      {
        seriesId: 'LAUCN190130000000003',
        title: 'Unemployment Rate: Black Hawk County, IA (U)',
        surveyAbbr: 'LA',
        seasonal: false,
        areaName: 'Black Hawk County, IA',
      },
    ]);
    expect(await ids(svc, search('black hawk county unemployment rate'))).toEqual([
      'LAUCN190130000000003',
      'LAUCN190130000000004',
      'LNS14000000',
    ]);
  });

  it('keeps a headline that ties on word count first on its score, its alias word counted (characterization)', async () => {
    // Both rows match one of the two words: the headline "inflation" through the CU alias, the LN row "japan".
    const svc = await seedAndLoad([
      {
        seriesId: 'LNU01392160',
        title: '(unadj) Labor force participation rate - Japanese',
        surveyAbbr: 'LN',
        seasonal: false,
        frequency: 'Monthly',
      },
      {
        seriesId: 'CUUR0000SA0',
        title: 'All items in U.S. city average, all urban consumers, not seasonally adjusted',
        surveyAbbr: 'CU',
        seasonal: false,
        areaName: 'U.S. city average',
        itemName: 'All items',
        frequency: 'Monthly',
      },
    ]);
    expect(await ids(svc, search('inflation in japan'))).toEqual(['CUUR0000SA0', 'LNU01392160']);
  });
});

describe('BlsCatalogService.load racing shutdown', () => {
  it('finishes a first load that a shutdown interrupts without a closed-handle error', async () => {
    const dbPath = join(tmpDir, 'race.db');
    const store = createCatalogStore(dbPath);
    await store.applyBatch(FIXTURES.map(toMirrorRow), []);
    await storeOewsTables(store); // a complete index with its tables: nothing is due
    await store.writeState({
      status: 'complete',
      completedAt: new Date().toISOString(),
      checkpoint: catalogSurveyList(false),
    });
    await store.close();

    const svc = new BlsCatalogService('http://unused', 'ua/1.0', dbPath, 168, false);
    const loading = svc.load(1);
    const closing = svc.shutdown();
    await expect(loading).resolves.toBeUndefined();
    await closing;
    expect(svc.indexedSurveys).toEqual(['CE', 'CU', 'LN']);
    await svc.shutdown();
  });
});

// ---------------------------------------------------------------------------
// ECEC (CM) and ECI (CI) (#86)
// ---------------------------------------------------------------------------

const COMP_HEADER = (measureCol: string) => [
  'series_id        ',
  'seasonal',
  'owner_code',
  'industry_code',
  'occupation_code',
  'subcell_code',
  'area_code',
  measureCol,
  'estimate_code',
  'series_title',
  'footnote_codes',
  'begin_year',
  'begin_period',
  'end_year',
  'end_period',
];

/** A cm/ci `.series` row: national (`99999`) or the Seattle CSA (`00500`), per estimate. */
const compRow = (
  id: string,
  seasonal: string,
  owner: string,
  area: string,
  measure: string,
  estimate: string,
  title: string,
) => [
  id,
  seasonal,
  owner,
  '000000',
  '000000',
  '00',
  area,
  measure,
  estimate,
  title,
  '',
  '2004',
  'Q01',
  '2026',
  'Q02',
];

const COMP_AREA = tsv(
  ['area_code', 'area_text', 'display_level', 'selectable', 'sort_sequence'],
  ['00500', 'Seattle-Tacoma, WA CSA', '3', 'T', '31'],
  ['99999', 'United States (National)', '0', 'T', '1'],
);
const COMP_ESTIMATE = tsv(
  ['estimate_code', 'estimate_text', 'display_level', 'selectable', 'sort_sequence'],
  ['01', 'Total compensation', '0', 'T', '1'],
  ['02', 'Wages and salaries', '1', 'T', '2'],
  ['03', 'Total benefits', '1', 'T', '3'],
  ['15', 'Health insurance', '2', 'T', '4'],
);

/** Real cm/ci rows (2026-09-23): national and Seattle CSA rows across estimates. */
const CM_CI_FILES: Record<string, string> = {
  'cm.series': tsv(
    COMP_HEADER('datatype_code'),
    compRow(
      'CMU1010000000000D',
      'U',
      '1',
      '99999',
      'D',
      '01',
      'Total compensation cost per hour worked for civilian workers',
    ),
    compRow(
      'CMU1020000000000D',
      'U',
      '1',
      '99999',
      'D',
      '02',
      'Wages and salaries cost per hour worked for civilian workers',
    ),
    compRow(
      'CMU1150000000000D',
      'U',
      '1',
      '99999',
      'D',
      '15',
      'Health insurance cost per hour worked for civilian workers',
    ),
    compRow(
      'CMU20100000000LLD',
      'U',
      '2',
      '00500',
      'D',
      '01',
      'Total compensation for private industry workers in the Seattle-Tacoma, WA CSA; Cost per hour worked',
    ),
    compRow(
      'CMU20200000000LLD',
      'U',
      '2',
      '00500',
      'D',
      '02',
      'Wages and salaries for private industry workers in the Seattle-Tacoma, WA CSA; Cost per hour worked',
    ),
  ),
  'cm.area': COMP_AREA,
  'cm.estimate': COMP_ESTIMATE,
  'cm.datatype': CM_DATATYPE,
  'ci.series': tsv(
    COMP_HEADER('periodicity_code'),
    compRow(
      'CIU1010000000000A',
      'U',
      '1',
      '99999',
      'A',
      '01',
      'Total compensation for all civilian workers, 12-month percent change, current dollars',
    ),
    compRow(
      'CIU1020000000000A',
      'U',
      '1',
      '99999',
      'A',
      '02',
      'Wages and salaries for all civilian workers, 12-month percent change, current dollars',
    ),
    compRow(
      'CIS1010000000000I',
      'S',
      '1',
      '99999',
      'I',
      '01',
      'Total compensation for all civilian workers, current dollar index',
    ),
    compRow(
      'CIU20100000000LLA',
      'U',
      '2',
      '00500',
      'A',
      '01',
      'Total compensation for private industry workers in the Seattle-Tacoma, WA CSA, 12-month percent change, current dollars',
    ),
    compRow(
      'CIU20200000000LLA',
      'U',
      '2',
      '00500',
      'A',
      '02',
      'Wages and salaries for private industry workers in the Seattle-Tacoma, WA CSA, 12-month percent change, current dollars',
    ),
  ),
  'ci.area': COMP_AREA,
  'ci.estimate': COMP_ESTIMATE,
};

describe('BlsCatalogService — ECEC (CM) and ECI (CI) (#86)', () => {
  it('harvests CM and CI with the area and estimate decoded and series_title kept', async () => {
    const { svc, requested } = await harvestFrom(CM_CI_FILES);
    const rows = await svc.lookupByIds([
      'CMU1010000000000D',
      'CMU1150000000000D',
      'CMU20200000000LLD',
      'CIU1020000000000A',
      'CIS1010000000000I',
      'CIU20100000000LLA',
    ]);
    const decoded = Object.fromEntries(
      [...rows].map(([id, s]) => [id, [s.surveyAbbr, s.areaName, s.itemName, s.seasonal]]),
    );
    expect(decoded).toEqual({
      CMU1010000000000D: ['CM', 'United States (National)', 'Total compensation', false],
      CMU1150000000000D: ['CM', 'United States (National)', 'Health insurance', false],
      CMU20200000000LLD: ['CM', 'Seattle-Tacoma, WA CSA', 'Wages and salaries', false],
      CIU1020000000000A: ['CI', 'United States (National)', 'Wages and salaries', false],
      CIS1010000000000I: ['CI', 'United States (National)', 'Total compensation', true],
      CIU20100000000LLA: ['CI', 'Seattle-Tacoma, WA CSA', 'Total compensation', false],
    });
    expect(rows.get('CIS1010000000000I')?.title).toBe(
      'Total compensation for all civilian workers, current dollar index',
    );
    expect(svc.indexedSurveys).toEqual(['CI', 'CM']);
    expect(requested.filter((f) => /^c[mi]\./.test(f)).sort()).toEqual([
      'ci.area',
      'ci.estimate',
      'ci.series',
      'cm.area',
      'cm.datatype',
      'cm.estimate',
      'cm.series',
    ]);
  });

  /**
   * The fixture holds too few current rows to fill a top 10, so rank the whole
   * list: every row of `surveys` carrying the asked estimate must outrank every EC row.
   */
  async function rankEstimate(
    svc: BlsCatalogService,
    query: string,
    item: string,
    surveys = ['CM', 'CI'],
  ) {
    const series = (await svc.search(searchInput(query, { limit: 50 }))).series;
    const firstEc = series.findIndex((s) => s.surveyAbbr === 'EC');
    const current = series.flatMap((s, i) =>
      surveys.includes(s.surveyAbbr) && s.itemName === item ? [i] : [],
    );
    expect(current.length).toBeGreaterThan(0);
    return {
      top: series[0],
      firstEc: firstEc < 0 ? Infinity : firstEc,
      lastCurrent: Math.max(...current),
    };
  }

  it.each([
    ['compensation', 'Total compensation'],
    ['employer cost compensation', 'Total compensation'],
    ['employer costs for employee compensation', 'Total compensation'],
    ['total compensation cost per hour worked', 'Total compensation'],
    ['health insurance cost per hour', 'Health insurance'],
  ])('%j ranks CM first and its %s rows above every EC row', async (query, item) => {
    const { svc } = await harvestFrom({ ...CM_CI_FILES, ...EC_FILES });
    const { top, firstEc, lastCurrent } = await rankEstimate(svc, query, item);
    expect(top?.surveyAbbr).toBe('CM');
    expect(firstEc).toBeGreaterThan(lastCurrent);
  });

  it('ranks CI first for "eci wages and salaries 12-month percent change", EC rows below', async () => {
    const { svc } = await harvestFrom({ ...CM_CI_FILES, ...EC_FILES });
    const query = 'eci wages and salaries 12-month percent change';
    const { top, firstEc, lastCurrent } = await rankEstimate(svc, query, 'Wages and salaries', [
      'CI',
    ]);
    expect(top?.seriesId).toBe('CIU1020000000000A');
    expect(firstEc).toBeGreaterThan(lastCurrent);
  });

  it('returns a CI series in the top 3 for "employment cost index"', async () => {
    const { svc } = await harvestFrom({ ...CM_CI_FILES, ...EC_FILES });
    const result = await svc.search(searchInput('employment cost index', { limit: 3 }));
    expect(result.series.some((s) => s.surveyAbbr === 'CI')).toBe(true);
  });

  it('reaches the Seattle CM and CI rows through the area filter', async () => {
    const { svc } = await harvestFrom(CM_CI_FILES);
    const total = await svc.search(searchInput('total compensation', { area: 'Seattle' }));
    // The two total-compensation rows lead; the "compensation" alias admits the area's other CM and CI rows behind them (#136).
    expect(
      total.series
        .slice(0, 2)
        .map((s) => s.seriesId)
        .sort(),
    ).toEqual(['CIU20100000000LLA', 'CMU20100000000LLD']);
    const wages = await svc.search(searchInput('wages and salaries', { area: 'seattle' }));
    expect(wages.series.map((s) => s.seriesId).sort()).toEqual([
      'CIU20200000000LLA',
      'CMU20200000000LLD',
    ]);
  });

  it('still reaches EC with survey: "EC"', async () => {
    const { svc } = await harvestFrom({ ...CM_CI_FILES, ...EC_FILES });
    const result = await svc.search(searchInput('total compensation', { survey: 'EC' }));
    expect(result.series.length).toBeGreaterThan(0);
    expect(result.series.every((s) => s.surveyAbbr === 'EC')).toBe(true);
  });

  it('ranks a national CM row above a regional row that ties it', async () => {
    // Equal rescore; the longer national row trails on bm25, so candidate order puts Seattle first.
    const svc = await seedAndLoad([
      {
        seriesId: 'CMU20100000000LLD',
        title: 'Total compensation cost per hour, Seattle',
        surveyAbbr: 'CM',
        seasonal: false,
        areaName: 'Seattle-Tacoma, WA CSA',
        itemName: 'Total compensation',
      },
      {
        seriesId: 'CMU1010000000000D',
        title: 'Total compensation cost per hour worked for civilian workers in every area',
        surveyAbbr: 'CM',
        seasonal: false,
        areaName: 'United States (National)',
        itemName: 'Total compensation',
      },
    ]);
    const result = await svc.search(searchInput('total compensation cost per hour'));
    expect(result.series.map((s) => s.seriesId)).toEqual([
      'CMU1010000000000D',
      'CMU20100000000LLD',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Measure (#127)
// ---------------------------------------------------------------------------

/**
 * One survey per code table BLS's `catalog.measure_data_type` reproduces,
 * shaped like the real files, with two codes each so a constant cannot pass.
 * Labels are the real table text (2026-11-01).
 */
const MEASURE_FILES: Record<string, string> = {
  'ce.series': tsv(
    [
      'series_id        ',
      'supersector_code',
      'industry_code',
      'data_type_code',
      'seasonal',
      'series_title',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    [
      'CES0000000001    ',
      '00',
      '00000000',
      '01',
      'S',
      'All employees, thousands, total nonfarm, seasonally adjusted',
      '',
      ...PERIODS.slice(1),
    ],
    [
      'CES0500000003    ',
      '05',
      '05000000',
      '03',
      'S',
      'Average hourly earnings of all employees, total private, seasonally adjusted',
      '',
      ...PERIODS.slice(1),
    ],
    // A code ce.datatype does not list: the row is indexed without a measure.
    [
      'CES0500000099    ',
      '05',
      '05000000',
      '99',
      'S',
      'Unlisted data type',
      '',
      ...PERIODS.slice(1),
    ],
  ),
  'ce.industry': tsv(
    ['industry_code', 'naics_code', 'publishing_status', 'industry_name'],
    ['00000000', '-', 'B', 'Total nonfarm'],
    ['05000000', '-', 'A', 'Total private'],
  ),
  'ce.datatype': CE_DATATYPE,
  'ln.series': tsv(
    [
      'series_id        ',
      'lfst_code',
      'periodicity_code',
      'series_title',
      'tdat_code',
      'seasonal',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    [
      'LNS11000000      ',
      '10',
      'M',
      '(Seas) Civilian Labor Force Level',
      '00',
      'S',
      ...PERIODS.slice(1),
    ],
    ['LNS14000000      ', '40', 'M', '(Seas) Unemployment Rate', '01', 'S', ...PERIODS.slice(1)],
  ),
  'ln.periodicity': tsv(['periodicity_code', 'periodicity_text'], ['M', 'Monthly']),
  'ln.tdat': LN_TDAT,
  'mp.series': tsv(
    [
      'series_id        ',
      'sector_code',
      'measure_code',
      'duration_code',
      'base_year',
      'series_title',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    [
      'MPU0011012       ',
      '0011',
      '01',
      '2',
      '2017',
      'Total factor productivity, NAICS 11',
      '04',
      '1987',
      'A01',
      '2024',
      'A01',
    ],
    [
      'MPU0011032       ',
      '0011',
      '03',
      '2',
      '2017',
      'Combined inputs, NAICS 11',
      '04',
      '1987',
      'A01',
      '2024',
      'A01',
    ],
  ),
  'mp.sector': tsv(
    ['sector_code', 'sector_name', 'display_level', 'selectable', 'sort_sequence'],
    ['0011', 'Agriculture, forestry, fishing, and hunting (NAICS 11)', '1', 'T', '3'],
  ),
  'mp.measure': MP_MEASURE,
  'cm.series': tsv(
    COMP_HEADER('datatype_code'),
    compRow('CMU1010000000000D', 'U', '1', '99999', 'D', '01', 'Total compensation cost per hour'),
    compRow(
      'CMU1020000000000P',
      'U',
      '1',
      '99999',
      'P',
      '02',
      'Wages as a percent of compensation',
    ),
  ),
  'cm.area': COMP_AREA,
  'cm.estimate': COMP_ESTIMATE,
  'cm.datatype': CM_DATATYPE,
  'cu.series': tsv(
    CU_HEADER,
    cpiRow('CUUR0000SA0      ', '0000', 'U', 'R', US_NSA),
    cpiRow('CUUR0000SAF1     ', '0000', 'U', 'R', 'Food in U.S. city average').with(2, 'SAF1'),
  ),
  'cu.area': CPI_AREA,
  'cu.periodicity': CPI_PERIODICITY,
  'cu.item': tsv(
    ['item_code', 'item_name', 'display_level', 'selectable', 'sort_sequence'],
    ['SA0', 'All items', '0', 'T', '1'],
    ['SAF1', 'Food', '1', 'T', '2'],
  ),
  'oe.series': tsv(
    [
      'series_id                     ',
      'seasonal',
      'areatype_code',
      'industry_code',
      'occupation_code',
      'datatype_code',
      'state_code',
      'area_code',
      'sector_code',
      'series_title',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    ...['01', '03'].map((datatype) => [
      `OEUM0042660000000291141${datatype}`,
      'U',
      'M',
      '000000',
      '291141',
      datatype,
      '53',
      '0042660',
      '-',
      `Registered Nurses in Seattle-Tacoma-Bellevue, WA (${datatype})`,
      '',
      '2025',
      'A01',
      '2025',
      'A01',
    ]),
  ),
  'oe.area': tsv(
    ['state_code', 'area_code', 'areatype_code', 'area_name'],
    ['53', '0042660', 'M', 'Seattle-Tacoma-Bellevue, WA'],
  ),
  'oe.occupation': tsv(['occupation_code', 'occupation_name'], ['291141', 'Registered Nurses']),
  'oe.datatype': tsv(
    ['datatype_code', 'datatype_name'],
    ['01', 'Employment'],
    ['03', 'Hourly mean wage'],
  ),
};

/**
 * The surveys whose item label BLS's API returns verbatim as
 * `catalog.measure_data_type` (AP, CW, PC, WP), with the real table text
 * (2026-11-01). The PC and WP tables each hold a real row that shares half of
 * a series' composite key, so a join on one key column alone mislabels.
 */
const ITEM_MEASURE_FILES: Record<string, string> = {
  'ap.series': tsv(
    [
      'series_id        ',
      'area_code',
      'item_code',
      'series_title',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    [
      'APU0000702111    ',
      '0000',
      '702111',
      'Bread, white, pan, per lb. (453.6 gm) in U.S. city average, average price, not seasonally adjusted',
      '',
      ...PERIODS.slice(1),
    ],
    [
      'APU0000708111    ',
      '0000',
      '708111',
      'Eggs, grade A, large, per doz. in U.S. city average, average price, not seasonally adjusted',
      '',
      ...PERIODS.slice(1),
    ],
  ),
  'ap.area': tsv(['area_code', 'area_name'], ['0000', 'U.S. city average']),
  'ap.item': tsv(
    ['item_code', 'item_name'],
    ['702111', 'Bread, white, pan, per lb. (453.6 gm)'],
    ['708111', 'Eggs, grade A, large, per doz.'],
  ),
  'cw.series': tsv(
    CU_HEADER,
    cpiRow('CWUR0000SA0      ', '0000', 'U', 'R', CW_NSA),
    cpiRow(
      'CWSR0000SAF1     ',
      '0000',
      'S',
      'R',
      'Food in U.S. city average, urban wage earners and clerical workers, seasonally adjusted',
    ).with(2, 'SAF1'),
  ),
  'cw.area': CPI_AREA,
  'cw.periodicity': CPI_PERIODICITY,
  'cw.item': tsv(
    ['item_code', 'item_name', 'display_level', 'selectable', 'sort_sequence'],
    ['SA0', 'All items', '0', 'T', '1'],
    ['SAF1', 'Food', '1', 'T', '4'],
  ),
  'pc.series': tsv(
    [
      'series_id                     ',
      'industry_code',
      'product_code',
      'seasonal',
      'base_date',
      'series_title',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    ...[
      ['PCU325412325412', '325412', '325412', 'Pharmaceutical preparation manufacturing'],
      [
        'PCU325412325412P',
        '325412',
        '325412P',
        'Pharmaceutical preparation manufacturing-Primary products',
      ],
      [
        'PCU3339213339211',
        '333921',
        '3339211',
        'Elevator and moving stairway mfg-Elevators and moving stairways',
      ],
    ].map(([id = '', industry = '', product = '', name = '']) => [
      id.padEnd(30),
      industry,
      product,
      'U',
      '198112',
      `PPI industry data for ${name}, not seasonally adjusted`,
      '',
      ...PERIODS.slice(1),
    ]),
  ),
  'pc.product': tsv(
    ['industry_code', 'product_code', 'product_name'],
    ['325412', '325412', 'Pharmaceutical preparation manufacturing'],
    ['325412', '325412P', 'Primary products'],
    ['333921', '3339211', 'Elevators and moving stairways'],
  ),
  'wp.series': tsv(
    [
      'series_id                     ',
      'group_code',
      'item_code',
      'seasonal',
      'base_date',
      'series_title',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    [
      'WPU01                         ',
      '01',
      '-',
      'U',
      '198200',
      'PPI Commodity data for Farm products, not seasonally adjusted',
      '',
      ...PERIODS.slice(1),
    ],
    [
      'WPUFD49207                    ',
      'FD',
      '49207',
      'U',
      '198200',
      'PPI Commodity data for Final demand-Finished goods, not seasonally adjusted',
      '',
      ...PERIODS.slice(1),
    ],
  ),
  'wp.item': tsv(
    ['group_code', 'item_code', 'item_name'],
    ['01', '-', 'Farm products'],
    ['02', '-', 'Processed foods and feeds'],
    ['FD', '49207', 'Finished goods'],
  ),
};

/** Real la.* rows and the whole `la.measure` table (2026-11-01). */
const LA_MEASURE_FILES: Record<string, string> = {
  'la.series': tsv(
    [
      'series_id                     ',
      'area_type_code',
      'area_code',
      'measure_code',
      'seasonal',
      'srd_code',
      'series_title',
      'footnote_codes',
      'begin_year',
      'begin_period',
      'end_year',
      'end_period',
    ],
    [
      'LASST530000000000003          ',
      'A',
      'ST5300000000000',
      '03',
      'S',
      '53',
      'Unemployment Rate: Washington (S)',
      '',
      '1976',
      'M01',
      '2026',
      'M09',
    ],
    [
      'LASST530000000000008          ',
      'A',
      'ST5300000000000',
      '08',
      'S',
      '53',
      'Labor Force Participation Rate: Washington (S)',
      '',
      '1976',
      'M01',
      '2026',
      'M09',
    ],
    [
      'LAUCN530330000000003          ',
      'F',
      'CN5303300000000',
      '03',
      'U',
      '53',
      'Unemployment Rate: King County, WA (U)',
      '',
      '1990',
      'M01',
      '2026',
      'M09',
    ],
  ),
  'la.area': tsv(
    ['area_type_code', 'area_code', 'area_text', 'display_level', 'selectable', 'sort_sequence'],
    ['A', 'ST5300000000000', 'Washington', '0', 'T', '7845'],
    ['F', 'CN5303300000000', 'King County, WA', '0', 'T', '7891'],
  ),
  'la.measure': tsv(
    ['measure_code', 'measure_text'],
    ['03', 'unemployment rate'],
    ['04', 'unemployment'],
    ['05', 'employment'],
    ['06', 'labor force'],
    ['07', 'employment-population ratio'],
    ['08', 'labor force participation rate'],
    ['09', 'civilian noninstitutional population'],
  ),
};

describe('BlsCatalogService.load — measure (#127)', () => {
  it('decodes each mapped survey’s measure from the table BLS reads measure_data_type from', async () => {
    const { svc, requested } = await harvestFrom(
      {
        ...MEASURE_FILES,
        ...PR_FILES,
        'ci.series': CM_CI_FILES['ci.series']!,
        'ci.area': COMP_AREA,
        'ci.estimate': COMP_ESTIMATE,
      },
      { includeOes: true },
    );
    const rows = await svc.lookupByIds([
      'CES0000000001',
      'CES0500000003',
      'LNS11000000',
      'LNS14000000',
      'MPU0011012',
      'MPU0011032',
      'CMU1010000000000D',
      'CMU1020000000000P',
      'CIU1010000000000A',
      'CIU1020000000000A',
      'PRS85006092',
      'PRS85006112',
      'CUUR0000SA0',
      'CUUR0000SAF1',
      'OEUM004266000000029114101',
      'OEUM004266000000029114103',
    ]);
    expect(Object.fromEntries([...rows].map(([id, s]) => [id, s.measure]))).toEqual({
      CES0000000001: 'ALL EMPLOYEES, THOUSANDS',
      CES0500000003: 'AVERAGE HOURLY EARNINGS OF ALL EMPLOYEES',
      LNS11000000: 'Number in thousands',
      LNS14000000: 'Percent or rate',
      MPU0011012: 'Total factor productivity',
      MPU0011032: 'Combined inputs',
      CMU1010000000000D: 'Cost of compensation (Cost per hour worked)',
      CMU1020000000000P: 'Percent of total compensation',
      CIU1010000000000A: 'Total compensation',
      CIU1020000000000A: 'Wages and salaries',
      PRS85006092: 'Labor productivity (output per hour)',
      PRS85006112: 'Unit labor costs',
      CUUR0000SA0: 'All items',
      CUUR0000SAF1: 'Food',
      OEUM004266000000029114101: 'Employment',
      OEUM004266000000029114103: 'Hourly mean wage',
    });
    expect(requested).toEqual(
      expect.arrayContaining([
        'ce.datatype',
        'ln.tdat',
        'mp.measure',
        'cm.datatype',
        'oe.datatype',
      ]),
    );
    // CI and CU decode the measure from the item's table, which is fetched once.
    expect(requested.filter((f) => f === 'ci.estimate')).toHaveLength(1);
    expect(requested.filter((f) => f === 'cu.item')).toHaveLength(1);
    await svc.shutdown();
  });

  it('indexes a row whose code its measure table does not list, without a measure', async () => {
    const { svc } = await harvestFrom(MEASURE_FILES);
    const rows = await svc.lookupByIds(['CES0000000001', 'CES0500000099']);
    expect(rows.get('CES0000000001')?.measure).toBe('ALL EMPLOYEES, THOUSANDS');
    expect(rows.get('CES0500000099')).toMatchObject({ itemName: 'Total private' });
    expect(rows.get('CES0500000099')).not.toHaveProperty('measure');
    await svc.shutdown();
  });

  it('decodes AP, CW, PC, and WP measures from the item table, fetched once', async () => {
    const { svc, requested } = await harvestFrom(ITEM_MEASURE_FILES);
    const ids = [
      'APU0000702111',
      'APU0000708111',
      'CWUR0000SA0',
      'CWSR0000SAF1',
      'PCU325412325412',
      'PCU325412325412P',
      'PCU3339213339211',
      'WPU01',
      'WPUFD49207',
    ];
    const rows = await svc.lookupByIds(ids);
    // The strings BLS's API returns as measure_data_type for these series.
    expect(Object.fromEntries([...rows].map(([id, s]) => [id, s.measure]))).toEqual({
      APU0000702111: 'Bread, white, pan, per lb. (453.6 gm)',
      APU0000708111: 'Eggs, grade A, large, per doz.',
      CWUR0000SA0: 'All items',
      CWSR0000SAF1: 'Food',
      PCU325412325412: 'Pharmaceutical preparation manufacturing',
      PCU325412325412P: 'Primary products',
      PCU3339213339211: 'Elevators and moving stairways',
      WPU01: 'Farm products',
      WPUFD49207: 'Finished goods',
    });
    for (const id of ids) expect(rows.get(id)?.itemName).toBe(rows.get(id)?.measure);
    // No table beyond the ones the item and area already read.
    expect(requested.filter((f) => /^(ap|cw|pc|wp)\./.test(f)).sort()).toEqual([
      'ap.area',
      'ap.item',
      'ap.series',
      'cw.area',
      'cw.item',
      'cw.periodicity',
      'cw.series',
      'pc.product',
      'pc.series',
      'wp.item',
      'wp.series',
    ]);
    await svc.shutdown();
  });

  it('decodes the LAUS measure from la.measure on the series measure_code', async () => {
    const { svc, requested } = await harvestFrom(LA_MEASURE_FILES);
    const rows = await svc.lookupByIds([
      'LASST530000000000003',
      'LASST530000000000008',
      'LAUCN530330000000003',
    ]);
    expect(Object.fromEntries([...rows].map(([id, s]) => [id, s.measure]))).toEqual({
      LASST530000000000003: 'unemployment rate',
      LASST530000000000008: 'labor force participation rate',
      LAUCN530330000000003: 'unemployment rate',
    });
    expect(rows.get('LASST530000000000008')).toMatchObject({
      title: 'Labor Force Participation Rate: Washington (S)',
      areaName: 'Washington',
    });
    expect(rows.get('LAUCN530330000000003')?.areaName).toBe('King County, WA');
    // The measure is not repeated as the item.
    for (const s of rows.values()) expect(s).not.toHaveProperty('itemName');
    expect(requested.filter((f) => f.startsWith('la.')).sort()).toEqual([
      'la.area',
      'la.measure',
      'la.series',
    ]);
    await svc.shutdown();
  });

  it('decodes none where BLS’s API catalog carries no measure (JT, EC)', async () => {
    const { svc, requested } = await harvestFrom({ ...JT_FILES, ...EC_FILES });
    const rows = await svc.lookupByIds(['JTS000000000000000JOL', 'ECS10001I']);
    expect(rows.size).toBe(2);
    for (const s of rows.values()) expect(s).not.toHaveProperty('measure');
    // No measure table is fetched for them.
    expect(requested.filter((f) => /^(jt|ec)\./.test(f) && !f.endsWith('.series')).sort()).toEqual([
      'ec.compensation',
      'ec.group',
      'ec.ownership',
      'ec.periodicity',
      'jt.dataelement',
      'jt.industry',
      'jt.ratelevel',
      'jt.sizeclass',
      'jt.state',
    ]);
    await svc.shutdown();
  });

  it('indexes a cold survey without a measure when its measure table is unavailable', async () => {
    const { 'ce.datatype': _dropped, ...withoutDatatype } = MEASURE_FILES;
    const { svc, warnings } = await harvestFrom(withoutDatatype);
    const rows = await svc.lookupByIds(['CES0000000001', 'LNS14000000']);
    expect(rows.get('CES0000000001')).toMatchObject({
      title: 'All employees, thousands, total nonfarm, seasonally adjusted',
      itemName: 'Total nonfarm',
    });
    expect(rows.get('CES0000000001')).not.toHaveProperty('measure');
    expect(rows.get('LNS14000000')?.measure).toBe('Percent or rate');
    expect(warnings.filter((w) => w.includes('ce.datatype'))).toEqual([
      '[bls-labor-mcp-server] Catalog: ce.datatype unavailable (HTTP 404) — its rows index without a measure.\n',
    ]);
    await svc.shutdown();
  });

  it('leaves a cold survey unindexed, and says so, when its measure table also decodes its item', async () => {
    // CU reads its item and its measure from cu.item.
    const { 'cu.item': _dropped, ...withoutItem } = MEASURE_FILES;
    const { svc, warnings } = await harvestFrom(withoutItem);
    expect(svc.indexedSurveys).not.toContain('CU');
    expect(warnings.filter((w) => w.includes('cu.item'))).toEqual([
      '[bls-labor-mcp-server] Catalog: cu.item unavailable (HTTP 404) — its indexed rows are kept.\n',
    ]);
    await svc.shutdown();
  });

  it('keeps a warm survey’s rows, measure included, when its measure table is unavailable', async () => {
    const dbPath = join(tmpDir, 'measure-warm.db');
    const old = createCatalogStore(dbPath);
    const prior: CatalogSeries = {
      seriesId: 'CES0000000001',
      title: 'Old title',
      surveyAbbr: 'CE',
      seasonal: true,
      measure: 'ALL EMPLOYEES, THOUSANDS',
    };
    await old.applyBatch([{ ...toMirrorRow(prior), measure: prior.measure ?? null }], []);
    await old.writeState({
      status: 'complete',
      completedAt: '2020-01-01T00:00:00.000Z',
      checkpoint: catalogSurveyList(false),
    });
    await old.close();
    const { 'ce.datatype': _dropped, ...withoutDatatype } = MEASURE_FILES;
    serveLabstat(withoutDatatype);
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', dbPath, 168, false);
    await svc.load(1);
    expect((await svc.lookupByIds([prior.seriesId])).get(prior.seriesId)).toEqual(prior);
    await svc.shutdown();
  });
});

// ---------------------------------------------------------------------------
// Concept aliases on word boundaries (#89)
// ---------------------------------------------------------------------------

describe('BlsCatalogService.search — concept aliases (#89)', () => {
  /**
   * One probe row per survey under an identical title, so only an alias boost
   * separates them. LA and AP carry no alias and seed first: the rows ranked
   * above `PROBE_LA` are exactly the boosted surveys.
   */
  const PROBES: CatalogSeries[] = [
    'LA',
    'AP',
    'CU',
    'WP',
    'PC',
    'CE',
    'SM',
    'JT',
    'LN',
    'PR',
    'MP',
    'EC',
    'CM',
    'CI',
  ].map((surveyAbbr) => ({
    seriesId: `PROBE_${surveyAbbr}`,
    title: 'Alias probe row',
    surveyAbbr,
    seasonal: false,
  }));

  async function boosted(svc: BlsCatalogService, phrase: string): Promise<string[]> {
    const result = await svc.search(search(`${phrase} probe`, { limit: 20 }));
    const ids = result.series.map((s) => s.seriesId);
    expect(ids).toHaveLength(PROBES.length);
    return ids
      .slice(0, ids.indexOf('PROBE_LA'))
      .map((id) => id.replace('PROBE_', ''))
      .sort();
  }

  it.each<[string, string[]]>([
    ['inflation', ['CU']],
    ['cost of living', ['CU']],
    ['consumer prices', ['CU']],
    ['cpi', ['CU']],
    ['cpi-u', ['CU']],
    ['producer prices', ['PC', 'WP']],
    ['wholesale price', ['PC', 'WP']],
    ['ppi', ['PC', 'WP']],
    ['(ppi)', ['PC', 'WP']],
    // The employment words name the state and metro survey too (#139); every SM title already says "Earnings".
    ['jobs', ['CE', 'SM']],
    ['job growth', ['CE', 'SM']],
    ['payrolls', ['CE', 'SM']],
    ['nonfarm', ['CE', 'SM']],
    ['wages', ['CE']],
    ['earnings', ['CE']],
    ['job openings', ['JT']],
    ['labor turnover', ['JT']],
    ['job vacancies', ['JT']],
    ['quits', ['JT']],
    ['jolts', ['JT']],
    ['unemployment', ['LN']],
    ['jobless', ['LN']],
    ['labor force participation', ['LN']],
    ['productivity', ['MP', 'PR']],
    ['output per hour', ['MP', 'PR']],
    ['compensation', ['CI', 'CM']],
    ['employer costs', ['CI', 'CM']],
    ['ecec', ['CI', 'CM']],
    ['employment cost index', ['CI']],
    ['eci', ['CI']],
    ['eci benefits', ['CI']],
  ])('%j boosts %j', async (phrase, surveys) => {
    const svc = await seedAndLoad(PROBES);
    expect(await boosted(svc, phrase)).toEqual(surveys);
  });

  it.each([
    'grocery shopping',
    'happiness',
    'shopping centers',
    'special',
    'decision',
    'precision',
    'overcompensation',
  ])('%j matches no alias inside a word', async (phrase) => {
    const svc = await seedAndLoad(PROBES);
    expect(await boosted(svc, phrase)).toEqual([]);
  });

  /**
   * Real 0.8.0 rows whose titles never say the alias phrase that names their
   * survey ("cpi", "inflation", "ecec", "labor turnover"), so only the alias
   * reaches them, plus rows of other surveys the words or the area match.
   */
  const cu = (seriesId: string, item: string, area: string, place = area) => ({
    seriesId,
    title: `${item} in ${place}, all urban consumers, ${seriesId[2] === 'S' ? '' : 'not '}seasonally adjusted`,
    surveyAbbr: 'CU',
    seasonal: seriesId[2] === 'S',
    areaName: area,
    itemName: item,
    endYear: 2026,
  });
  const US = 'U.S. city average';
  const SEATTLE = ['Seattle-Tacoma-Bellevue WA', 'Seattle-Tacoma-Bellevue, WA'] as const;
  const FILTERED: CatalogSeries[] = [
    cu('CUURS49DSAF1', 'Food', ...SEATTLE),
    cu('CUURS49DSA0E', 'Energy', ...SEATTLE),
    cu('CUURS49DSA0', 'All items', ...SEATTLE),
    cu('CUURS49ASA0', 'All items', 'Los Angeles-Long Beach-Anaheim, CA'),
    cu('CUUR0000SAF1', 'Food', US),
    cu('CUUR0000SA0', 'All items', US),
    cu('CUSR0000SA0', 'All items', US),
    {
      seriesId: 'LAUCT536300000000003',
      title: 'Unemployment Rate: Seattle city, WA (U)',
      surveyAbbr: 'LA',
      seasonal: false,
      areaName: 'Seattle city, WA',
      endYear: 2026,
    },
    // In SeriesID order, as a harvest writes them: every CM row ties for "ecec".
    {
      seriesId: 'CMU1010000000000D',
      title: 'Total compensation cost per hour worked for civilian workers',
      surveyAbbr: 'CM',
      seasonal: false,
      areaName: 'United States (National)',
      itemName: 'Total compensation',
      endYear: 2026,
    },
    {
      seriesId: 'CMU1150000000000D',
      title: 'Health insurance cost per hour worked for civilian workers',
      surveyAbbr: 'CM',
      seasonal: false,
      areaName: 'United States (National)',
      itemName: 'Health insurance',
      endYear: 2026,
    },
    {
      seriesId: 'IPUZN______L000060000',
      title: 'Labor productivity for private nonfarm, California',
      surveyAbbr: 'IP',
      seasonal: false,
      areaName: 'California',
      endYear: 2025,
    },
    {
      seriesId: 'JTS000000060000000HIL',
      title: 'JOLTS - Hires - Total nonfarm - California - All size classes - Level - In Thousands',
      surveyAbbr: 'JT',
      seasonal: true,
      areaName: 'California',
      endYear: 2026,
    },
    {
      seriesId: 'JTS000000000000000JOL',
      title:
        'JOLTS - Job openings - Total nonfarm - Total US - All size classes - Level - In Thousands',
      surveyAbbr: 'JT',
      seasonal: true,
      areaName: 'Total US',
      endYear: 2026,
    },
  ];
  const ids = async (svc: BlsCatalogService, input: Parameters<BlsCatalogService['search']>[0]) =>
    (await svc.search(input)).series.map((s) => s.seriesId);
  const SEATTLE_CU = ['CUURS49DSA0', 'CUURS49DSAF1', 'CUURS49DSA0E'];

  const costs: [string, string][] = [
    ['CIS1010000000000I', 'Total compensation for all civilian workers, current dollar index'],
    ['CIU1010000000000I', 'Total compensation for all civilian workers, current dollar index'],
    [
      'CIS1013000000000I',
      'Total compensation for civilian workers in the manufacturing industry, current dollar index',
    ],
    ['ECS30001I', 'ECI (SIC basis, ended 2005) - Benefits - All workers - Civilian - Index number'],
  ];
  const prices: [string, string, string?][] = [
    ['CWSR0000SA0', 'All items'],
    ['CWUR0000SA0', 'All items'],
    ['SUUR0000SA0', 'All items'],
    ['CWURS49DSA0', 'All items', SEATTLE[0]],
    ['CWURS49DSA0E', 'Energy', SEATTLE[0]],
    ['CWUR0000SA0L1E', 'All items less food and energy'],
    ['SUUR0000SA0L1E', 'All items less food and energy'],
  ];
  const indexes: CatalogSeries[] = [
    ...FILTERED,
    ...costs.map(([seriesId, title]) => ({
      seriesId,
      title,
      surveyAbbr: seriesId.slice(0, 2),
      seasonal: seriesId[2] === 'S',
    })),
    cu('CUUR0000SEFW03', 'Wine at home', US),
    ...prices.map(([seriesId, item, area = US]) => {
      const population = seriesId.startsWith('CW')
        ? 'urban wage earners and clerical workers'
        : 'all urban consumers, chained';
      return {
        ...cu(seriesId, item, area),
        title: `${item} in ${area}, ${population}, ${seriesId[2] === 'S' ? '' : 'not '}seasonally adjusted`,
        surveyAbbr: seriesId.slice(0, 2),
      };
    }),
  ];

  it.each([
    ['eci manufacturing', undefined, 'CIS1013000000000I'],
    ['eci', 'EC', 'ECS30001I'],
    ['cpi', undefined, 'CUUR0000SA0'],
    ['cpi-u', undefined, 'CUUR0000SA0'],
    ['seattle cpi energy', undefined, 'CUURS49DSA0E'],
  ] as const)(
    'keeps the %j leader under %j (characterization)',
    async (query, survey, expected) => {
      const svc = await seedAndLoad(indexes);
      expect((await ids(svc, search(query, survey ? { survey } : {})))[0]).toBe(expected);
    },
  );

  it.each([
    [search('ECEC'), 'CMU1010000000000D'],
    [search('ECI'), 'CIS1010000000000I'],
    [{ ...search('eci'), seasonal_adjustment: false }, 'CIU1010000000000I'],
    [search('cpi', { survey: 'CW' }), 'CWUR0000SA0'],
    [search('inflation', { survey: 'CW', area: 'Seattle' }), 'CWURS49DSA0'],
    [search('cpi', { survey: 'SU' }), 'SUUR0000SA0'],
    [search('inflation', { survey: 'SU' }), 'SUUR0000SA0'],
    [search('CPI-W'), 'CWUR0000SA0'],
    [{ ...search('cpi-w'), seasonal_adjustment: true }, 'CWSR0000SA0'],
    [search('Seattle (CPI-W)'), 'CWURS49DSA0'],
    [search('Seattle CPI-W energy'), 'CWURS49DSA0E'],
    [search('C-CPI-U'), 'SUUR0000SA0'],
    [search('core cpi-w'), 'CWUR0000SA0L1E'],
    [search('core inflation', { survey: 'SU' }), 'SUUR0000SA0L1E'],
  ] as const)('leads %j with %s (#142, #143)', async (input, expected) => {
    const svc = await seedAndLoad(indexes);
    expect((await ids(svc, input))[0]).toBe(expected);
  });

  it('admits only the named totals without filters, retaining history and honoring seasonal filters', async () => {
    const svc = await seedAndLoad(indexes);
    expect(await ids(svc, search('eci'))).toEqual([
      'CIS1010000000000I',
      'CIU1010000000000I',
      'ECS30001I',
    ]);
    expect(await ids(svc, search('cpi-w'))).toEqual(['CWUR0000SA0', 'CWSR0000SA0']);
    expect(await ids(svc, { ...search('ecec'), seasonal_adjustment: true })).toEqual([]);
    expect(await ids(svc, search('cpi-w', { survey: 'CU' }))).toEqual([]);
    expect(await ids(svc, search('cpi', { survey: 'SU', area: 'Seattle' }))).toEqual([]);
  });

  it.each<[string, string]>([
    ['cpi', 'Seattle'],
    ['inflation', 'Seattle'],
    ['cpi', 'S49D'],
    // "rate" also matches the LAUS row; the alias row outscores it.
    ['inflation rate', 'Seattle'],
  ])('admits the alias survey’s rows inside area %j for %j (#136)', async (query, area) => {
    const svc = await seedAndLoad(FILTERED);
    const result = await ids(svc, search(query, { area }));
    // The area's All items aggregate leads its items, which follow.
    expect(result[0]).toBe('CUURS49DSA0');
    expect(result.slice(0, 3).sort()).toEqual([...SEATTLE_CU].sort());
  });

  it('admits the alias survey’s rows of the areas a state code selects (#136)', async () => {
    const svc = await seedAndLoad(FILTERED);
    expect(await ids(svc, search('cpi', { area: 'CA' }))).toEqual(['CUURS49ASA0']);
  });

  it('leads an alias query under its survey filter with the headlines, then further rows of the survey (#136)', async () => {
    const svc = await seedAndLoad(FILTERED);
    const result = await ids(svc, search('cpi', { survey: 'CU', limit: 20 }));
    expect(result.slice(0, 2)).toEqual(['CUUR0000SA0', 'CUSR0000SA0']);
    expect(result.slice(2).sort()).toEqual(
      ['CUURS49DSA0', 'CUURS49DSAF1', 'CUURS49DSA0E', 'CUURS49ASA0', 'CUUR0000SAF1'].sort(),
    );
    // National rows lead the area rows that tie them.
    expect(result[2]).toBe('CUUR0000SAF1');
  });

  it.each<[string, { survey?: string; area?: string }, string]>([
    ['ecec', { survey: 'CM' }, 'CMU1010000000000D'],
    ['labor turnover', { area: 'CA' }, 'JTS000000060000000HIL'],
  ])(
    'leads %j (%j) with %s, a row only the alias reaches (#136)',
    async (query, filter, leader) => {
      const svc = await seedAndLoad(FILTERED);
      expect((await ids(svc, search(query, filter)))[0]).toBe(leader);
    },
  );

  it('keeps every filter on the admitted rows (#136, #129)', async () => {
    const svc = await seedAndLoad(FILTERED);
    expect(await ids(svc, search('cpi', { survey: 'CU', area: 'Seattle' }))).toHaveLength(3);
    expect(await ids(svc, search('cpi', { survey: 'CM' }))).toEqual([]);
    expect(await ids(svc, search('quits rate', { area: US }))).toEqual([]);
    expect(
      (
        await svc.search({
          ...search('cpi', { survey: 'CU', limit: 20 }),
          seasonal_adjustment: true,
        })
      ).series.map((s) => s.seriesId),
    ).toEqual(['CUSR0000SA0']);
  });

  it.each<[string, string[]]>([
    ['cpi', ['CUUR0000SA0', 'CUSR0000SA0']],
    ['inflation', ['CUUR0000SA0', 'CUSR0000SA0']],
    ['labor turnover', ['JTS000000000000000JOL', 'IPUZN______L000060000']],
  ])(
    'leaves %j without an area or survey filter to its word matches and headlines: %j (characterization)',
    async (query, expected) => {
      const svc = await seedAndLoad(FILTERED);
      const result = await svc.search(search(query, { limit: 20 }));
      expect(result.series.map((s) => s.seriesId)).toEqual(expected);
      expect(result.capped).toBe(false);
    },
  );

  it('skips an area longer than any indexed field, alias or not (characterization)', async () => {
    const svc = await seedAndLoad(FILTERED);
    const result = await svc.search(search('cpi', { area: 'x'.repeat(60_000) }));
    expect(result).toMatchObject({ series: [], total: 0, capped: false });
  });

  /** `count` national CU item rows no "cpi" query matches, then the All items aggregate and a Seattle row. */
  const manyCu = (count: number) => [
    ...Array.from({ length: count }, (_, i) =>
      cu(`CUUR0000X${String(i).padStart(4, '0')}`, `Item ${i}`, US),
    ),
    cu('CUURS49DSAF1', 'Food', ...SEATTLE),
    cu('CUUR0000SA0', 'All items', US),
  ];

  it('admits at most 1,000 rows, national rows first and the aggregate before them, and reports the cap (#136)', async () => {
    const svc = await seedAndLoad(manyCu(1000));
    const result = await svc.search(search('cpi', { survey: 'CU', limit: 2000 }));
    expect(result.total).toBe(1000);
    expect(result.capped).toBe(true);
    const found = result.series.map((s) => s.seriesId);
    // Seeded last, the aggregate is admitted ahead of the item rows; the Seattle row, behind 1,000 national rows, is not.
    expect(found[0]).toBe('CUUR0000SA0');
    expect(found).not.toContain('CUURS49DSAF1');
  });

  it('reports no cap when the admitted rows stop short of 1,000 (#136)', async () => {
    const svc = await seedAndLoad(manyCu(997));
    const result = await svc.search(search('cpi', { survey: 'CU', limit: 2000 }));
    expect(result.total).toBe(999);
    expect(result.capped).toBe(false);
  });

  /** 1,001 Seattle CU item rows, then two national ones: the national rows hold the highest rowids. */
  const NATIONAL_LAST = ['CUUR0000XN001', 'CUUR0000XN002'];
  const nationalLast = [
    ...Array.from({ length: 1001 }, (_, i) =>
      cu(`CUURS49DX${String(i).padStart(4, '0')}`, `Item ${i}`, ...SEATTLE),
    ),
    ...NATIONAL_LAST.map((id, i) => cu(id, `National item ${i}`, US)),
  ];

  it('keeps the national rows past the bound when they sit behind 1,000 area rows, unless area is set (#136)', async () => {
    const svc = await seedAndLoad(nationalLast);
    const unfiltered = await svc.search(search('cpi', { survey: 'CU', limit: 2000 }));
    expect(unfiltered.capped).toBe(true);
    expect(unfiltered.total).toBe(1000);
    // Admitted national first, they lead the rescore's tie on its national key.
    expect(new Set(unfiltered.series.slice(0, 2).map((s) => s.seriesId))).toEqual(
      new Set(NATIONAL_LAST),
    );
    // Under an area every row title matches, the bound keeps index order: the national rows fall past it.
    const inArea = await svc.search(
      search('cpi', { survey: 'CU', area: 'urban consumers', limit: 2000 }),
    );
    expect(inArea.capped).toBe(true);
    expect(inArea.total).toBe(1000);
    expect(inArea.series.map((s) => s.seriesId)).not.toContain(NATIONAL_LAST[0]);
    expect(inArea.series.map((s) => s.seriesId)).not.toContain(NATIONAL_LAST[1]);
  });

  /** The plan steps of each alias-row query `svc` runs from now on, as SQLite explains it on the store. */
  async function aliasQueryPlans(svc: BlsCatalogService): Promise<() => string[][]> {
    const { prepare, statements } = await preparedStatements(svc);
    return () =>
      statements
        .filter(({ sql }) =>
          sql.startsWith('SELECT * FROM bls_catalog WHERE bls_catalog.survey_abbr IN'),
        )
        .flatMap(({ sql, all }) =>
          all.mock.calls.map((params) =>
            prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
              .all(...params)
              .map((step) => step.detail),
          ),
        );
  }
  const TEMP_SORT = 'USE TEMP B-TREE FOR ORDER BY';

  it.each<[string, string, string]>([
    ['jobless', 'LN', 'LNU9'],
    ['jobs', 'CE', 'CEU9'],
  ])(
    'admits %j (survey %j) rows in index order, reading them without a sort (#136)',
    async (query, survey, prefix) => {
      /** 1,001 rows of a survey that decodes no area and has no aggregate: both sort keys are constant. */
      const rows = Array.from({ length: 1001 }, (_, i) => ({
        seriesId: `${prefix}${String(i).padStart(7, '0')}`,
        title: `Flow ${i}`,
        surveyAbbr: survey,
        seasonal: false,
        endYear: 2026,
      }));
      const svc = await seedAndLoad(rows);
      const plans = await aliasQueryPlans(svc);
      const result = await svc.search(search(query, { survey, limit: 2000 }));
      expect(result.capped).toBe(true);
      expect(result.series.map((s) => s.seriesId)).toEqual(
        rows.slice(0, 1000).map((s) => s.seriesId),
      );
      const [plan, ...others] = plans();
      expect(others).toEqual([]);
      expect(plan).not.toContain(TEMP_SORT);
    },
  );

  it('still sorts the admitted rows of a survey whose aggregate key varies (#136)', async () => {
    const sm = (seriesId: string, industry: string) => ({
      seriesId,
      title: `SAE - State and Area Employment, Hours, and Earnings - All Employees, In Thousands - ${industry} - California`,
      surveyAbbr: 'SM',
      seasonal: true,
      areaName: 'California',
      itemName: industry,
      endYear: 2026,
    });
    const svc = await seedAndLoad([
      sm('SMS06000002000000001', 'Construction'),
      sm('SMS06000000000000001', 'Total Nonfarm'),
    ]);
    const plans = await aliasQueryPlans(svc);
    const result = await svc.search(search('jobs', { survey: 'SM', area: 'CA' }));
    expect(result.series.map((s) => s.seriesId)).toEqual([
      'SMS06000000000000001',
      'SMS06000002000000001',
    ]);
    const [plan, ...others] = plans();
    expect(others).toEqual([]);
    expect(plan).toContain(TEMP_SORT);
  });
});

describe('conceptAliasSurveys (#89)', () => {
  it.each([
    ['cpi-w', 'CW'],
    ['c-cpi-u', 'SU'],
    ['cpi-weekly', 'CU'],
    ['cpi-wé', 'CU'],
    ['c-cpi-urban', 'CU'],
  ] as const)('resolves only whole CPI designations in %j', (query, survey) => {
    expect([...conceptAliasSurveys(query)]).toEqual([survey]);
  });

  it('matches alias phrases at word starts, a stem phrase completing inside its word', () => {
    expect([...conceptAliasSurveys('job vacancies')]).toEqual(['JT']);
    expect([...conceptAliasSurveys('ppi')].sort()).toEqual(['PC', 'WP']);
    expect([...conceptAliasSurveys('happiness while shopping')]).toEqual([]);
  });

  /**
   * Near-misses, where each position starts a phrase or frequency word that
   * fails late, plus a unit that matches at every word.
   */
  const units = [
    'job ',
    'cost of ',
    'labor force ',
    'semi-',
    'semi ',
    'c-cpi-u ',
    'cpi-w cpi-u ',
    'c-cpi-urban cpi-weekly ',
    'employ',
    'p',
    'a',
    'monthly ',
  ];
  it.each<TextShape>([
    ...units.map((unit): TextShape => [JSON.stringify(unit), (n) => repeatTo(unit, n)]),
    ...LINE_BREAK_SHAPES,
  ])(
    'runs in linear time on worst-case caller text: %s',
    (label, text) => {
      const run = (input: string) => {
        conceptAliasSurveys(input);
        queryFrequencies(input);
      };
      expectLinearCpuTime(run, text, label, 50);
    },
    0,
  );
});

// ---------------------------------------------------------------------------
// Query tokens score at word starts (#91)
// ---------------------------------------------------------------------------

describe('BlsCatalogService.search — tokens score at word starts (#91)', () => {
  const US = 'U.S. city average';
  const cpi = (
    seriesId: string,
    item: string,
    seasonal: boolean,
    frequency = 'Monthly',
  ): CatalogSeries => ({
    seriesId,
    title: `${item} in ${US}, all urban consumers, ${seasonal ? '' : 'not '}seasonally adjusted`,
    surveyAbbr: 'CU',
    seasonal,
    areaName: US,
    itemName: item,
    frequency,
  });
  /** Real 2026-09-23 rows: the headline series plus CPI all-items rows they outranked. */
  const HEADLINES: CatalogSeries[] = [
    cpi('CUUR0000SA0', 'All items', false),
    cpi('CUSR0000SA0', 'All items', true),
    {
      seriesId: 'CES0000000001',
      title: 'All employees, thousands, total nonfarm, seasonally adjusted',
      surveyAbbr: 'CE',
      seasonal: true,
      itemName: 'Total nonfarm',
    },
    {
      seriesId: 'WPUFD4',
      title: 'PPI Commodity data for Final demand, not seasonally adjusted',
      surveyAbbr: 'WP',
      seasonal: false,
      itemName: 'Final demand',
    },
    {
      seriesId: 'JTS000000000000000JOL',
      title:
        'JOLTS - Job openings - Total nonfarm - Total US - All size classes - Level - In Thousands',
      surveyAbbr: 'JT',
      seasonal: true,
      areaName: 'Total US',
    },
    {
      seriesId: 'LNS14000000',
      title: '(Seas) Unemployment Rate',
      surveyAbbr: 'LN',
      seasonal: true,
      frequency: 'Monthly',
    },
    cpi('CUUS0000SA0', 'All items', false, 'Semi-Annual'),
    cpi('CUSR0000SA0L1', 'All items less food', true),
    cpi('CUSR0000SA0L2', 'All items less shelter', true),
    cpi('CUUR0000AA0', 'All items - old base', false),
    cpi('CUUR0000SA0R', 'Purchasing power of the consumer dollar', false),
    cpi('CUSR0000SEHA', 'Rent of primary residence', true),
    cpi('CUUR0000SEHA', 'Rent of primary residence', false),
    {
      seriesId: 'CES2000000057',
      title:
        'Aggregate weekly payrolls of all employees, thousands, construction, seasonally adjusted',
      surveyAbbr: 'CE',
      seasonal: true,
      itemName: 'Construction',
    },
    {
      seriesId: 'JTS230000000000000JOR',
      title: 'JOLTS - Job openings - Construction - Total US - All size classes - Rate',
      surveyAbbr: 'JT',
      seasonal: true,
      areaName: 'Total US',
    },
  ];
  const idsFor = async (svc: BlsCatalogService, query: string, limit = 10) =>
    (await svc.search(search(query, { limit }))).series.map((s) => s.seriesId);

  it('keeps the CE, WP, and JT headlines out of the top 5 for "annual average all items"', async () => {
    const svc = await seedAndLoad(HEADLINES);
    const top5 = (await svc.search(search('annual average all items', { limit: 5 }))).series;
    expect(top5.map((s) => s.surveyAbbr)).toEqual(['CU', 'CU', 'CU', 'CU', 'CU']);
    expect(top5.slice(0, 2).map((s) => s.seriesId)).toEqual(['CUUR0000SA0', 'CUSR0000SA0']);
  });

  it('never counts a token found only inside another word', async () => {
    const svc = await seedAndLoad(HEADLINES);
    // "all" sits inside "seasonally"; WPUFD4 has no other match.
    expect(await idsFor(svc, 'all', 50)).not.toContain('WPUFD4');
    // "employ" starts "employees" but sits inside "unemployment".
    const employ = await idsFor(svc, 'employ', 50);
    expect(employ).toContain('CES0000000001');
    expect(employ).not.toContain('LNS14000000');
  });

  it('never counts a token inside a word of the area or item', async () => {
    // Headline ids make both rows candidates without an FTS match; "all" sits only inside "Dallas" and "Small".
    const svc = await seedAndLoad([
      {
        seriesId: 'LNS12000000',
        title: 'Price index',
        surveyAbbr: 'AP',
        seasonal: false,
        areaName: 'Dallas-Fort Worth-Arlington, TX',
      },
      {
        seriesId: 'LNS11300000',
        title: 'Price index',
        surveyAbbr: 'AP',
        seasonal: false,
        itemName: 'Small appliances',
      },
    ]);
    expect(await idsFor(svc, 'all', 50)).toEqual([]);
  });

  it('counts a match in the headline description toward the headline gate', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'JTS000000000000000JOL',
        title:
          'JOLTS - Job openings - Total nonfarm - Total US - All size classes - Level - In Thousands',
        surveyAbbr: 'JT',
        seasonal: true,
        areaName: 'Total US',
      },
      {
        seriesId: 'TEST_INDUSTRIES',
        title: 'Industries, all sizes',
        surveyAbbr: 'AP',
        seasonal: false,
      },
    ]);
    // "industries" is only in the headline's description ("jolts job openings all industries"),
    // and "all" in its title: 2 of 2 tokens, so the +8 lifts it over a row matching both in its title.
    expect(await idsFor(svc, 'industries all')).toEqual([
      'JTS000000000000000JOL',
      'TEST_INDUSTRIES',
    ]);
  });

  it.each<[string, string[]]>([
    ['payrolls', ['CES0000000001', 'CES2000000057']],
    ['job openings', ['JTS000000000000000JOL', 'JTS230000000000000JOR']],
    ['consumer prices', ['CUUR0000SA0', 'CUSR0000SA0', 'CUUR0000SA0R']],
  ])('keeps the top results for the plural or stem query %j', async (query, top) => {
    const svc = await seedAndLoad(HEADLINES);
    expect((await idsFor(svc, query)).slice(0, top.length)).toEqual(top);
  });

  it('matches a stem at a word start: "manufactur" finds "manufacturing"', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'CES3000000001',
        title: 'All employees, thousands, manufacturing, seasonally adjusted',
        surveyAbbr: 'CE',
        seasonal: true,
        itemName: 'Manufacturing',
      },
    ]);
    expect(await idsFor(svc, 'manufactur')).toEqual(['CES3000000001']);
  });

  it('keeps matching a SeriesID fragment inside the ID, where the item code sits', async () => {
    const svc = await seedAndLoad(HEADLINES);
    expect((await idsFor(svc, 'seha rent')).slice(0, 2).sort()).toEqual([
      'CUSR0000SEHA',
      'CUUR0000SEHA',
    ]);
    expect((await idsFor(svc, 'sa0')).slice(0, 2)).toEqual(['CUUR0000SA0', 'CUSR0000SA0']);
  });

  it('still lifts a headline its survey alias names, with no title token match', async () => {
    const svc = await seedAndLoad(HEADLINES);
    expect((await idsFor(svc, 'jobs'))[0]).toBe('CES0000000001');
    expect((await idsFor(svc, 'inflation')).slice(0, 2)).toEqual(['CUUR0000SA0', 'CUSR0000SA0']);
  });

  /** One AP row whose `field` holds `text`, and whose other fields say nothing a query below names. */
  const holding = (field: 'title' | 'areaName' | 'itemName', text: string): CatalogSeries => ({
    seriesId: 'TEST_HOLDER',
    title: field === 'title' ? text : 'Price index',
    surveyAbbr: 'AP',
    seasonal: false,
    ...(field === 'areaName' && { areaName: text }),
    ...(field === 'itemName' && { itemName: text }),
  });

  it.each<[string, 'title' | 'areaName' | 'itemName', string]>([
    ['costs', 'title', 'Total compensation cost per hour worked'],
    ['hours', 'title', 'Total compensation cost per hour worked'],
    ['cars', 'title', 'Car and truck rental'],
    ['jobs', 'title', 'Gross job gains'],
    ['islands', 'areaName', 'Grand Island, NE'],
    ['vehicles', 'itemName', 'Motor vehicle parts'],
  ])('matches %j by its singular, a whole word of the %s %j (#137)', async (query, field, text) => {
    const svc = await seedAndLoad([holding(field, text)]);
    expect(await idsFor(svc, query)).toEqual(['TEST_HOLDER']);
  });

  it.each<[string, string]>([
    // The singular is a whole word, never a prefix.
    ['pets', 'Petroleum refineries'],
    ['hours', 'Average hourly earnings'],
    ['cars', 'Health care - North Carolina'],
    ['gains', 'Employment gained'],
    // Geographic boilerplate and function words are never the singular that counts.
    ['news', 'New vehicles'],
    ['parts', 'Part-time workers'],
    ['states', 'State government'],
    // Tokens of three characters, and plurals ending in ss, us, or is, keep only their literal form.
    ['gas', 'Atlanta-Sandy Springs-Roswell, GA'],
    ['gross', 'Gros Ventre'],
    ['bonus', 'Bonu payments'],
    ['basis', 'Basi rate'],
  ])('never matches %j against the title %j (#137)', async (query, title) => {
    const svc = await seedAndLoad([holding('title', title)]);
    expect(await idsFor(svc, query)).toEqual([]);
  });

  it('scores a row naming the plural as the plural alone would: its singular elsewhere adds nothing (#137)', async () => {
    // Real 0.8.0 rows; the PC row seeds first and says "goods" in its title, "good" in its item.
    const svc = await seedAndLoad([
      {
        seriesId: 'PCU4249004249001',
        title:
          'PPI industry data for Miscellaneous nondurable goods merchant wholesalers-Miscellaneous nondurable good wholesaler services, not seasonally adjusted',
        surveyAbbr: 'PC',
        seasonal: false,
        itemName: 'Miscellaneous nondurable good wholesaler services',
      },
      {
        seriesId: 'CES3200000001',
        title: 'All employees, thousands, nondurable goods, seasonally adjusted',
        surveyAbbr: 'CE',
        seasonal: true,
        itemName: 'Nondurable goods',
      },
    ]);
    expect(await idsFor(svc, 'nondurable goods')).toEqual(['CES3200000001', 'PCU4249004249001']);
  });

  it('matches a singular in the headline description toward the headline gate (#137)', async () => {
    const svc = await seedAndLoad([
      // "level" is only in the headline's description ("civilian employment level").
      { seriesId: 'LNS12000000', title: 'All employed persons', surveyAbbr: 'LN', seasonal: true },
      { seriesId: 'TEST_LEVELS', title: 'All levels', surveyAbbr: 'AP', seasonal: false },
    ]);
    // 2 of 2 tokens with the singular, so the +8 lifts the headline over a row matching both in its title.
    expect(await idsFor(svc, 'levels all')).toEqual(['LNS12000000', 'TEST_LEVELS']);
  });

  it('leads "employer costs total compensation" with the civilian total, as the singular query does (#137)', async () => {
    const cm = (seriesId: string, title: string): CatalogSeries => ({
      seriesId,
      title,
      surveyAbbr: 'CM',
      seasonal: false,
      areaName: 'United States (National)',
      itemName: 'Total compensation',
      endYear: 2026,
    });
    // Real 0.8.0 rows: the percentile row says "costs", the total "cost".
    const svc = await seedAndLoad([
      cm(
        'CMU1010000000000N',
        'Total compensation costs per hour worked at 90th percentile for civilian workers, current dollar',
      ),
      cm('CMU1010000000000D', 'Total compensation cost per hour worked for civilian workers'),
    ]);
    for (const query of ['employer costs total compensation', 'employer cost total compensation']) {
      expect((await idsFor(svc, query))[0]).toBe('CMU1010000000000D');
    }
  });

  it('admits on the literal word, so rows matching only the singular never crowd an alias row out (#137)', async () => {
    // 1,001 BD rows match "manufacturing" and "job"; bm25 ranks them all above the CE row.
    const svc = await seedAndLoad([
      ...Array.from({ length: 1001 }, (_, i) => ({
        seriesId: `BDS0000000000${300000 + i}110001LQ5`,
        title: `Gross job gains - Manufacturing ${i}`,
        surveyAbbr: 'BD',
        seasonal: true,
      })),
      {
        seriesId: 'CES3000000001',
        title: 'All employees, thousands, manufacturing, seasonally adjusted',
        surveyAbbr: 'CE',
        seasonal: true,
        itemName: 'Manufacturing',
      },
    ]);
    expect((await idsFor(svc, 'manufacturing jobs'))[0]).toBe('CES3000000001');
  });
});

describe('BlsCatalogService.search — literal plural ties (#147)', () => {
  const rows: CatalogSeries[] = [
    {
      seriesId: 'CES6562200001',
      title: 'All employees, thousands, hospitals, seasonally adjusted',
      surveyAbbr: 'CE',
      seasonal: true,
      itemName: 'Hospitals',
    },
    {
      seriesId: 'WPU512101013',
      title:
        'PPI Commodity data for Health care services-Hospital inpatient care, specialty hospitals, not seasonally adjusted',
      surveyAbbr: 'WP',
      seasonal: false,
      itemName: 'Hospital inpatient care, specialty hospitals',
    },
    {
      seriesId: 'WPS063',
      title:
        'PPI Commodity data for Chemicals and allied products-Drugs and pharmaceuticals, seasonally adjusted',
      surveyAbbr: 'WP',
      seasonal: true,
      itemName: 'Drugs and pharmaceuticals',
    },
    {
      seriesId: 'PCU456110456110A1',
      title:
        'PPI industry data for Pharmacies and drug retailers-Retailing of prescription drugs, not seasonally adjusted',
      surveyAbbr: 'PC',
      seasonal: false,
      itemName: 'Retailing of prescription drugs',
    },
  ];
  const mixed = [
    { seriesId: 'AP001', title: 'Hospitals and clinics', surveyAbbr: 'AP', seasonal: false },
    { seriesId: 'AP002', title: 'Hospital care', surveyAbbr: 'AP', seasonal: false },
    {
      seriesId: 'AP003',
      title: 'Hospital care costs in specialty hospitals',
      surveyAbbr: 'AP',
      seasonal: false,
    },
  ];

  it('retains the expanded pool under the cap, including the row with both forms', async () => {
    const svc = await seedAndLoad([
      ...rows,
      ...Array.from({ length: 999 }, (_, i) => ({
        seriesId: `D${i}`,
        title: 'Employment at local hospitals in the country',
        itemName: 'Hospitals',
        surveyAbbr: 'CE',
        seasonal: true,
      })),
    ]);
    const result = await svc.search(search('hospitals', { limit: 1000 }));
    expect(result.total).toBe(1000);
    expect(result.capped).toBe(true);
    expect(result.series.map((s) => s.seriesId).sort()).toEqual(
      ['CES6562200001', 'WPU512101013', ...Array.from({ length: 998 }, (_, i) => `D${i}`)].sort(),
    );
    expect((await svc.search(search('hospitals', { offset: 1000 }))).series).toEqual([]);
  });

  it('keeps the singular-only slot in a partial tie and gives all-words admission priority', async () => {
    const svc = await seedAndLoad(mixed);
    expect(
      (await svc.search(search('hospitals pay', { offset: 1, limit: 1 }))).series[0]?.seriesId,
    ).toBe('AP002');
    expect((await svc.search(search('hospitals', { offset: 2 }))).series[0]?.seriesId).toBe(
      'AP002',
    );
  });

  it.each([false, true])(
    'orders tied literals by unexpanded bm25 (reversed %s)',
    async (reverse) => {
      const svc = await seedAndLoad(reverse ? rows.toReversed() : rows);
      for (const [query, first, second] of [
        ['hospitals', 'CES6562200001', 'WPU512101013'],
        ['drugs', 'WPS063', 'PCU456110456110A1'],
      ] as const) {
        const page = async (offset: number) =>
          (await svc.search(search(query, { limit: 1, offset }))).series[0]?.seriesId;
        expect(await page(0)).toBe(first);
        expect(await page(1)).toBe(second);
      }
    },
  );

  it('moves partial literal matches around the singular-only result', async () => {
    const svc = await seedAndLoad(mixed);
    const result = await svc.search(search('hospitals pay'));
    expect(result.series.map((s) => s.seriesId)).toEqual(['AP001', 'AP002', 'AP003']);
  });

  it('keeps the slot of a literal plural relying on another token’s singular', async () => {
    const svc = await seedAndLoad([
      { seriesId: 'AP001', title: 'Hospitals and clinics', surveyAbbr: 'AP', seasonal: false },
      { seriesId: 'AP002', title: 'Hospitals hospital clinic', surveyAbbr: 'AP', seasonal: false },
      {
        seriesId: 'AP003',
        title: 'Hospital care in specialty hospitals and clinics',
        surveyAbbr: 'AP',
        seasonal: false,
      },
    ]);
    const result = await svc.search(search('hospitals clinics pay'));
    expect(result.series.map((s) => s.seriesId)).toEqual(['AP002', 'AP001', 'AP003']);
  });
});

describe('BlsCatalogService.search — the PPI headline is Final demand (#125)', () => {
  const ppi = (seriesId: string, subject: string, item: string): CatalogSeries => ({
    seriesId,
    title: `PPI Commodity data for ${subject}, ${seriesId[2] === 'S' ? '' : 'not '}seasonally adjusted`,
    surveyAbbr: 'WP',
    seasonal: seriesId[2] === 'S',
    itemName: item,
  });
  const CORE_PPI = 'Final demand less foods and energy';
  /** Real 2026-11-01 rows: core PPI seeds first, then finished goods, the final-demand index, and a PC row. */
  const ROWS: CatalogSeries[] = [
    ppi('WPUFD49104', CORE_PPI, CORE_PPI),
    ppi('WPSFD49104', CORE_PPI, CORE_PPI),
    ppi('WPSFD49207', 'Final demand-Finished goods', 'Finished goods'),
    ppi('WPUFD49207', 'Final demand-Finished goods', 'Finished goods'),
    ppi('WPSFD4', 'Final demand', 'Final demand'),
    ppi('WPUFD4', 'Final demand', 'Final demand'),
    {
      seriesId: 'PCU113310113310',
      title: 'PPI industry data for Logging, not seasonally adjusted',
      surveyAbbr: 'PC',
      seasonal: false,
      itemName: 'Logging',
    },
  ];
  const firstFor = async (svc: BlsCatalogService, query: string) =>
    (await svc.search(search(query))).series[0]?.seriesId;

  it.each<[string, string[]]>([
    ['ppi', ['WPUFD4', 'WPSFD4']],
    ['producer price index', ['WPUFD4', 'WPSFD4']],
    ['ppi finished goods', ['WPUFD49207', 'WPSFD49207']],
  ])('leads %j with %j', async (query, answers) => {
    const svc = await seedAndLoad(ROWS);
    expect(answers).toContain(await firstFor(svc, query));
  });
});

describe('startsWord (#91)', () => {
  it('matches where a word starts, literally, and lets the end run on', () => {
    expect(startsWord('all items', 'all')).toBe(true);
    expect(startsWord('seasonally adjusted', 'all')).toBe(false);
    expect(startsWord('seasonally adjusted, all items', 'all')).toBe(true);
    expect(startsWord('aggregate weekly payrolls', 'payroll')).toBe(true);
    expect(startsWord('in u.s. city average', 'u.s.')).toBe(true);
    expect(startsWord('in uxsx city', 'u.s.')).toBe(false);
    expect(startsWord('state_rate', 'rate')).toBe(false);
    expect(startsWord('ppi (final)', '(final')).toBe(true);
    expect(startsWord('anything', '')).toBe(false);
  });

  it('takes caller text of any length that a RegExp would refuse to compile', () => {
    const title = 'All items in U.S. city average, all urban consumers, not seasonally adjusted';
    expect(startsWord(title, 'all '.repeat(20_000))).toBe(false);
    expect(startsWord(`${'all '.repeat(20_000)}x`, 'all')).toBe(true);
  });

  /** Units whose every position holds a near-miss: an in-word "all", or a phrase that fails late. */
  const units = ['xall', 'all ', 'job ', 'a', '('];
  it.each<TextShape>([
    ...units.map((unit): TextShape => [JSON.stringify(unit), (n) => repeatTo(unit, n)]),
    ...LINE_BREAK_SHAPES,
  ])(
    'runs in linear time on worst-case caller text, as haystack or needle: %s',
    (label, text) => {
      const title = 'All items in U.S. city average, all urban consumers, not seasonally adjusted';
      const run = (input: string) => {
        startsWord(title, input);
        startsWord(input, 'all');
        startsWord(input, 'job vacanc');
      };
      expectLinearCpuTime(run, text, label, 50);
    },
    0,
  );
});

// ---------------------------------------------------------------------------
// Long and repetitive queries stay bounded (#92)
// ---------------------------------------------------------------------------

describe('BlsCatalogService.search — function words in mixed queries (#144)', () => {
  it('retains a lone prefix, a literal per, and SeriesID fragments', async () => {
    const svc = await seedAndLoad([
      { seriesId: 'ZZ001', title: 'Information', surveyAbbr: 'AP', seasonal: false },
      { seriesId: 'ZZ002', title: 'Bacon, sliced, per pound', surveyAbbr: 'AP', seasonal: false },
      { seriesId: 'ZZ003', title: 'Bacon, sliced, pound', surveyAbbr: 'AP', seasonal: false },
      { seriesId: 'ZZIN004', title: 'Wheat', surveyAbbr: 'AP', seasonal: false },
      { seriesId: 'ZZ005', title: 'Wheat', surveyAbbr: 'AP', seasonal: false },
    ]);
    expect((await svc.search(search('in'))).series[0]?.seriesId).toBe('ZZ001');
    expect((await svc.search(search('bacon per pound'))).series[0]?.seriesId).toBe('ZZ002');
    expect((await svc.search(search('wheat in'))).series[0]?.seriesId).toBe('ZZIN004');
    expect((await svc.search(search('ZZIN004'))).series[0]?.seriesId).toBe('ZZIN004');
  });

  it('excludes prefix-only hits before the candidate cap, leaving ID prefixes searchable', async () => {
    const svc = await seedAndLoad([
      ...Array.from({ length: 1001 }, (_, i) => ({
        seriesId: `ZZ${i}`,
        title: 'Information',
        surveyAbbr: 'AP',
        seasonal: false,
      })),
      { seriesId: 'IN001', title: 'Wheat', surveyAbbr: 'AP', seasonal: false },
    ]);
    const result = await svc.search(search('zzzz in'));
    expect(result.capped).toBe(false);
    expect(result.series.map((s) => s.seriesId)).toEqual(['IN001']);
  });

  it.each([
    'a',
    'an',
    'and',
    'at',
    'by',
    'for',
    'in',
    'less',
    'of',
    'on',
    'or',
    'per',
    'the',
    'to',
    'with',
  ])('keeps %s whole in phrase, title, area and item scores', async (word) => {
    const svc = await seedAndLoad([
      {
        seriesId: 'ZZ001',
        title: `Wheat ${word}x`,
        itemName: `${word}x`,
        areaName: `${word}x`,
        surveyAbbr: 'AP',
        seasonal: false,
      },
      { seriesId: 'ZZ002', title: `Wheat - ${word}`, surveyAbbr: 'AP', seasonal: false },
    ]);
    expect((await svc.search(search(`wheat ${word}`))).series.map((s) => s.seriesId)).toEqual([
      'ZZ002',
      'ZZ001',
    ]);
  });
});

describe('BlsCatalogService.search — county employment (#149)', () => {
  it('admits the named county ahead of a full window of prefix-only matches', async () => {
    const svc = await seedAndLoad([
      ...Array.from({ length: 1001 }, (_, i) => ({
        seriesId: `SM${i}`,
        title: 'Harrison County',
        areaName: 'Harrison County, TX',
        surveyAbbr: 'SM',
        seasonal: false,
      })),
      {
        seriesId: 'LAUCN482010000000005',
        title: 'Employment: Harris County, TX (U)',
        areaName: 'Harris County, TX',
        surveyAbbr: 'LA',
        seasonal: false,
      },
    ]);
    const result = await svc.search(search('harris county jobs'));
    expect(result.capped).toBe(true);
    expect(result.series[0]?.seriesId).toBe('LAUCN482010000000005');
    expect(result.total).toBe(1000);
  });

  it('leaves partial names and noncounty areas out of the jobs alias', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'LAUCN120860000000005',
        title: 'Employment: Miami-Dade County, FL (U)',
        areaName: 'Miami-Dade County, FL',
        surveyAbbr: 'LA',
        seasonal: false,
      },
      {
        seriesId: 'LAUMT060000000000005',
        title: 'Employment: Dade County, FL Metropolitan Statistical Area (U)',
        areaName: 'Dade County, FL Metropolitan Statistical Area',
        surveyAbbr: 'LA',
        seasonal: false,
      },
      { seriesId: 'ZZ001', title: 'Dade County jobs', surveyAbbr: 'AP', seasonal: false },
    ]);
    expect((await svc.search(search('dade county jobs'))).series[0]?.seriesId).toBe('ZZ001');
  });
});

describe('BlsCatalogService.search — token modes (#95)', () => {
  it.each(['ats', 'á', '𐐀'])(
    'keeps a whole final term whole before %j in the full-query score',
    async (suffix) => {
      const svc = await seedAndLoad([
        { seriesId: 'ZZ001', title: `a b c${suffix}`, surveyAbbr: 'AP', seasonal: false },
        { seriesId: 'ZZ002', title: 'a-b-c', areaName: 'a b c', surveyAbbr: 'AP', seasonal: false },
      ]);
      expect((await svc.search(search('a b c'))).series.map((s) => s.seriesId)).toEqual([
        'ZZ002',
        'ZZ001',
      ]);
    },
  );

  it.each([
    { seriesId: 'ZZ001', title: 'Alpha beta gamma' },
    { seriesId: 'ZZ002', title: 'Index', areaName: 'Alpha beta gamma' },
    { seriesId: 'ZZ003', title: 'Index', itemName: 'Alpha beta gamma' },
    { seriesId: 'ABC001', title: 'Index' },
    { seriesId: 'CES0000000001', title: 'Index' },
  ])('uses whole terms across candidate and rescore fields: $seriesId', async (row) => {
    const svc = await seedAndLoad([{ ...row, surveyAbbr: 'AP', seasonal: false }]);
    expect(await svc.search(search('a b c'))).toEqual({ series: [], total: 0, capped: false });
  });

  it('counts whole tokens separated by punctuation or line breaks and retains longer stems', async () => {
    const svc = await seedAndLoad([
      { seriesId: 'ZZ001', title: 'a-b\nc\r\nManufacturing', surveyAbbr: 'AP', seasonal: false },
      { seriesId: 'ZZ002', title: 'Alpha beta gamma', surveyAbbr: 'AP', seasonal: false },
    ]);
    const result = await svc.search(search('a b c manufactur'));
    expect(result.series.map((s) => s.seriesId)).toEqual(['ZZ001']);
    expect(result.total).toBe(1);
    expect(await svc.search(search('a b c manufactur', { offset: 1 }))).toEqual({
      series: [],
      total: 1,
      capped: false,
    });
  });

  it('does not restore whole-term prefix scores on a row admitted by another token', async () => {
    const svc = await seedAndLoad([
      {
        seriesId: 'ABC001',
        title: 'Manufacturing alpha beta gamma',
        surveyAbbr: 'AP',
        seasonal: false,
      },
      { seriesId: 'ZZ001', title: 'Manufacturing a b c', surveyAbbr: 'AP', seasonal: false },
    ]);
    const result = await svc.search(search('a b c manufactur'));
    expect(result.series.map((s) => s.seriesId)).toEqual(['ZZ001', 'ABC001']);
  });

  it('selects modes after distinct-token capping and keeps exact-ID priority', async () => {
    const svc = await seedAndLoad([
      { seriesId: 'A_B_C', title: 'Manufacturing', surveyAbbr: 'AP', seasonal: false },
    ]);
    expect((await svc.search(search('A_B_C'))).series[0]?.seriesId).toBe('A_B_C');
    const terms = ['m', ...Array.from({ length: 31 }, (_, i) => `zz${i}`)];
    expect((await svc.search(search(`${terms.join(' ')} a b c`))).series[0]?.seriesId).toBe(
      'A_B_C',
    );
    expect(await svc.search(search('m m m m'))).toEqual(await svc.search(search('m m')));
  });

  it.each(['m', 'm m', 'u.s. city', 'manufactur', 'seha rent'])(
    'retains prefix and ID-fragment recall for %j (characterization)',
    async (query) => {
      const svc = await seedAndLoad([
        {
          seriesId: 'CUSR0000SEHA',
          title: 'Manufacturing rent in U.S. city average',
          surveyAbbr: 'CU',
          seasonal: true,
        },
      ]);
      expect((await svc.search(search(query))).series.map((s) => s.seriesId)).toEqual([
        'CUSR0000SEHA',
      ]);
    },
  );

  it.each<TextShape>([
    ['one long line ending in a break', (n) => `${repeatTo('za', n - 2)}\ny`],
    ['line breaks throughout', (n) => repeatTo(' a\r\n', n)],
    ['a long digit run', (n) => '1'.repeat(n)],
  ])('keeps token-mode scans linear in thread CPU time on a title of %s', async (label, text) => {
    // One indexed row per title length, seeded by the untimed first search of each.
    const services = new Map<string, Promise<BlsCatalogService>>();
    const serviceFor = (title: string) => {
      let svc = services.get(title);
      if (!svc) {
        svc = seedAndLoad([
          { seriesId: 'CES0000000001', title, surveyAbbr: 'AP', seasonal: false },
        ]);
        services.set(title, svc);
      }
      return svc;
    };
    try {
      await expectLinearCpuTimeAsync(
        async (title) => (await serviceFor(title)).search(search('a b c')),
        text,
        label,
        50,
      );
    } finally {
      for (const svc of services.values()) await (await svc).shutdown();
    }
  });
});

describe('BlsCatalogService.search — long and repetitive queries (#92)', () => {
  /** An items-only row that scores 3, a row matching only "all" (2), and the CES headline. */
  const ROWS: CatalogSeries[] = [
    {
      seriesId: 'TEST_ITEMS',
      title: 'Items index',
      surveyAbbr: 'AP',
      seasonal: false,
      itemName: 'Items',
    },
    { seriesId: 'TEST_ALL', title: 'All data series', surveyAbbr: 'AP', seasonal: false },
    {
      seriesId: 'CES0000000001',
      title: 'All employees, thousands, total nonfarm, seasonally adjusted',
      surveyAbbr: 'CE',
      seasonal: true,
      itemName: 'Total nonfarm',
    },
  ];
  const idsFor = async (svc: BlsCatalogService, query: string, area?: string) =>
    (
      await svc.search(search(query, { limit: 50, ...(area !== undefined && { area }) }))
    ).series.map((s) => s.seriesId);

  it('scores a repeated token once: "all all all items" ranks as "all items"', async () => {
    const svc = await seedAndLoad(ROWS);
    const once = await idsFor(svc, 'all items');
    expect(once).toEqual(['TEST_ITEMS', 'TEST_ALL', 'CES0000000001']);
    expect(await idsFor(svc, 'all all all items')).toEqual(once);
    expect(await idsFor(svc, `${'all '.repeat(800)}items`)).toEqual(once);
  });

  it('keeps the headline gate on distinct tokens: repeating "all" earns CES no boost', async () => {
    const svc = await seedAndLoad(ROWS);
    const result = await svc.search(search('all all all items'));
    expect(result.series.at(-1)?.seriesId).toBe('CES0000000001');
  });

  it('scores the first 32 distinct tokens and ignores the rest', async () => {
    const svc = await seedAndLoad([
      { seriesId: 'TEST_W31', title: 'Word w31 row', surveyAbbr: 'AP', seasonal: false },
      { seriesId: 'TEST_W32', title: 'Word w32 row', surveyAbbr: 'AP', seasonal: false },
    ]);
    // Two-digit words, so no token is a word-start prefix of another ("w3" of "w32").
    const words = Array.from({ length: 40 }, (_, i) => `w${String(i).padStart(2, '0')}`);
    // Repeats before the cap do not use it up: w00 twice still leaves w31 the 32nd distinct token.
    const ids = await idsFor(svc, ['w00', ...words].join(' '));
    expect(ids).toEqual(['TEST_W31']);
  });

  const distinct = (n: number, gap = ' ') => Array.from({ length: n }, (_, i) => `w${i}`).join(gap);

  it.each<[string, string]>([
    ['5,000 distinct tokens', distinct(5_000)],
    ['5,000 distinct tokens on one line ending in a break', `${distinct(5_000)}\ny`],
    ['5,000 distinct tokens between line breaks', distinct(5_000, '\r\n')],
    ['one token 5,000 times', 'all '.repeat(5_000)],
    // Each scored plural adds its singular to the candidate query and the rescore (#137).
    [
      '5,000 distinct plural tokens whose singulars match',
      Array.from({ length: 5_000 }, (_, i) => `w${i + 100}s`).join(' '),
    ],
  ])(
    'stays bounded in time however many distinct tokens the query holds: %s',
    async (label, query) => {
      const svc = await seedAndLoad(
        Array.from({ length: 2_000 }, (_, i) => ({
          seriesId: `TEST_BOUND${String(i).padStart(4, '0')}`,
          title: `Series w${i} a${i % 7} b${i % 11} all items`,
          surveyAbbr: 'AP',
          seasonal: false,
        })),
      );
      // Scoring reads the first 32 distinct tokens, so the query costs about what 32 do.
      const { growth, ms } = await cpuPairAsync((q) => svc.search(search(q)), distinct(32), query);
      expect(growth, `${label}: CPU growth over 32 distinct tokens`).toBeLessThan(8);
      expect(ms, `${label}: CPU ms per search`).toBeLessThan(250);
    },
  );

  it('matches nothing for an area longer than any indexed text, without a SQLite error', async () => {
    const svc = await seedAndLoad(ROWS);
    const area = 'a'.repeat(60_000);
    expect(await idsFor(svc, 'all items', area)).toEqual([]);
    // An exact SeriesID still scores before the area gate, as it does for any area.
    expect(await idsFor(svc, 'TEST_ITEMS', area)).toEqual(['TEST_ITEMS']);
  });
});

// ---------------------------------------------------------------------------
// OEWS SeriesIDs composed from the OE code tables (#119)
// ---------------------------------------------------------------------------

const SEATTLE_RN_IDS = [
  'OEUM004266000000029114103',
  'OEUS530000000000029114103',
  'OEUN000000000000029114103',
];

/** One indexed OE row per area, as the opt-in harvest decodes them from `oe.series`. */
const OE_SERIES = tsv(
  [
    'series_id',
    'seasonal',
    'areatype_code',
    'industry_code',
    'occupation_code',
    'datatype_code',
    'state_code',
    'area_code',
    'sector_code',
    'series_title',
    'footnote_codes',
    'begin_year',
    'begin_period',
    'end_year',
    'end_period',
  ],
  [
    'OEUM004266000000029114103',
    'U',
    'M',
    '000000',
    '291141',
    '03',
    '53',
    '0042660',
    '-',
    'Hourly mean wage for Registered Nurses in All Industries in Seattle-Tacoma-Bellevue, WA',
    '',
    '2025',
    'A01',
    '2025',
    'A01',
  ],
  [
    'OEUN000000000000029114103',
    'U',
    'N',
    '000000',
    '291141',
    '03',
    '00',
    '0000000',
    '-',
    'Hourly mean wage for Registered Nurses in All Industries in the United States',
    '',
    '2025',
    'A01',
    '2025',
    'A01',
  ],
);

describe('BlsCatalogService — OEWS composition from the OE code tables (#119)', () => {
  /** Harvest a fresh index at `path` from `files` (one load, every download once). */
  async function harvestAt(
    path: string,
    files: Record<string, string>,
    includeOes = false,
  ): Promise<{ svc: BlsCatalogService; requested: string[]; warnings: string[] }> {
    const served = serveLabstat(files);
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, includeOes);
    await svc.load(1);
    return { svc, ...served };
  }

  const nurses = (opts: { survey?: string; area?: string } = { survey: 'OE', area: 'Seattle' }) =>
    searchInput('registered nurses hourly mean wage', opts);

  it('harvests the OE code tables by default, never oe.series, and composes under survey OE', async () => {
    const { svc, requested } = await harvestFrom({ ...JT_FILES, ...OE_TABLE_FILES });
    expect(requested).toEqual(expect.arrayContaining(['oe.area', 'oe.occupation', 'oe.datatype']));
    expect(requested.filter((f) => f === 'oe.series' || f.startsWith('oe.data.'))).toEqual([]);

    const result = await svc.search(nurses());
    expect(result.composed).toBe(true);
    expect(result.series.slice(0, 3).map((s) => s.seriesId)).toEqual(SEATTLE_RN_IDS);
    expect(result.series.every((s) => s.composed === true && s.surveyAbbr === 'OE')).toBe(true);
    expect(result.series[0]).not.toHaveProperty('startYear');
    await svc.shutdown();
  });

  it('keeps the stored tables across a restart, and when a later download fails', async () => {
    const path = join(tmpDir, `oews-${dbCounter++}.db`);
    const first = await harvestAt(path, { ...JT_FILES, ...OE_TABLE_FILES });
    await first.svc.shutdown();
    vi.restoreAllMocks();

    // The other surveys failed, so the restart re-harvests every survey and the
    // tables; oe.occupation now answers 503 and the stored set stays in force.
    const files: Record<string, string> = { ...JT_FILES, ...OE_TABLE_FILES };
    const warnings: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      warnings.push(String(chunk));
      return true;
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const file = String(url).slice(String(url).lastIndexOf('/') + 1);
      if (file === 'oe.occupation') return Promise.resolve(new Response('busy', { status: 503 }));
      const body = files[file];
      return Promise.resolve(
        body === undefined ? new Response('', { status: 404 }) : new Response(body),
      );
    });
    const restarted = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);
    await restarted.load(1);
    expect(warnings.join('')).toContain(
      'OE code tables not refreshed (oe.occupation: HTTP 503) — the stored tables are kept;',
    );
    const result = await restarted.search(nurses());
    expect(result.series.slice(0, 3).map((s) => s.seriesId)).toEqual(SEATTLE_RN_IDS);
    await restarted.shutdown();
  });

  it('keeps a structurally unusable table set out, keeping the stored one', async () => {
    const { svc, warnings } = await harvestFrom({
      ...JT_FILES,
      ...OE_TABLE_FILES,
      'oe.area': '<html><body>Access Denied</body></html>\n',
    });
    expect(warnings.join('')).toContain(
      'OE code tables not refreshed (a table lacks a required column or has no usable rows) — the stored tables are kept;',
    );
    const result = await svc.search(nurses());
    expect(result.composed).toBeUndefined();
    expect(result.total).toBe(0);
    await svc.shutdown();
  });

  it('composes nothing while no tables are stored', async () => {
    const { svc } = await harvestFrom(JT_FILES);
    const result = await svc.search(nurses());
    expect(result).toEqual({ series: [], total: 0, capped: false });
    await svc.shutdown();
  });

  it('returns no composed row for an unscoped query, but decodes an exact OE SeriesID', async () => {
    const { svc } = await harvestFrom({ ...JT_FILES, ...OE_TABLE_FILES });
    const unscoped = await svc.search(nurses({}));
    expect(unscoped.composed).toBeUndefined();
    expect(unscoped.series.filter((s) => s.composed)).toEqual([]);

    const exact = await svc.search(searchInput('OEUM004266000000029114103'));
    expect(exact.series.map((s) => [s.seriesId, s.composed])).toEqual([
      ['OEUM004266000000029114103', true],
    ]);
    const unknown = await svc.search(searchInput('OEUM009999900000029114103'));
    expect(unknown.series).toEqual([]);
    expect(unknown.composed).toBeUndefined();
    await svc.shutdown();
  });

  it('serves only indexed OE rows, composing nothing, once the opt-in has indexed OE', async () => {
    const { svc } = await harvestFrom(
      { ...JT_FILES, ...OE_TABLE_FILES, 'oe.series': OE_SERIES },
      { includeOes: true },
    );
    expect(svc.indexedSurveys).toContain('OE');
    const result = await svc.search(nurses());
    expect(result.composed).toBeUndefined();
    expect(result.series.map((s) => [s.seriesId, s.composed])).toEqual([
      ['OEUM004266000000029114103', undefined],
    ]);
    const exact = await svc.search(searchInput('OEUS530000000000029114103', { survey: 'OE' }));
    expect(exact.series).toEqual([]);
    await svc.shutdown();
  });

  it('composes under the opt-in while its OE harvest has indexed no rows', async () => {
    const { svc } = await harvestFrom({ ...JT_FILES, ...OE_TABLE_FILES }, { includeOes: true });
    expect(svc.indexedSurveys).not.toContain('OE');
    const result = await svc.search(nurses());
    expect(result.series.slice(0, 3).map((s) => s.seriesId)).toEqual(SEATTLE_RN_IDS);
    await svc.shutdown();
  });

  it('requests each OE code table once when the opt-in OE harvest already read it', async () => {
    const path = join(tmpDir, `oews-reuse-${dbCounter++}.db`);
    const { svc, requested } = await harvestAt(
      path,
      { ...JT_FILES, ...OE_TABLE_FILES, 'oe.series': OE_SERIES },
      true,
    );
    expect(svc.indexedSurveys).toContain('OE');
    expect(requested.filter((f) => f.startsWith('oe.')).sort()).toEqual([
      'oe.area',
      'oe.datatype',
      'oe.occupation',
      'oe.series',
    ]);
    expect(svc.storedOewsTables?.areas.get('0042660')?.name).toBe('Seattle-Tacoma-Bellevue, WA');
    await svc.shutdown();
    vi.restoreAllMocks();

    // The reused bodies were stored: a restart whose downloads all fail still holds them.
    serveLabstat({});
    const restarted = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, true);
    await restarted.load(1);
    expect(restarted.storedOewsTables?.areas.get('0042660')?.name).toBe(
      'Seattle-Tacoma-Bellevue, WA',
    );
    await restarted.shutdown();
  });

  it('re-harvests a fresh version-4 index once, gaining the tables (CATALOG_INDEX_VERSION bump)', async () => {
    const path = join(tmpDir, `v4-${dbCounter++}.db`);
    const v4 = sqliteMirrorStore({
      path,
      version: 4,
      table: 'bls_catalog',
      primaryKey: 'series_id',
      columns: {
        series_id: 'TEXT',
        title: 'TEXT',
        survey_abbr: 'TEXT',
        area_name: 'TEXT',
        item_name: 'TEXT',
        seasonal: 'INTEGER',
        frequency: 'TEXT',
        start_year: 'INTEGER',
        end_year: 'INTEGER',
        end_period: 'TEXT',
      },
      fts: ['series_id', 'title', 'area_name', 'item_name'],
      indexes: [{ columns: ['survey_abbr'] }, { columns: ['seasonal'] }],
    });
    await v4.applyBatch(
      [toMirrorRow({ seriesId: 'JTOLD', title: 'Old', surveyAbbr: 'JT', seasonal: true })],
      [],
    );
    await v4.writeState({
      status: 'complete',
      completedAt: new Date().toISOString(),
      total: 1,
      checkpoint: catalogSurveyList(false),
    });
    await v4.close();

    const { svc, requested } = await harvestAt(path, { ...JT_FILES, ...OE_TABLE_FILES });
    expect(requested).toEqual(expect.arrayContaining(['jt.series', 'oe.area']));
    const result = await svc.search(nurses());
    expect(result.series[0]?.seriesId).toBe(SEATTLE_RN_IDS[0]);
    await svc.shutdown();
  });
});

describe('BlsCatalogService.load — the OE code tables on the refresh schedule (#119)', () => {
  const HOUR = 3_600_000;
  const T0 = Date.parse('2026-10-01T00:00:00Z');
  const OE_FILES = Object.keys(OE_TABLE_FILES);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Serve every configured survey one decodable row and the OE tables from the
   * fixtures, except the files `failing` names (HTTP 503) — mutable between
   * checks. A `.series` body names every key column the table requests so far
   * have: a survey's tables are requested before its `.series` file.
   */
  function serveCatalog(): { requested: string[]; lines: string[]; failing: Set<string> } {
    const requested: string[] = [];
    const lines: string[] = [];
    const failing = new Set<string>();
    const keys = new Set([
      'industry_code',
      'product_code',
      'group_code',
      'item_code',
      'comp_code',
      'data_type_code',
    ]);
    const row = (columns: string[]) => columns.map(() => 'x').join('\t');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const file = String(url).slice(String(url).lastIndexOf('/') + 1);
      requested.push(file);
      if (failing.has(file)) return new Response('busy', { status: 503 });
      const oe = OE_TABLE_FILES[file];
      if (oe !== undefined) return new Response(oe);
      const [abbr = '', table = ''] = file.split('.');
      if (table !== 'series') {
        keys.add(`${table}_code`);
        const header = [...keys];
        return new Response(`${header.join('\t')}\tlabel_text\n${row(header)}\tDecoded\n`);
      }
      const header = [...keys];
      return new Response(
        `series_id\tseries_title\tseasonal\t${header.join('\t')}\n${abbr.toUpperCase()}NEW\tSeries ${abbr}\tS\t${row(header)}\n`,
      );
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    return { requested, lines, failing };
  }

  async function check(svc: BlsCatalogService, requested: string[]): Promise<string[]> {
    const before = requested.length;
    await svc.load(1);
    return requested.slice(before);
  }

  async function stateOf(path: string) {
    const store = createCatalogStore(path);
    const state = await store.readState();
    await store.close();
    return state;
  }

  it('retries failed tables alone with backoff, without holding the index incomplete', async () => {
    const path = join(tmpDir, `oe-sched-${dbCounter++}.db`);
    const { requested, lines, failing } = serveCatalog();
    failing.add('oe.datatype');
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);
    await svc.load(1); // check 1: every survey and the tables; the tables fail
    expect(svc.indexedSurveys.length).toBeGreaterThan(0);
    expect((await stateOf(path)).status).toBe('complete');
    expect(lines.filter((l) => l.includes('OE code tables'))).toEqual([
      '[bls-labor-mcp-server] Catalog: OE code tables not refreshed (oe.datatype: HTTP 503) — the stored tables are kept; next retry at the next hourly check.\n',
    ]);

    expect((await check(svc, requested)).sort()).toEqual([...OE_FILES].sort()); // check 2
    expect(await check(svc, requested)).toEqual([]); // check 3: backing off
    failing.clear();
    expect((await check(svc, requested)).sort()).toEqual([...OE_FILES].sort()); // check 4
    expect(await stateOf(path)).toMatchObject({ status: 'complete' });
    expect(await check(svc, requested)).toEqual([]);
    const composed = await svc.search(
      searchInput('registered nurses hourly mean wage', { survey: 'OE', area: 'Seattle' }),
    );
    expect(composed.series[0]?.seriesId).toBe('OEUM004266000000029114103');
    await svc.shutdown();
  });

  it('refreshes the tables with the index when the TTL lapses, and seeds them current on restart', async () => {
    const path = join(tmpDir, `oe-ttl-${dbCounter++}.db`);
    const { requested } = serveCatalog();
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);
    await svc.load(1);
    expect(await stateOf(path)).toMatchObject({ status: 'complete' });
    expect(await check(svc, requested)).toEqual([]);
    await svc.shutdown();

    const restarted = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);
    expect(await check(restarted, requested)).toEqual([]);
    vi.setSystemTime(T0 + 169 * HOUR);
    const lapsed = await check(restarted, requested);
    expect(lapsed).toEqual(expect.arrayContaining([...OE_FILES, 'jt.series']));
    await restarted.shutdown();
  });

  it('retries the tables at the first check after a restart when none are stored', async () => {
    const path = join(tmpDir, `oe-restart-${dbCounter++}.db`);
    const { requested, failing } = serveCatalog();
    failing.add('oe.datatype');
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);
    await svc.load(1); // every survey succeeds, so the state is complete; the tables fail
    expect(await stateOf(path)).toMatchObject({ status: 'complete' });
    expect(svc.storedOewsTables).toBeUndefined();
    await svc.shutdown();

    failing.clear();
    const restarted = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);
    expect((await check(restarted, requested)).sort()).toEqual([...OE_FILES].sort());
    expect(restarted.storedOewsTables).toBeDefined();
    await restarted.shutdown();
  });
});

describe('BlsCatalogService.searchCoverage (#121)', () => {
  const ROWS: CatalogSeries[] = [
    { seriesId: 'CES0000000001', title: 'All employees', surveyAbbr: 'CE', seasonal: true },
    { seriesId: 'CES0500000001', title: 'Total private', surveyAbbr: 'CE', seasonal: true },
    { seriesId: 'CUUR0000SA0', title: 'All items', surveyAbbr: 'CU', seasonal: false },
    { seriesId: 'LNS14000000', title: 'Unemployment rate', surveyAbbr: 'LN', seasonal: true },
  ];

  /**
   * An index holding `rows` whose stored harvest is incomplete, so the first
   * check retries everything: LABSTAT serves `files` and 404s the rest.
   */
  async function loadWith(rows: CatalogSeries[], files: Record<string, string>) {
    const path = join(tmpDir, `coverage-${dbCounter++}.db`);
    const store = createCatalogStore(path);
    await store.applyBatch(rows.map(toMirrorRow), []);
    await store.writeState({ status: 'error', total: rows.length });
    await store.close();
    const served = serveLabstat(files);
    const svc = new BlsCatalogService(LABSTAT_URL, 'ua/1.0', path, 168, false);
    await svc.load(1);
    return { svc, path, ...served };
  }

  it('marks indexed surveys with their counts, OE composed, and every other survey none', async () => {
    const { svc } = await loadWith(ROWS, OE_TABLE_FILES);
    expect(svc.searchCoverage('CE')).toEqual({ searchCoverage: 'indexed', seriesIndexed: 2 });
    expect(svc.searchCoverage('cu')).toEqual({ searchCoverage: 'indexed', seriesIndexed: 1 });
    expect(svc.searchCoverage('LN')).toEqual({ searchCoverage: 'indexed', seriesIndexed: 1 });
    expect(svc.searchCoverage('OE')).toEqual({ searchCoverage: 'composed' });
    expect(svc.searchCoverage('EN')).toEqual({ searchCoverage: 'none' });
    await svc.shutdown();
  });

  it('marks OE none while no tables are stored', async () => {
    const { svc } = await loadWith(ROWS, {});
    expect(svc.searchCoverage('OE')).toEqual({ searchCoverage: 'none' });
    await svc.shutdown();
  });

  it('reports nothing before the first load completes', async () => {
    serveLabstat({});
    const svc = new BlsCatalogService(
      LABSTAT_URL,
      'ua/1.0',
      join(tmpDir, `cold-${dbCounter++}.db`),
    );
    expect(svc.searchCoverage('CE')).toBeUndefined();
    const loading = svc.load(1);
    expect(svc.searchCoverage('CE')).toBeUndefined();
    await loading;
    await svc.shutdown();
  });

  it('marks every survey none, OE included, over a loaded but empty index', async () => {
    const { svc } = await harvestFrom(OE_TABLE_FILES);
    expect(svc.readiness.status).toBe('unavailable');
    expect(svc.searchCoverage('OE')).toEqual({ searchCoverage: 'none' });
    expect(svc.searchCoverage('CE')).toEqual({ searchCoverage: 'none' });
    await svc.shutdown();
  });

  it('keeps a failed survey indexed with its stored count, and updates counts after a harvest', async () => {
    const { svc } = await loadWith(ROWS, { ...OE_TABLE_FILES, ...JT_FILES });
    // CE's refresh 404ed: its two stored rows remain, and JT's harvest added eleven.
    expect(svc.searchCoverage('CE')).toEqual({ searchCoverage: 'indexed', seriesIndexed: 2 });
    expect(svc.searchCoverage('JT')).toEqual({ searchCoverage: 'indexed', seriesIndexed: 11 });
    expect(svc.indexedSurveys).toEqual(['CE', 'CU', 'JT', 'LN']);
    await svc.shutdown();
  });

  it('reads cached counts: a call runs no catalog query', async () => {
    const { svc } = await loadWith(ROWS, OE_TABLE_FILES);
    const store = (svc as unknown as { store: ReturnType<typeof createCatalogStore> }).store;
    const spies = (['raw', 'count', 'query', 'getByIds', 'readState'] as const).map((m) =>
      vi.spyOn(store, m),
    );
    for (const abbr of ['CE', 'OE', 'EN', 'JT']) svc.searchCoverage(abbr);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    await svc.shutdown();
  });
});

describe('unpublishedOewsHint (#119)', () => {
  const METRO = 'OEUM004266000000029114103';
  const LEAD = 'BLS leaves many OEWS occupation–area cells unpublished; request';
  const TAIL = 'for the same occupation and data type.';

  /** Initialize the catalog singleton over a fresh index harvested from `files`. */
  async function initFrom(files: Record<string, string>): Promise<void> {
    vi.stubEnv('BLS_CATALOG_DB_PATH', join(tmpDir, `hint-${dbCounter++}.db`));
    resetServerConfig();
    serveLabstat(files);
    initBlsCatalogService({} as AppConfig, {} as StorageService);
    await getBlsCatalogService().load(1);
  }

  afterEach(async () => {
    await shutdownBlsCatalogService();
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('names the national row alone while the catalog is not initialized', () => {
    expect(unpublishedOewsHint(METRO)).toBe(
      `${LEAD} the national row OEUN000000000000029114103 ${TAIL}`,
    );
  });

  it('names the state row, then the national row, once the catalog stores the OE code tables', async () => {
    await initFrom({ ...JT_FILES, ...OE_TABLE_FILES });
    expect(unpublishedOewsHint(METRO)).toBe(
      `${LEAD} the state row OEUS530000000000029114103 or the national row OEUN000000000000029114103 ${TAIL}`,
    );
  });

  it('names the national row alone when the initialized catalog stores no tables', async () => {
    await initFrom(JT_FILES);
    expect(getBlsCatalogService().storedOewsTables).toBeUndefined();
    expect(unpublishedOewsHint(METRO)).toBe(
      `${LEAD} the national row OEUN000000000000029114103 ${TAIL}`,
    );
  });

  it('has none for a national OEWS ID, a subnational-only data type at state level, or another survey', () => {
    expect(unpublishedOewsHint('OEUN000000000000029114103')).toBeUndefined();
    expect(unpublishedOewsHint('OEUS530000000000029114116')).toBeUndefined();
    expect(unpublishedOewsHint('LNS14000000')).toBeUndefined();
  });
});
