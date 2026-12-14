/**
 * @fileoverview End-to-end tests for bls_search_series over a real seeded
 * SQLite catalog: the service loads a pre-built index (warm path, no harvest;
 * the OES opt-in case re-harvests and every download fails) and the tool runs
 * through `runToolContract`, so the filter normalization, the SQL candidate
 * query, the rescore, offset paging, and the enrichment notices all run for
 * real on both `structuredContent` and `content[]`.
 * @module tests/tools/bls-search-series.catalog.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { blsSearchSeriesTool } from '@/mcp-server/tools/definitions/bls-search-series.tool.js';
import {
  catalogSurveyAbbrs,
  catalogSurveyList,
  createCatalogStore,
  getBlsCatalogService,
  initBlsCatalogService,
  shutdownBlsCatalogService,
} from '@/services/bls-catalog/bls-catalog-service.js';
import type { CatalogSeries } from '@/services/bls-catalog/types.js';
import { quotedText } from '../fixtures/markdown-read-back.js';
import { OE_TABLE_FILES } from '../services/bls-catalog/oews-fixtures.js';

/** `initBlsCatalogService` takes the core handles positionally and reads neither. */
const coreConfig = {} as AppConfig;
const coreStorage = {} as StorageService;

interface SearchStructured {
  areaFilter?: string;
  cap?: number;
  capped: boolean;
  catalogSize: number;
  limitApplied: number;
  nextOffset?: number;
  notice?: string;
  offsetApplied?: number;
  series: Array<{
    seriesId: string;
    area?: string;
    composed?: boolean;
    frequency?: string;
    startYear?: number;
    endYear?: number;
    endPeriod?: string;
    item?: string;
    seasonal: string;
    survey: string;
  }>;
  shown?: number;
  surveyFilter?: string;
  totalCount: number;
  truncated?: boolean;
}

const pad = (n: number, width = 4) => String(n).padStart(width, '0');

/** 120 national LN rows that all match "unemployment rate", ranked by bm25 then insertion. */
const LN_ROWS: CatalogSeries[] = Array.from({ length: 120 }, (_, i) => ({
  seriesId: `LNTEST${pad(i)}`,
  title: `Unemployment rate, test group ${i}`,
  surveyAbbr: 'LN',
  seasonal: i % 2 === 0,
}));

/**
 * 1,001 decoys that outrank the Seattle rows on bm25 for "unemployment rate" —
 * the term-frequency-heavy titles fill the whole 1,000-row candidate window.
 */
const DECOYS: CatalogSeries[] = Array.from({ length: 1001 }, (_, i) => ({
  seriesId: `LADECOY${pad(i, 5)}`,
  title: `Unemployment rate unemployment rate ${i}`,
  surveyAbbr: 'LA',
  seasonal: false,
}));

const SEATTLE_ROWS: CatalogSeries[] = [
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
  {
    seriesId: 'LASST530000000000003',
    title: 'Unemployment Rate: Washington (S)',
    surveyAbbr: 'LA',
    seasonal: true,
    areaName: 'Washington',
  },
];

const CU_ROWS: CatalogSeries[] = [
  {
    seriesId: 'CUUR0000SA0',
    title: 'All items in U.S. city average, all urban consumers, not seasonally adjusted',
    surveyAbbr: 'CU',
    seasonal: false,
    areaName: 'U.S. city average',
    itemName: 'All items',
  },
  {
    seriesId: 'CUURS49DSA0',
    title: 'All items in Seattle-Tacoma-Bellevue, WA, all urban consumers, not seasonally adjusted',
    surveyAbbr: 'CU',
    seasonal: false,
    areaName: 'Seattle-Tacoma-Bellevue, WA',
    itemName: 'All items',
  },
];

const CE_ROWS: CatalogSeries[] = [
  {
    seriesId: 'CES0000000001',
    title: 'All employees, thousands, total nonfarm, seasonally adjusted',
    surveyAbbr: 'CE',
    seasonal: true,
    itemName: 'Total nonfarm',
  },
  // No decoded area: only its title carries the place name.
  {
    seriesId: 'CETESTSEA01',
    title: 'Insured unemployment rate, Seattle area test series',
    surveyAbbr: 'CE',
    seasonal: false,
  },
];

const ALL_ROWS = [...LN_ROWS, ...DECOYS, ...SEATTLE_ROWS, ...CU_ROWS, ...CE_ROWS];

/** Survey codes present in the seeded index. */
const INDEXED = 'CE, CU, LA, LN';

let tmpDir: string;

async function seedCatalog(dbPath: string, rows: CatalogSeries[]): Promise<void> {
  const store = createCatalogStore(dbPath);
  await store.applyBatch(
    rows.map((s) => ({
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
    })),
    [],
  );
  await store.writeState({
    status: 'complete',
    completedAt: new Date().toISOString(),
    total: rows.length,
    checkpoint: catalogSurveyList(false),
  });
  await store.close();
}

/**
 * URLs the service fetched since the last `startService()`. Kept here because
 * Vitest clears a spy's call history before each test, which would hide a
 * fetch made in `beforeAll`.
 */
const fetched: string[] = [];

/**
 * Point the service at a freshly seeded index and load it. The index holds no
 * OE code tables, so the load requests them; every fetch rejects, and none is stored.
 */
async function startService(
  env: Record<string, string> = {},
  rows: CatalogSeries[] = ALL_ROWS,
): Promise<void> {
  tmpDir = await mkdtemp(join(tmpdir(), 'bls-search-catalog-'));
  const dbPath = join(tmpDir, 'catalog.db');
  await seedCatalog(dbPath, rows);
  resetServerConfig();
  vi.stubEnv('BLS_CATALOG_DB_PATH', dbPath);
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  fetched.length = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    fetched.push(String(url));
    return Promise.reject(new Error('unmocked fetch'));
  });
  initBlsCatalogService(coreConfig, coreStorage);
  await getBlsCatalogService().load(1);
}

async function stopService(): Promise<void> {
  await shutdownBlsCatalogService();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetServerConfig();
  await rm(tmpDir, { recursive: true, force: true });
}

/** Run the tool on raw arguments — deliberately untyped, so invalid shapes reach the schema. */
async function call(args: { query: string; [key: string]: unknown }) {
  const input = args as Parameters<typeof runToolContract<typeof blsSearchSeriesTool>>[1];
  const result = await runToolContract(blsSearchSeriesTool, input, {
    context: { errors: blsSearchSeriesTool.errors },
  });
  const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  return { result, structured: result.structuredContent as SearchStructured, text };
}

const ids = (s: SearchStructured) => s.series.map((x) => x.seriesId);

describe('bls_search_series over a seeded catalog', () => {
  beforeAll(() => startService());
  afterAll(() => stopService());

  it('loads the seeded index, fetching only the OE code tables it does not hold', () => {
    expect(getBlsCatalogService().totalSeries).toBe(ALL_ROWS.length);
    expect(fetched.map((u) => u.slice(u.lastIndexOf('/') + 1)).sort()).toEqual([
      'oe.area',
      'oe.datatype',
      'oe.occupation',
    ]);
    expect(getBlsCatalogService().storedOewsTables).toBeUndefined();
  });

  describe('offset omitted (characterization)', () => {
    it.each([0, 50, 100, 150])(
      'clamps oversized pages at offset %i without losing paging guidance',
      async (offset) => {
        const { structured, text } = await call({
          query: 'unemployment rate',
          survey: 'LN',
          limit: 500,
          offset,
        });
        expect(structured.limitApplied).toBe(50);
        expect(structured.series).toHaveLength(offset === 150 ? 0 : offset === 100 ? 20 : 50);
        expect(structured.notice).toContain('Requested limit=500; applied limit=50.');
        expect(text).toContain('Requested limit=500; applied limit=50.');
        if (offset === 0 || offset === 50) expect(structured.nextOffset).toBe(offset + 50);
        else expect(structured.nextOffset).toBeUndefined();
        if (offset === 150) expect(text).toContain('past the last');
      },
    );

    it('returns the first page with total, truncation, shown, and cap', async () => {
      const { structured } = await call({ query: 'unemployment rate', survey: 'LN' });
      expect(structured.series).toHaveLength(10);
      expect(ids(structured)).toEqual(LN_ROWS.slice(0, 10).map((s) => s.seriesId));
      expect(structured.totalCount).toBe(120);
      expect(structured.truncated).toBe(true);
      expect(structured.shown).toBe(10);
      expect(structured.cap).toBe(10);
      expect(structured.capped).toBe(false);
      expect(structured.surveyFilter).toBe('LN');
    });

    it('returns a complete list with no truncation fields', async () => {
      const { structured } = await call({ query: 'all items', survey: 'CU' });
      expect(ids(structured).sort()).toEqual(['CUUR0000SA0', 'CUURS49DSA0']);
      expect(structured.totalCount).toBe(2);
      expect(structured.truncated).toBeUndefined();
      expect(structured.notice).toBeUndefined();
    });
  });

  describe('survey/area normalization (#70)', () => {
    it.each(['', ' ', '   '])(
      'treats survey %j as absent: same result, no echo',
      async (survey) => {
        const omitted = await call({ query: 'all items' });
        const blank = await call({ query: 'all items', survey });
        expect(ids(blank.structured)).toEqual(ids(omitted.structured));
        expect(blank.structured.totalCount).toBe(omitted.structured.totalCount);
        expect(blank.structured).not.toHaveProperty('surveyFilter');
        expect(blank.text).not.toContain('surveyFilter');
      },
    );

    it.each(['', ' ', '   '])('treats area %j as absent: same result, no echo', async (area) => {
      const omitted = await call({ query: 'unemployment rate' });
      const blank = await call({ query: 'unemployment rate', area });
      expect(ids(blank.structured)).toEqual(ids(omitted.structured));
      expect(blank.structured.totalCount).toBe(omitted.structured.totalCount);
      expect(blank.structured).not.toHaveProperty('areaFilter');
      expect(blank.text).not.toContain('areaFilter');
    });

    it.each([' CU ', 'cu', ' cu '])('applies survey %j as CU and echoes "CU"', async (survey) => {
      const canonical = await call({ query: 'all items', survey: 'CU' });
      const padded = await call({ query: 'all items', survey });
      expect(padded.structured.series.length).toBeGreaterThan(0);
      expect(ids(padded.structured)).toEqual(ids(canonical.structured));
      expect(padded.structured.totalCount).toBe(canonical.structured.totalCount);
      expect(padded.structured.surveyFilter).toBe('CU');
      expect(padded.text).toContain('**surveyFilter:** `CU`');
    });

    it('applies a padded area as its trimmed value and echoes the trimmed value', async () => {
      const canonical = await call({ query: 'unemployment rate', area: 'Seattle' });
      const padded = await call({ query: 'unemployment rate', area: ' Seattle ' });
      expect(padded.structured.series.length).toBeGreaterThan(0);
      expect(ids(padded.structured)).toEqual(ids(canonical.structured));
      expect(padded.structured.totalCount).toBe(canonical.structured.totalCount);
      expect(padded.structured.areaFilter).toBe('Seattle');
    });

    it('never gives the remove-the-filter notice for a blank filter', async () => {
      const { structured, text } = await call({ query: 'zzzqqq', survey: '  ', area: '' });
      expect(structured.series).toEqual([]);
      expect(structured.notice).not.toContain('Try removing');
      expect(structured.notice).toContain('Try broadening the query');
      expect(text).not.toContain('Try removing');
    });
  });

  describe('offset paging (#62)', () => {
    const unpaged = LN_ROWS.map((s) => s.seriesId);

    it('offset 0 returns the same series, totalCount, and truncated as omitting it', async () => {
      const omitted = await call({ query: 'unemployment rate', survey: 'LN', limit: 50 });
      const zero = await call({ query: 'unemployment rate', survey: 'LN', limit: 50, offset: 0 });
      expect(ids(zero.structured)).toEqual(ids(omitted.structured));
      expect(zero.structured.totalCount).toBe(omitted.structured.totalCount);
      expect(zero.structured.truncated).toBe(omitted.structured.truncated);
      expect(zero.structured.offsetApplied).toBe(0);
      expect(zero.structured.nextOffset).toBe(50);
      expect(zero.structured.notice).toBe(
        'Showing results 1–50 of 120. Pass offset: 50 for the next page.',
      );
    });

    it('pages a mid-list slice with offsetApplied, nextOffset, and next-page guidance on both surfaces', async () => {
      const { structured, text } = await call({
        query: 'unemployment rate',
        survey: 'LN',
        limit: 50,
        offset: 50,
      });
      expect(ids(structured)).toEqual(unpaged.slice(50, 100));
      expect(structured).toMatchObject({
        totalCount: 120,
        offsetApplied: 50,
        nextOffset: 100,
        truncated: true,
        shown: 50,
        cap: 50,
        limitApplied: 50,
      });
      expect(structured.notice).toBe(
        'Showing results 51–100 of 120. Pass offset: 100 for the next page.',
      );
      expect(text).toContain('**50 series returned:**');
      expect(text).toContain('**`LNTEST0050`**');
      expect(text).toContain('Showing results 51–100 of 120. Pass offset: 100 for the next page.');
      expect(text).toContain('**offsetApplied:** 50');
      expect(text).toContain('**nextOffset:** 100');
    });

    it('concatenates pages past the second into the unpaged list with no gaps or duplicates', async () => {
      const pages: string[] = [];
      let offset: number | undefined = 0;
      let calls = 0;
      while (offset !== undefined) {
        const { structured } = await call({
          query: 'unemployment rate',
          survey: 'LN',
          limit: 25,
          offset,
        });
        pages.push(...ids(structured));
        offset = structured.nextOffset;
        calls++;
      }
      expect(calls).toBe(5);
      expect(pages).toEqual(unpaged);
    });

    it('returns totalCount - offset rows on the last page, with no nextOffset or truncation', async () => {
      const { structured, text } = await call({
        query: 'unemployment rate',
        survey: 'LN',
        limit: 50,
        offset: 100,
      });
      expect(ids(structured)).toEqual(unpaged.slice(100));
      expect(structured.series).toHaveLength(20);
      expect(structured.offsetApplied).toBe(100);
      expect(structured).not.toHaveProperty('nextOffset');
      expect(structured).not.toHaveProperty('truncated');
      expect(structured.notice).toBeUndefined();
      expect(text).toContain('**20 series returned:**');
    });

    it('gives a distinct past-the-end notice when offset >= totalCount', async () => {
      for (const offset of [120, 500]) {
        const { structured, text } = await call({
          query: 'unemployment rate',
          survey: 'LN',
          limit: 50,
          offset,
        });
        expect(structured.series).toEqual([]);
        expect(structured.totalCount).toBe(120);
        expect(structured.offsetApplied).toBe(offset);
        expect(structured).not.toHaveProperty('nextOffset');
        expect(structured.notice).toBe(
          `Offset ${offset} is past the last of 120 results. Pass an offset below 120 (offset 0 is the first page).`,
        );
        expect(structured.notice).not.toContain('broaden');
        expect(structured.notice).not.toContain('Try removing');
        expect(text).toContain(`Offset ${offset} is past the last of 120 results.`);
        expect(text).not.toContain('No matching series');
      }
    });

    it('says the pool is capped on the last page of a capped list', async () => {
      const first = await call({ query: 'unemployment rate', survey: 'LA', limit: 50 });
      expect(first.structured.capped).toBe(true);
      const total = first.structured.totalCount;
      const lastOffset = Math.floor((total - 1) / 50) * 50;
      const { structured, text } = await call({
        query: 'unemployment rate',
        survey: 'LA',
        limit: 50,
        offset: lastOffset,
      });
      expect(structured.series).toHaveLength(total - lastOffset);
      expect(structured).not.toHaveProperty('nextOffset');
      expect(structured.notice).toContain('candidate pool is capped');
      expect(structured.notice).toContain('Narrow the query');
      expect(text).toContain('candidate pool is capped');
    });

    it('repairs numeric and boolean strings and omits null optional filters', async () => {
      const canonical = await call({
        query: 'unemployment rate',
        survey: 'LN',
        limit: 5,
        offset: 10,
        seasonal_adjustment: false,
      });
      const repaired = await call({
        query: 'unemployment rate',
        survey: 'LN',
        limit: '5',
        offset: '10',
        seasonal_adjustment: 'false',
        area: null,
      });

      expect(repaired.result.isError).toBeFalsy();
      expect(repaired.structured).toEqual(canonical.structured);
      expect(repaired.text).toEqual(canonical.text);
      expect(repaired.structured).toMatchObject({
        limitApplied: 5,
        offsetApplied: 10,
        seasonalFilter: false,
      });
      expect(repaired.structured.series).toHaveLength(5);
    });

    it.each([-1, 1.5, 'ten'])('rejects offset %j as invalid params', async (offset) => {
      const { result } = await call({ query: 'unemployment rate', offset });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
    });
  });

  describe('surveys outside the index (#64)', () => {
    it.each(['EN', 'en', ' en '])(
      'names the indexed surveys for survey %j instead of blaming the query',
      async (survey) => {
        const { structured, text } = await call({ query: 'employment', survey });
        expect(structured.series).toEqual([]);
        expect(structured.surveyFilter).toBe('EN');
        expect(structured.notice).toBe(
          `Survey EN has no series in the offline catalog index (indexed: ${INDEXED}). Use bls_list_surveys for valid codes; series in other surveys are fetchable by SeriesID via bls_get_series.`,
        );
        expect(text).toContain(`(indexed: ${INDEXED})`);
      },
    );

    it('names BLS_CATALOG_INCLUDE_OES=true for OE while the opt-in is off', async () => {
      const { structured } = await call({ query: 'registered nurses wage', survey: 'OE' });
      expect(structured.notice).toContain('Survey OE has no series in the offline catalog index');
      expect(structured.notice).toContain('BLS_CATALOG_INCLUDE_OES=true');
    });

    it('keeps the filter notice for an indexed survey with no match', async () => {
      const { structured } = await call({ query: 'zzzqqq', survey: 'CE' });
      expect(structured.series).toEqual([]);
      expect(structured.notice).toBe(
        'No matching series found. Try removing the survey/area/seasonal filter or broadening the query.',
      );
    });
  });

  describe('area filter before the candidate cap (#69)', () => {
    it('returns every area match under 1,000 outranking decoys, never an empty capped page', async () => {
      const { structured } = await call({ query: 'unemployment rate', area: 'Seattle', limit: 50 });
      expect(ids(structured).sort()).toEqual([
        'CETESTSEA01',
        'LAUCT536300000000003',
        'LAUMT534266000000003',
      ]);
      expect(structured.totalCount).toBe(3);
      expect(structured.capped).toBe(false);
      expect(structured.areaFilter).toBe('Seattle');
    });

    it('combines survey and area', async () => {
      const { structured } = await call({
        query: 'unemployment rate',
        survey: 'LA',
        area: 'Seattle',
      });
      expect(ids(structured).sort()).toEqual(['LAUCT536300000000003', 'LAUMT534266000000003']);
      expect(structured.totalCount).toBe(2);
    });

    it('pages the area-filtered list and counts only it', async () => {
      const first = await call({ query: 'unemployment rate', area: 'Seattle', limit: 2 });
      const second = await call({
        query: 'unemployment rate',
        area: 'Seattle',
        limit: 2,
        offset: 2,
      });
      expect(first.structured.totalCount).toBe(3);
      expect(first.structured.nextOffset).toBe(2);
      expect(second.structured.series).toHaveLength(1);
      expect([...ids(first.structured), ...ids(second.structured)].sort()).toEqual([
        'CETESTSEA01',
        'LAUCT536300000000003',
        'LAUMT534266000000003',
      ]);
    });
  });

  describe('area codes and states (#110)', () => {
    const FRAGMENT_NOTICE =
      'The all-digit area is not an area-code length, so it matched as a substring of the area name, title, or SeriesID. Area codes are 2 digits (state FIPS), 3 (CSA), 4 (CPI area), 5 (county FIPS or CBSA), or 7 (state + place FIPS); a USPS code such as TX also names a state.';

    it('resolves a state FIPS code to the state on both surfaces, with no notice', async () => {
      const { structured, text } = await call({ query: 'unemployment rate', area: '53' });
      // Not the decoys and CPS test rows whose SeriesIDs hold 53.
      expect(ids(structured).sort()).toEqual([
        'LASST530000000000003',
        'LAUCT536300000000003',
        'LAUMT534266000000003',
      ]);
      expect(structured.areaFilter).toBe('53');
      expect(structured.notice).toBeUndefined();
      for (const id of ids(structured)) expect(text).toContain(id);
      expect(text).toContain('Washington');
      expect(text).not.toContain('all-digit area');
    });

    it('notes an all-digit fragment ahead of the next-page guidance, after the clamp', async () => {
      const { structured, text } = await call({
        query: 'unemployment rate',
        area: '9',
        limit: 500,
      });
      expect(structured.nextOffset).toBe(50);
      const guidance = `Requested limit=500; applied limit=50. ${FRAGMENT_NOTICE} Showing results 1–50 of ${structured.totalCount}. Pass offset: 50 for the next page.`;
      expect(structured.notice).toBe(guidance);
      expect(text).toContain(guidance);
    });

    it('notes an all-digit fragment ahead of the no-match guidance', async () => {
      const { structured, text } = await call({ query: 'unemployment rate', area: '123456' });
      expect(structured.series).toEqual([]);
      const notice = `${FRAGMENT_NOTICE} No matching series found. Try removing the survey/area/seasonal filter or broadening the query.`;
      expect(structured.notice).toBe(notice);
      expect(text).toContain(notice);
    });

    it('notes an all-digit fragment on its own when the page ends a complete list', async () => {
      const { structured, text } = await call({ query: 'all items', survey: 'CU', area: '9' });
      expect(ids(structured)).toEqual(['CUURS49DSA0']);
      expect(structured.nextOffset).toBeUndefined();
      expect(structured.notice).toBe(FRAGMENT_NOTICE);
      expect(text).toContain(FRAGMENT_NOTICE);
    });
  });

  describe('advertised survey codes (#64)', () => {
    const codes = new Set(catalogSurveyAbbrs(true).map((a) => a.toUpperCase()));
    const surveyDescription =
      blsSearchSeriesTool.input.shape.survey.description ?? '(missing .describe())';

    it.each([
      ['tool description', blsSearchSeriesTool.description],
      ['survey .describe()', surveyDescription],
    ])('the %s names no code outside the catalog surveys and qualifies OE as opt-in', (_, text) => {
      const named = [...text.matchAll(/\b[A-Z]{2}\b/g)].map((m) => m[0]);
      const surveyCodes = named.filter((c) => !['ID', 'US'].includes(c));
      expect(surveyCodes.length).toBeGreaterThan(0);
      expect(surveyCodes.filter((c) => !codes.has(c))).toEqual([]);
      expect(text).toMatch(/OE[^.]*BLS_CATALOG_INCLUDE_OES=true/);
      // Every default-indexed survey, the catalog-only ones included (#120).
      expect(text).toContain(
        'CU, AP, CE, LN, LA, PC, WP, JT, EC, PR, MP, CW, CM, CI, SM, LE, EI, SU, IP, BD, LU, EE;',
      );
    });
  });
});

const FREQUENCY_ROWS: CatalogSeries[] = [
  {
    seriesId: 'CUUR0100SA0',
    title: 'All items in Northeast urban, all urban consumers, not seasonally adjusted',
    surveyAbbr: 'CU',
    seasonal: false,
    areaName: 'Northeast urban',
    itemName: 'All items',
    frequency: 'Monthly',
  },
  {
    seriesId: 'CUUS0100SA0',
    title: 'All items in Northeast urban, all urban consumers, not seasonally adjusted',
    surveyAbbr: 'CU',
    seasonal: false,
    areaName: 'Northeast urban',
    itemName: 'All items',
    frequency: 'Semi-Annual',
  },
  {
    seriesId: 'LNS14000000Q',
    title: '(Seas) Unemployment Rate',
    surveyAbbr: 'LN',
    seasonal: true,
    frequency: 'Quarterly',
  },
  {
    seriesId: 'CMU1010000000000D',
    title: 'Total compensation cost per hour worked for civilian workers',
    surveyAbbr: 'CM',
    seasonal: false,
    areaName: 'United States (National)',
    itemName: 'Total compensation',
  },
  {
    seriesId: 'CIU1010000000000A',
    title: 'Total compensation for all civilian workers, 12-month percent change, current dollars',
    surveyAbbr: 'CI',
    seasonal: false,
    areaName: 'United States (National)',
    itemName: 'Total compensation',
  },
  {
    seriesId: 'CIU20100000000LLA',
    title:
      'Total compensation for private industry workers in the Seattle-Tacoma, WA CSA, 12-month percent change, current dollars',
    surveyAbbr: 'CI',
    seasonal: false,
    areaName: 'Seattle-Tacoma, WA CSA',
    itemName: 'Total compensation',
  },
];

describe('bls_search_series — geographic preference (#98)', () => {
  beforeAll(() => startService());
  afterAll(() => stopService());

  it('renders the preferred place on both surfaces without inventing an area filter', async () => {
    const { result, structured, text } = await call({
      query: 'Seattle unemployment rate',
      limit: 5,
    });
    expect(result.isError).not.toBe(true);
    expect(structured.series[0]?.area).toContain('Seattle');
    expect(text).toContain(structured.series[0]?.seriesId ?? 'missing');
    expect(text).toContain(structured.series[0]?.area ?? 'missing');
    expect(structured.areaFilter).toBeUndefined();
    const next = await call({ query: 'Seattle unemployment rate', limit: 1, offset: 1 });
    expect(ids(next.structured)).toEqual(ids(structured).slice(1, 2));
    const last = await call({
      query: 'Seattle unemployment rate',
      limit: 1,
      offset: structured.totalCount - 1,
    });
    expect(last.structured.series).toHaveLength(1);
    expect(last.text).toContain(last.structured.series[0]?.seriesId ?? 'missing');
    const past = await call({ query: 'Seattle unemployment rate', offset: structured.totalCount });
    expect(past.structured.series).toEqual([]);
    expect(past.text).toContain(`Offset ${structured.totalCount} is past the last`);
  });
});

describe('bls_search_series — a place word alone never outranks a real match (#105)', () => {
  const rows: CatalogSeries[] = [
    {
      seriesId: 'LAUCN550990000000003',
      title: 'Unemployment Rate: Price County, WI (U)',
      surveyAbbr: 'LA',
      seasonal: false,
      areaName: 'Price County, WI',
    },
    {
      seriesId: 'APU0000708111',
      title:
        'Eggs, grade A, large, per doz. in U.S. city average, average price, not seasonally adjusted',
      surveyAbbr: 'AP',
      seasonal: false,
      areaName: 'U.S. city average',
      itemName: 'Eggs, grade A, large, per doz.',
    },
  ];
  beforeAll(() => startService({}, rows));
  afterAll(() => stopService());

  it('orders both surfaces with the matching series first', async () => {
    const { structured, text } = await call({ query: 'price of eggs' });
    expect(ids(structured)).toEqual(['APU0000708111', 'LAUCN550990000000003']);
    expect(text.indexOf('**`APU0000708111`**')).toBeGreaterThan(-1);
    expect(text.indexOf('**`APU0000708111`**')).toBeLessThan(
      text.indexOf('**`LAUCN550990000000003`**'),
    );
  });
});

describe('bls_search_series — employment by place (#144, #149)', () => {
  const payroll = (
    seriesId: string,
    areaName: string,
    itemName = 'Total Nonfarm',
  ): CatalogSeries => ({
    seriesId,
    areaName,
    itemName,
    title: `All Employees, In Thousands - ${itemName} - ${areaName}`,
    surveyAbbr: 'SM',
    seasonal: true,
  });
  const county = (fips: string, areaName: string): CatalogSeries[] =>
    ['Unemployment Rate', 'Unemployment', 'Employment', 'Labor Force'].map((measure, i) => ({
      seriesId: `LAUCN${fips}000000000${i + 3}`,
      areaName,
      title: `${measure}: ${areaName} (U)`,
      surveyAbbr: 'LA',
      seasonal: false,
    }));
  beforeAll(() =>
    startService({}, [
      ...CE_ROWS,
      payroll('SMS48000005000000001', 'Texas', 'Information'),
      payroll('SMS48000000000000001', 'Texas'),
      payroll('SMS51255000000000001', 'Harrisonburg, VA'),
      payroll('SMS36287400000000001', 'Kingston, NY'),
      ...county('13145', 'Harris County, GA'),
      ...county('48201', 'Harris County, TX'),
      ...county('48269', 'King County, TX'),
      ...county('53033', 'King County, WA'),
      ...county('12086', 'Miami-Dade County, FL'),
      ...county('42101', 'Philadelphia County/city, PA'),
      ...county('27137', 'St. Louis County, MN'),
      ...county('05145', 'White County, AR'),
    ]),
  );
  afterAll(() => stopService());

  it.each([
    [{ query: 'jobs' }, 'CES0000000001'],
    [{ query: 'employees texas', survey: 'SM' }, 'SMS48000000000000001'],
    [{ query: 'harris county jobs', survey: 'SM' }, 'SMS51255000000000001'],
    [{ query: 'king county jobs', seasonal_adjustment: true }, 'SMS36287400000000001'],
    [{ query: 'king county unemployment rate', area: 'WA' }, 'LAUCN530330000000003'],
    [{ query: 'king county employment', area: 'WA' }, 'LAUCN530330000000005'],
  ] as const)('keeps the leader for %j under the requested filters', async (input, expected) => {
    const { structured, text } = await call({ ...input, limit: 1 });
    expect(ids(structured)).toEqual([expected]);
    expect(text).toContain(expected);
  });

  it.each([
    [{ query: 'employees in texas', survey: 'SM' }, 'SMS48000000000000001'],
    [{ query: 'harris county jobs', area: 'TX' }, 'LAUCN482010000000005'],
    [{ query: 'king county jobs', area: 'WA' }, 'LAUCN530330000000005'],
    [{ query: 'jobs in miami-dade county' }, 'LAUCN120860000000005'],
    [{ query: 'philadelphia county jobs' }, 'LAUCN421010000000005'],
    [{ query: 'st. louis county jobs' }, 'LAUCN271370000000005'],
    [{ query: 'white county jobs' }, 'LAUCN051450000000005'],
  ] as const)(
    'leads both surfaces with the matching employment series for %j',
    async (input, expected) => {
      const { structured, text } = await call({ ...input, limit: 1 });
      expect(ids(structured)).toEqual([expected]);
      expect(text).toContain(expected);
    },
  );

  it.each([
    ['harris county jobs', ['LAUCN131450000000005', 'LAUCN482010000000005']],
    ['king county jobs', ['LAUCN482690000000005', 'LAUCN530330000000005']],
  ] as const)(
    'keeps both namesakes ahead of prefix matches across pages for %s',
    async (query, expected) => {
      const first = await call({ query, limit: 1 });
      const second = await call({ query, limit: 1, offset: 1 });
      expect([...ids(first.structured), ...ids(second.structured)].sort()).toEqual(expected);
      expect(first.structured.nextOffset).toBe(1);
      for (const page of [first, second])
        expect(page.text).toContain(page.structured.series[0]?.seriesId);
    },
  );
});

describe('bls_search_series — currency and the JOLTS aggregate break equal-score ties (#122)', () => {
  /** Real 2026-11-01 rows; the breakdown and the ended twin seed first, leading on candidate order alone. */
  const rows: CatalogSeries[] = [
    {
      seriesId: 'JTS230000000000000QUR',
      title: 'JOLTS - Quits - Construction - Total US - All size classes - Rate',
      surveyAbbr: 'JT',
      seasonal: true,
      areaName: 'Total US',
      startYear: 2000,
      endYear: 2026,
    },
    {
      seriesId: 'JTS000000000000000QUR',
      title: 'JOLTS - Quits - Total nonfarm - Total US - All size classes - Rate',
      surveyAbbr: 'JT',
      seasonal: true,
      areaName: 'Total US',
      startYear: 2000,
      endYear: 2026,
    },
    {
      seriesId: 'WPS017',
      title: 'PPI Commodity data for Farm products-Chicken eggs, seasonally adjusted',
      surveyAbbr: 'WP',
      seasonal: true,
      itemName: 'Chicken eggs',
      startYear: 1967,
      endYear: 2012,
    },
    {
      seriesId: 'WPU017',
      title: 'PPI Commodity data for Farm products-Chicken eggs, not seasonally adjusted',
      surveyAbbr: 'WP',
      seasonal: false,
      itemName: 'Chicken eggs',
      startYear: 1926,
      endYear: 2026,
    },
  ];
  beforeAll(() => startService({}, rows));
  afterAll(() => stopService());

  const inOrder = (text: string, order: string[]) => {
    const at = order.map((id) => text.indexOf(`**\`${id}\`**`));
    expect(at.every((i) => i > -1)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  };

  it('puts the JOLTS aggregate first on both surfaces', async () => {
    const { structured, text } = await call({ query: 'quits rate', survey: 'JT' });
    expect(ids(structured)).toEqual(['JTS000000000000000QUR', 'JTS230000000000000QUR']);
    inOrder(text, ids(structured));
  });

  it('ranks the ended twin last on both surfaces, keeping its snapshot coverage and no other label', async () => {
    const { structured, text } = await call({ query: 'eggs' });
    expect(ids(structured)).toEqual(['WPU017', 'WPS017']);
    inOrder(text, ids(structured));
    expect(structured.series[1]).toEqual({
      seriesId: 'WPS017',
      title: 'PPI Commodity data for Farm products-Chicken eggs, seasonally adjusted',
      survey: 'WP',
      item: 'Chicken eggs',
      seasonal: 'Seasonally Adjusted',
      startYear: 1967,
      endYear: 2012,
    });
    expect(text).toContain('Coverage: 1967–2012');
    expect(text).not.toMatch(/discontinu|ended/i);
  });
});

describe('bls_search_series — token modes (#95)', () => {
  const rows: CatalogSeries[] = [
    { seriesId: 'ZZ001', title: 'a b c manufacturing', surveyAbbr: 'CE', seasonal: true },
    {
      seriesId: 'ABC001',
      title: 'Manufacturing alpha beta gamma',
      surveyAbbr: 'CE',
      seasonal: true,
    },
    { seriesId: 'ZZ002', title: 'a b c manufacturing', surveyAbbr: 'CE', seasonal: true },
  ];
  beforeAll(() => startService({}, rows));
  afterAll(() => stopService());

  it('carries the whole-term ordering and paging on both response surfaces', async () => {
    const first = await call({ query: 'a b c manufactur', limit: 1 });
    expect(ids(first.structured)).toEqual(['ZZ001']);
    expect(first.structured.totalCount).toBe(3);
    expect(first.structured.nextOffset).toBe(1);
    expect(first.text).toContain('**`ZZ001`**');
    expect(first.text).toContain('Pass offset: 1 for the next page.');
    const second = await call({ query: 'a b c manufactur', limit: 1, offset: 1 });
    expect(ids(second.structured)).toEqual(['ZZ002']);
    expect(second.text).toContain('**`ZZ002`**');
    const last = await call({ query: 'a b c manufactur', limit: 1, offset: 2 });
    expect(ids(last.structured)).toEqual(['ABC001']);
    expect(last.text).toContain('**`ABC001`**');
    expect(last.structured.nextOffset).toBeUndefined();
    const past = await call({ query: 'a b c manufactur', offset: 3 });
    expect(past.structured.series).toEqual([]);
    expect(past.structured.totalCount).toBe(3);
    expect(past.text).toContain('Offset 3 is past the last of 3 results.');
    const empty = await call({ query: 'x y z' });
    expect(empty.structured.series).toEqual([]);
    expect(empty.text).toContain('No series returned.');
    expect(empty.text).toContain('No matching series found.');
  });
});

describe('bls_search_series — catalog coverage (#90)', () => {
  const rows: CatalogSeries[] = [
    {
      seriesId: 'COVERAGE_FULL',
      title: 'Coverage example',
      surveyAbbr: 'EC',
      seasonal: true,
      startYear: 1982,
      endYear: 2005,
      endPeriod: 'Q04',
    },
    {
      seriesId: 'COVERAGE_START',
      title: 'Coverage example',
      surveyAbbr: 'EC',
      seasonal: false,
      startYear: 1982,
    },
    {
      seriesId: 'COVERAGE_END',
      title: 'Coverage example',
      surveyAbbr: 'EC',
      seasonal: false,
      endYear: 2005,
    },
    {
      seriesId: 'COVERAGE_PERIOD',
      title: 'Coverage example',
      surveyAbbr: 'EC',
      seasonal: false,
      endPeriod: 'Q04',
    },
    { seriesId: 'COVERAGE_NONE', title: 'Coverage example', surveyAbbr: 'EC', seasonal: false },
  ];
  beforeAll(() => startService({}, rows));
  afterAll(() => stopService());

  it.each([
    ['COVERAGE_FULL', { startYear: 1982, endYear: 2005, endPeriod: 'Q04' }, '1982–2005 Q04'],
    ['COVERAGE_START', { startYear: 1982 }, 'from 1982'],
    ['COVERAGE_END', { endYear: 2005 }, 'through 2005'],
    ['COVERAGE_PERIOD', { endPeriod: 'Q04' }, 'Q04'],
  ] as const)(
    'preserves %s coverage on both response surfaces',
    async (query, expected, rendered) => {
      const { structured, text } = await call({ query });
      expect(structured.series[0]).toMatchObject(expected);
      for (const field of ['startYear', 'endYear', 'endPeriod']) {
        if (!(field in expected)) expect(structured.series[0]).not.toHaveProperty(field);
      }
      expect(text).toContain(`Coverage: ${rendered}`);
    },
  );

  it('omits unknown coverage and preserves empty/past-end behavior', async () => {
    const unknown = await call({ query: 'COVERAGE_NONE', limit: 1 });
    expect(unknown.text).not.toContain('Coverage:');
    for (const field of ['startYear', 'endYear', 'endPeriod'])
      expect(unknown.structured.series[0]).not.toHaveProperty(field);
    const past = await call({ query: 'Coverage example', offset: 5 });
    expect(past.structured.series).toEqual([]);
    expect(past.text).toContain('No series returned.');
    const empty = await call({ query: 'absent' });
    expect(empty.structured.series).toEqual([]);
    expect(empty.text).toContain('No series returned.');
  });
});

describe('bls_search_series — frequency field and CM/CI rows (#85, #86)', () => {
  beforeAll(() => startService({}, FREQUENCY_ROWS));
  afterAll(() => stopService());

  it('carries frequency on both surfaces for a semiannual query, lifting the semiannual twin', async () => {
    const { structured, text } = await call({ query: 'semiannual all items', survey: 'CU' });
    expect(structured.series.map((s) => [s.seriesId, s.frequency])).toEqual([
      ['CUUS0100SA0', 'Semi-Annual'],
      ['CUUR0100SA0', 'Monthly'],
    ]);
    expect(text).toContain(
      '**`CUUS0100SA0`** — All items in Northeast urban, all urban consumers, not seasonally adjusted · Northeast urban (Not Seasonally Adjusted, Semi-Annual) [CU]',
    );
    expect(text).toContain('**`CUUR0100SA0`** —');
    expect(text).toContain('(Not Seasonally Adjusted, Monthly) [CU]');
  });

  it('carries the quarterly frequency for an exact LN SeriesID', async () => {
    const { structured, text } = await call({ query: 'LNS14000000Q' });
    expect(structured.series[0]).toEqual({
      seriesId: 'LNS14000000Q',
      title: '(Seas) Unemployment Rate',
      survey: 'LN',
      seasonal: 'Seasonally Adjusted',
      frequency: 'Quarterly',
    });
    expect(text).toContain('(Seasonally Adjusted, Quarterly) [LN]');
  });

  it('omits frequency on both surfaces for a row without one (CM/CI)', async () => {
    const { structured, text } = await call({ query: 'compensation' });
    expect(
      structured.series
        .map((s) => s.survey)
        .slice(0, 3)
        .sort(),
    ).toEqual(['CI', 'CI', 'CM']);
    for (const s of structured.series) expect(s).not.toHaveProperty('frequency');
    expect(structured.series.find((s) => s.seriesId === 'CMU1010000000000D')).toEqual({
      seriesId: 'CMU1010000000000D',
      title: 'Total compensation cost per hour worked for civilian workers',
      survey: 'CM',
      area: 'United States (National)',
      item: 'Total compensation',
      seasonal: 'Not Seasonally Adjusted',
    });
    expect(text).toContain(
      '**`CMU1010000000000D`** — Total compensation cost per hour worked for civilian workers · United States (National) (Not Seasonally Adjusted) [CM]',
    );
    expect(text).toContain('  _Total compensation_');
  });

  it('pages the CM/CI rows and names the next page', async () => {
    const first = await call({ query: 'total compensation', limit: 2 });
    expect(first.structured.totalCount).toBe(3);
    expect(first.structured.nextOffset).toBe(2);
    expect(first.text).toContain('Pass offset: 2 for the next page.');
    const past = await call({ query: 'total compensation', limit: 2, offset: 3 });
    expect(past.structured.series).toEqual([]);
    expect(past.structured.notice).toContain('Offset 3 is past the last of 3 results.');
    expect(past.text).toContain('No series returned.');
  });

  it('filters CM/CI to an area and a survey', async () => {
    const seattle = await call({ query: 'total compensation', area: 'Seattle' });
    expect(ids(seattle.structured)).toEqual(['CIU20100000000LLA']);
    const cm = await call({ query: 'total compensation', survey: 'cm' });
    expect(ids(cm.structured)).toEqual(['CMU1010000000000D']);
    expect(cm.structured.surveyFilter).toBe('CM');
  });

  it('returns nothing, with the no-match notice, for a frequency word alone', async () => {
    const { structured, text } = await call({ query: 'semiannual' });
    expect(structured.series).toEqual([]);
    expect(structured.notice).toContain('No matching series found.');
    expect(text).toContain('No series returned.');
  });

  it('rejects an out-of-range limit as invalid params', async () => {
    const { result } = await call({ query: 'semiannual all items', limit: 0 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
  });
});

/**
 * The seeded index was harvested without OES, so the opt-in makes the boot
 * load re-harvest; every download fails, the load applies nothing, and the
 * index is kept — the state a failed OE download leaves behind.
 */
describe('bls_search_series with the OES opt-in on but no OE rows indexed (#64)', () => {
  beforeAll(() => startService({ BLS_CATALOG_INCLUDE_OES: 'true' }));
  afterAll(() => stopService());

  it('re-harvested for the opt-in and kept the index when the downloads failed', () => {
    expect(fetched).toContain('https://download.bls.gov/pub/time.series/oe/oe.series');
    expect(getBlsCatalogService().totalSeries).toBe(ALL_ROWS.length);
  });

  it('gives the not-indexed notice without the opt-in instruction', async () => {
    const { structured } = await call({ query: 'registered nurses wage', survey: 'OE' });
    expect(structured.series).toEqual([]);
    expect(structured.notice).toBe(
      `Survey OE has no series in the offline catalog index (indexed: ${INDEXED}). Use bls_list_surveys for valid codes; series in other surveys are fetchable by SeriesID via bls_get_series.`,
    );
  });
});

/**
 * The seeded index holds no OE rows and its stored harvest ended in error, so
 * the first check re-harvests: every survey download fails (the seeded rows are
 * kept) and LABSTAT serves the three OE code tables, which the search composes
 * OEWS SeriesIDs from.
 */
describe('bls_search_series — OEWS SeriesIDs composed from the OE code tables (#119)', () => {
  const COMPOSED =
    'These OEWS SeriesIDs are composed from the OE code tables, not read from the index, so each is unconfirmed: BLS leaves many occupation–area cells unpublished. One bls_get_series call checks them all; where it reports a metro or state ID nonexistent, request the state or national row for the same occupation and data type.';
  const STOPPED =
    'Composition stops at 50 rows, so other occupation, area, and data type combinations may also match; name the occupation, area, or data type more precisely to reach them.';
  const NURSES = { query: 'registered nurses hourly mean wage', survey: 'OE', area: 'Seattle' };
  const SEEDED = [...CU_ROWS, ...CE_ROWS];

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'bls-search-oews-'));
    const dbPath = join(tmpDir, 'catalog.db');
    await seedCatalog(dbPath, SEEDED);
    const store = createCatalogStore(dbPath);
    await store.writeState({ status: 'error', total: SEEDED.length });
    await store.close();
    resetServerConfig();
    vi.stubEnv('BLS_CATALOG_DB_PATH', dbPath);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const u = String(url);
      const body = OE_TABLE_FILES[u.slice(u.lastIndexOf('/') + 1)];
      return body === undefined
        ? Promise.reject(new Error('unmocked fetch'))
        : Promise.resolve(new Response(body));
    });
    initBlsCatalogService(coreConfig, coreStorage);
    await getBlsCatalogService().load(1);
  });
  afterAll(() => stopService());

  it('kept the seeded rows and stored the OE code tables', () => {
    expect(getBlsCatalogService().totalSeries).toBe(SEEDED.length);
    expect(getBlsCatalogService().storedOewsTables).toBeDefined();
  });

  it('answers the acceptance query with the Seattle row, then its state and national rows', async () => {
    const { structured, text } = await call(NURSES);
    expect(ids(structured).slice(0, 3)).toEqual([
      'OEUM004266000000029114103',
      'OEUS530000000000029114103',
      'OEUN000000000000029114103',
    ]);
    expect(structured.series.slice(0, 3)).toEqual([
      {
        seriesId: 'OEUM004266000000029114103',
        title:
          'Hourly mean wage for Registered Nurses in All Industries in Seattle-Tacoma-Bellevue, WA',
        survey: 'OE',
        area: 'Seattle-Tacoma-Bellevue, WA',
        item: 'Registered Nurses',
        seasonal: 'Not Seasonally Adjusted',
        composed: true,
      },
      {
        seriesId: 'OEUS530000000000029114103',
        title: 'Hourly mean wage for Registered Nurses in All Industries in Washington',
        survey: 'OE',
        area: 'Washington',
        item: 'Registered Nurses',
        seasonal: 'Not Seasonally Adjusted',
        composed: true,
      },
      {
        seriesId: 'OEUN000000000000029114103',
        title: 'Hourly mean wage for Registered Nurses in All Industries in the United States',
        survey: 'OE',
        area: 'National',
        item: 'Registered Nurses',
        seasonal: 'Not Seasonally Adjusted',
        composed: true,
      },
    ]);
    expect(structured.series.every((s) => s.composed === true)).toBe(true);
    expect(structured).toMatchObject({
      totalCount: 15,
      capped: false,
      nextOffset: 10,
      truncated: true,
      surveyFilter: 'OE',
      areaFilter: 'Seattle',
    });
    expect(structured.notice).toBe(
      `Showing results 1–10 of 15. Pass offset: 10 for the next page. ${COMPOSED}`,
    );
    const row = text.split('\n').find((line) => line.includes('OEUM004266000000029114103'));
    expect(row).toContain('· composed (unconfirmed)');
    expect(
      text.split('\n').filter((line) => line.includes('· composed (unconfirmed)')),
    ).toHaveLength(10);
    expect(text).toContain('so each is unconfirmed');
  });

  it('ends the list on its last page with the unconfirmed notice alone', async () => {
    const { structured } = await call({ ...NURSES, offset: 10 });
    expect(structured.series).toHaveLength(5);
    expect(structured.nextOffset).toBeUndefined();
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBe(COMPOSED);
  });

  it('prefixes a clamped limit to the composed notice', async () => {
    const { structured } = await call({ ...NURSES, limit: 60 });
    expect(structured.series).toHaveLength(15);
    expect(structured.notice).toBe(`Requested limit=60; applied limit=50. ${COMPOSED}`);
  });

  it('pages a capped composition to 50 rows and says composition stopped', async () => {
    const query = { query: 'nurses', survey: 'OE', area: 'Washington', limit: 20 };
    const pages: SearchStructured[] = [];
    for (const offset of [0, 20, 40]) pages.push((await call({ ...query, offset })).structured);
    expect(pages.map((p) => p.series.length)).toEqual([20, 20, 10]);
    expect(new Set(pages.flatMap(ids)).size).toBe(50);
    for (const p of pages) expect(p).toMatchObject({ totalCount: 50, capped: true });
    expect(pages[0]?.notice).toBe(
      `Showing results 1–20 of 50. Pass offset: 20 for the next page. ${STOPPED} ${COMPOSED}`,
    );
    expect(pages[2]?.notice).toBe(`${STOPPED} ${COMPOSED}`);
    const past = await call({ ...query, offset: 50 });
    expect(past.structured.series).toEqual([]);
    expect(past.structured.notice).toBe(
      'Offset 50 is past the last of 50 results. Pass an offset below 50 (offset 0 is the first page).',
    );
  });

  it.each([
    ['an occupation the tables lack', { query: 'zzzqqq', survey: 'OE' }],
    ['an area the tables lack', { query: 'registered nurses', survey: 'OE', area: 'Atlantis' }],
    // No substring fallback applies to an all-digit area under OE, so no fragment notice either.
    [
      'an all-digit area of no OEWS code length',
      { query: 'registered nurses', survey: 'OE', area: '123456' },
    ],
    [
      'an OEWS SeriesID whose codes the tables lack',
      { query: 'OEUM009999900000029114103', survey: 'OE' },
    ],
  ])('explains an empty composition for %s', async (_, args) => {
    const { structured, text } = await call(args);
    expect(structured.series).toEqual([]);
    expect(structured.totalCount).toBe(0);
    expect(structured.notice).toBe(
      'No OEWS SeriesID was composed. Under survey OE the search builds SeriesIDs from the OE code tables, and nothing in them matched: name an occupation as BLS titles it (e.g. "registered nurses"), and give area as a state or metro name, a USPS state code or 2-digit state FIPS, 5-digit CBSA, or 7-digit OEWS area code.',
    );
    expect(text).toContain('No series returned.');
  });

  it('says OEWS publishes no seasonally adjusted series under seasonal_adjustment true', async () => {
    const { structured } = await call({ ...NURSES, seasonal_adjustment: true });
    expect(structured.series).toEqual([]);
    expect(structured.notice).toBe(
      'OEWS publishes no seasonally adjusted series, so none was composed. Omit seasonal_adjustment or set it to false.',
    );
  });

  it('decodes an exact OEWS SeriesID without the survey filter', async () => {
    const { structured, text } = await call({ query: 'oeus530000000000029114103' });
    expect(ids(structured)).toEqual(['OEUS530000000000029114103']);
    expect(structured.series[0]?.composed).toBe(true);
    expect(structured.notice).toBe(COMPOSED);
    expect(text).toContain('· composed (unconfirmed)');
  });

  it('composes nothing for an unscoped query and keeps the indexed notices', async () => {
    const { structured, text } = await call({ query: 'registered nurses' });
    expect(structured.series).toEqual([]);
    expect(structured.notice).toBe(
      'No matching series found. Try broadening the query, checking spelling, or using a BLS SeriesID directly.',
    );
    expect(text).not.toContain('composed');
    const indexed = await call({ query: 'all items', survey: 'CU' });
    expect(indexed.structured.series.every((s) => s.composed === undefined)).toBe(true);
    expect(indexed.text).not.toContain('composed');
  });
});

describe('bls_search_series — an area no series can match (#141)', () => {
  const la = (seriesId: string, areaName: string): CatalogSeries => ({
    seriesId,
    title: `Unemployment Rate: ${areaName} (U)`,
    surveyAbbr: 'LA',
    seasonal: false,
    areaName,
  });
  const other = (seriesId: string, surveyAbbr: string, areaName: string): CatalogSeries => ({
    seriesId,
    title: `Total nonfarm employment in ${areaName}`,
    surveyAbbr,
    seasonal: false,
    areaName,
  });
  /** Decoded area names from the 2026 LABSTAT files, with the survey that carries each. */
  const rows: CatalogSeries[] = [
    la('LAUCT494047000000003', 'Kearns metro township, UT'),
    la('LAUCT494729000000003', 'Magna metro township, UT'),
    la('LAUCT130400000000003', 'Atlanta city, GA'),
    la('LAUCT130105200000003', 'Albany city, GA'),
    la('LAUCT360100000000003', 'Albany city, NY'),
    la('LAUCT391500000000003', 'Cincinnati city, OH'),
    la('LAUMT391714000000003', 'Cincinnati, OH-KY-IN Metropolitan Statistical Area'),
    // Nine words: the most any name here holds.
    la('LAUMT211714000000003', 'Cincinnati, OH-KY-IN Metropolitan Statistical Area, KY part'),
    la('LAUCA391780000000003', 'Cincinnati-Wilmington, OH-KY-IN Combined Statistical Area'),
    la('LAUCT536300000000003', 'Seattle city, WA'),
    la('LAUMT534266000000003', 'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area'),
    la('LAUCT296500000000003', 'St. Louis city, MO'),
    la('LAUCN271370000000003', 'St. Louis County, MN'),
    la('LAUCT172200000000003', 'East St. Louis city, IL'),
    la('LAUCT115000000000003', 'Washington city, DC'),
    la('LASST530000000000003', 'Washington'),
    la('LASST360000000000003', 'New York'),
    la('LAUCT365100000000003', 'New York city, NY'),
    la('LAUCT451600000000003', 'Columbia city, SC'),
    la('LAUCN050270000000003', 'Columbia County, AR'),
    la('LAUCT391800000000003', 'Columbus city, OH'),
    la('LASST480000000000003', 'Texas'),
    la('LAUCN421010000000003', 'Philadelphia County/city, PA'),
    // Markdown syntax in an upstream name: the notice must render it as text.
    la('LAUCT539999900000003', 'Spokane *Valley* city_test [x], WA'),
    other('SMU39171400000000001', 'SM', 'Cincinnati, OH-KY-IN'),
    other('SMU29177800000000001', 'SM', 'Columbia, MO'),
    other('SMU45179000000000001', 'SM', 'Columbia, SC'),
    other('SMU18181800000000001', 'SM', 'Columbus, IN'),
    other('SMU39181400000000001', 'SM', 'Columbus, OH'),
    other('CUURA213SA0', 'CU', 'Cincinnati-Hamilton, OH-KY-IN'),
    other('CUURS49DSA0', 'CU', 'Seattle-Tacoma-Bellevue, WA'),
    other('CUURS35ASA0', 'CU', 'Washington, DC-MD-VA'),
    other('CUURS12ASA0', 'CU', 'New York-Newark-Jersey City, NY-NJ-PA'),
    // No decoded area: only the title says "Women".
    {
      seriesId: 'LNU04000002',
      title: 'Unemployment Rate - Women',
      surveyAbbr: 'LN',
      seasonal: false,
    },
  ];
  const NO_AREA =
    'No series can match the area filter: no indexed area name, title, or SeriesID contains it.';
  const GUIDANCE = 'Give area as a place name BLS publishes, a USPS state code, or an area code.';
  const GENERIC =
    'No matching series found. Try removing the survey/area/seasonal filter or broadening the query.';
  const closest = (...names: string[]) => `${NO_AREA} Closest area names: ${names.join('; ')}.`;

  beforeAll(() => startService({}, rows));
  afterAll(() => stopService());

  describe('keeps the generic notice when the area alone does not rule out every row (characterization)', () => {
    it.each([
      ['an area name holds', 'Seattle'],
      ['only titles hold', 'women'],
      ['only SeriesIDs hold', 'ST48'],
      ['a USPS state code', 'WA'],
      ['an area code naming an indexed area', '42660'],
      ['a state FIPS code', '53'],
    ])('%s: %j', async (_, area) => {
      const { structured, text } = await call({ query: 'zzzqqq', area });
      expect(structured.series).toEqual([]);
      expect(structured.notice).toBe(GENERIC);
      expect(text).toContain(GENERIC);
    });

    it('returns the area’s series for a query that matches', async () => {
      const { structured } = await call({ query: 'unemployment rate', area: 'Seattle' });
      expect(ids(structured).sort()).toEqual(['LAUCT536300000000003', 'LAUMT534266000000003']);
      expect(structured.notice).toBeUndefined();
    });
  });

  it.each([
    [
      'Cincinatti',
      [
        'Cincinnati city, OH',
        'Cincinnati, OH-KY-IN',
        'Cincinnati-Hamilton, OH-KY-IN',
        'Cincinnati, OH-KY-IN Metropolitan Statistical Area',
        'Cincinnati-Wilmington, OH-KY-IN Combined Statistical Area',
      ],
    ],
    [
      'Seattle, WA',
      [
        'Seattle city, WA',
        'Seattle-Tacoma-Bellevue, WA',
        'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area',
      ],
    ],
    ['St Louis', ['St. Louis County, MN', 'St. Louis city, MO', 'East St. Louis city, IL']],
    ['Washington DC', ['Washington city, DC', 'Washington, DC-MD-VA']],
    ['Washington D.C.', ['Washington city, DC', 'Washington, DC-MD-VA']],
    ['New Yrok', ['New York', 'New York city, NY', 'New York-Newark-Jersey City, NY-NJ-PA']],
    [
      'Seattle metro',
      [
        'Seattle city, WA',
        'Seattle-Tacoma-Bellevue, WA',
        'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area',
      ],
    ],
    ['Seattle metro area', ['Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area']],
    ['Atlanta, Georgia', ['Atlanta city, GA']],
    ['Albany, New York', ['Albany city, NY']],
    [
      'Columbis',
      ['Columbia, MO', 'Columbia, SC', 'Columbus, IN', 'Columbus, OH', 'Columbia County, AR'],
    ],
  ])('lists the closest area names for %j, quoting no area', async (area, names) => {
    const { structured, text } = await call({ query: 'unemployment rate', area, limit: 5 });
    expect(structured.series).toEqual([]);
    expect(structured.totalCount).toBe(0);
    expect(structured.notice).toBe(closest(...names));
    expect(structured.notice).not.toContain(area);
    expect(structured.notice).not.toContain('Try removing');
    expect(quotedText(text)).toBe(structured.notice);
    expect(text).toContain('No series returned.');
  });

  it.each(['zzzzzz', 'NYC', 'Philly', '%_%', 'zzz city', 'Seattle, Georgia', 'Seattle Atlanta'])(
    'says no area matches %j, with no names and no filter advice',
    async (area) => {
      const { structured, text } = await call({ query: 'unemployment rate', area });
      expect(structured.series).toEqual([]);
      expect(structured.notice).toBe(`${NO_AREA} ${GUIDANCE}`);
      expect(quotedText(text)).toBe(structured.notice);
    },
  );

  it.each(['03', '99999'])(
    'says no area has the code %j, for a query that matches series elsewhere',
    async (area) => {
      expect((await call({ query: 'unemployment rate' })).structured.totalCount).toBeGreaterThan(0);
      const { structured, text } = await call({ query: 'unemployment rate', area });
      expect(structured.series).toEqual([]);
      expect(structured.notice).toBe(
        `No series can match the area filter: no indexed area has that code. ${GUIDANCE}`,
      );
      expect(structured.notice).not.toContain(area);
      expect(quotedText(text)).toBe(structured.notice);
    },
  );

  it('searches every survey for the area, whatever survey and seasonal filters the search applied', async () => {
    const surveyed = await call({ query: 'unemployment rate', survey: 'LA', area: 'Columbis' });
    expect(surveyed.structured.notice).toBe(
      closest(
        'Columbia, MO',
        'Columbia, SC',
        'Columbus, IN',
        'Columbus, OH',
        'Columbia County, AR',
      ),
    );
    // Seattle rows exist, none seasonally adjusted: the area is not what emptied the list.
    const seasonal = await call({
      query: 'unemployment rate',
      area: 'Seattle',
      seasonal_adjustment: true,
    });
    expect(seasonal.structured.series).toEqual([]);
    expect(seasonal.structured.notice).toBe(GENERIC);
  });

  it('prefixes a clamped limit to the no-area notice in one notice', async () => {
    const { structured, text } = await call({
      query: 'unemployment rate',
      area: 'NYC',
      limit: 500,
    });
    const notice = `Requested limit=500; applied limit=50. ${NO_AREA} ${GUIDANCE}`;
    expect(structured.notice).toBe(notice);
    expect(quotedText(text)).toBe(notice);
  });

  it('gives the no-area notice past the first page, since the list is empty at any offset', async () => {
    const { structured } = await call({ query: 'unemployment rate', area: 'NYC', offset: 20 });
    expect(structured.notice).toBe(`${NO_AREA} ${GUIDANCE}`);
  });

  it('renders upstream area names escaped in content[], raw in structuredContent', async () => {
    const { structured, text } = await call({ query: 'unemployment rate', area: 'Spokanne' });
    expect(structured.notice).toBe(closest('Spokane *Valley* city_test [x], WA'));
    expect(text).not.toContain('*Valley*');
    expect(quotedText(text)).toBe(structured.notice);
  });

  describe('bounds the lookup and the scan', () => {
    const words = (n: number) =>
      Array.from({ length: n }, (_, i) => `q${String.fromCharCode(97 + i)}`).join(' ');

    it('runs both for an area of as many words as the longest name holds', async () => {
      const { structured } = await call({ query: 'unemployment rate', area: words(9) });
      expect(structured.notice).toBe(`${NO_AREA} ${GUIDANCE}`);
    });

    it('skips both for an area of more words, keeping the generic notice', async () => {
      const { structured } = await call({ query: 'unemployment rate', area: words(10) });
      expect(structured.notice).toBe(GENERIC);
    });

    it.each([1_000, 1_001, 60_000])(
      'says no area matches a %i-character area, which no indexed field is long enough to hold',
      async (n) => {
        const { result, structured } = await call({
          query: 'unemployment rate',
          area: 'z'.repeat(n),
        });
        // A scan of the 60,000-character pattern would fail as "LIKE or GLOB pattern too complex".
        expect(result.isError).not.toBe(true);
        expect(structured.notice).toBe(`${NO_AREA} ${GUIDANCE}`);
      },
    );
  });
});
