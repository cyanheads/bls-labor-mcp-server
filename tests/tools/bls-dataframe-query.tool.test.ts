/**
 * @fileoverview Tests for bls_dataframe_query tool.
 * @module tests/tools/bls-dataframe-query.tool.test
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { blsDataframeQueryTool } from '@/mcp-server/tools/definitions/bls-dataframe-query.tool.js';
import { readBack } from '../fixtures/markdown-read-back.js';

const mockQuery = vi.fn();
let canvasBridgeEnabled = false;

vi.mock('@/services/canvas-bridge/canvas-bridge.js', () => ({
  initCanvasBridge: vi.fn(),
  getCanvasBridge: () => (canvasBridgeEnabled ? { query: mockQuery } : null),
}));

describe('blsDataframeQueryTool', () => {
  beforeEach(() => {
    canvasBridgeEnabled = false;
    mockQuery.mockReset();
  });

  it('throws canvas_unavailable when canvas is not configured', async () => {
    canvasBridgeEnabled = false;
    const ctx = createMockContext({ errors: blsDataframeQueryTool.errors });
    const input = blsDataframeQueryTool.input.parse({ sql: 'SELECT 1' });

    await expect(blsDataframeQueryTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'canvas_unavailable' },
    });
  });

  it('returns query results within row_limit with no enrichment notice', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockResolvedValue({
      result: {
        columns: ['series_id', 'value'],
        rowCount: 2,
        rows: [
          { series_id: 'LNS14000000', value: '4.1' },
          { series_id: 'CES0000000001', value: '159000' },
        ],
      },
      meta: undefined,
    });

    const ctx = createMockContext({ errors: blsDataframeQueryTool.errors });
    const input = blsDataframeQueryTool.input.parse({
      sql: 'SELECT series_id, value FROM df_AAAAA',
    });
    const result = await blsDataframeQueryTool.handler(input, ctx);

    expect(result.row_count).toBe(2);
    expect(result.rows).toHaveLength(2);
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('offers a different registration name on both error surfaces (#115)', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockRejectedValue(
      validationError('Table name already exists.', {
        reason: 'register_as_clash',
        tableName: 'unemp',
      }),
    );

    const result = await runToolContract(blsDataframeQueryTool, {
      sql: 'SELECT 1 AS value',
      register_as: 'unemp',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'register_as_clash',
          recovery: {
            hint: 'Choose a different register_as name; the existing dataframe is unchanged.',
          },
        },
      },
    });
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain(
      'Choose a different register_as name; the existing dataframe is unchanged.',
    );
    expect(text).not.toContain('Drop it');
  });

  it('enriches with notice naming row_limit when it is the binding cap', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockResolvedValue({
      result: {
        columns: ['series_id'],
        rowCount: 1000,
        rows: Array.from({ length: 1000 }, (_, i) => ({ series_id: `S${i}` })),
        truncated: true,
      },
      meta: undefined,
    });

    const ctx = createMockContext({ errors: blsDataframeQueryTool.errors });
    const input = blsDataframeQueryTool.input.parse({ sql: 'SELECT series_id FROM df_AAAAA' });
    await blsDataframeQueryTool.handler(input, ctx);

    const enriched = getEnrichment(ctx);
    expect(enriched).toMatchObject({ truncated: true, shown: 1000, cap: 1000 });
    expect(enriched.notice).toBeDefined();
    expect(enriched.notice).toContain('row_limit');
    expect(enriched.notice).not.toContain('preview');
  });

  it('enriches with notice naming preview when it is the binding cap (not row_limit)', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockResolvedValue({
      result: {
        columns: ['series_id'],
        rowCount: 1000,
        rows: Array.from({ length: 3 }, (_, i) => ({ series_id: `S${i}` })),
        truncated: true,
      },
      meta: undefined,
    });

    const ctx = createMockContext({ errors: blsDataframeQueryTool.errors });
    // preview=3 is below row_limit default (1000) — preview is the binding cap.
    const input = blsDataframeQueryTool.input.parse({
      sql: 'SELECT series_id FROM df_AAAAA',
      preview: 3,
    });
    await blsDataframeQueryTool.handler(input, ctx);

    const enriched = getEnrichment(ctx);
    expect(enriched).toMatchObject({ truncated: true, shown: 3, cap: 3 });
    expect(enriched.notice).toBeDefined();
    expect(enriched.notice).toContain('preview=3');
    expect(enriched.notice).toContain('row_limit=1000');
  });

  it('points preview-limited register_as results at the materialized dataframe (#57)', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockResolvedValue({
      result: {
        columns: ['series_id'],
        rowCount: 25,
        rows: Array.from({ length: 3 }, (_, i) => ({ series_id: `S${i}` })),
        tableName: 'analysis_result',
      },
      meta: {
        tableName: 'analysis_result',
        expiresAt: '2026-08-31T00:00:00.000Z',
      },
    });

    const ctx = createMockContext({ errors: blsDataframeQueryTool.errors });
    const input = blsDataframeQueryTool.input.parse({
      sql: 'SELECT series_id FROM df_AAAAA',
      register_as: 'analysis_result',
      preview: 3,
    });
    await blsDataframeQueryTool.handler(input, ctx);

    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 3, cap: 3 });
    expect(getEnrichment(ctx).notice).toContain('materialized in the registered_as dataframe');
    expect(getEnrichment(ctx).notice).not.toContain('use register_as');
  });

  it('carries register_as recovery through structuredContent and content[] (#57)', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockResolvedValue({
      result: {
        columns: ['series_id'],
        rowCount: 25,
        rows: [{ series_id: 'S0' }],
        tableName: 'analysis_result',
      },
      meta: {
        tableName: 'analysis_result',
        expiresAt: '2026-08-31T00:00:00.000Z',
      },
    });

    const result = await runToolContract(
      blsDataframeQueryTool,
      {
        sql: 'SELECT series_id FROM df_AAAAA',
        register_as: 'analysis_result',
        preview: 1,
      },
      { context: { errors: blsDataframeQueryTool.errors } },
    );

    expect(result.structuredContent).toMatchObject({
      registered_as: 'analysis_result',
      truncated: true,
      notice: expect.stringContaining('materialized in the registered_as dataframe'),
    });
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('Registered as `analysis_result`');
    expect(text).toContain('materialized in the registered_as dataframe');
    expect(text).not.toContain('use register_as');
  });

  it('omits truncation guidance when register_as preview includes every row (#57)', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockResolvedValue({
      result: {
        columns: ['series_id'],
        rowCount: 2,
        rows: [{ series_id: 'S1' }, { series_id: 'S2' }],
        tableName: 'analysis_result',
      },
      meta: {
        tableName: 'analysis_result',
        expiresAt: '2026-08-31T00:00:00.000Z',
      },
    });

    const ctx = createMockContext({ errors: blsDataframeQueryTool.errors });
    const input = blsDataframeQueryTool.input.parse({
      sql: 'SELECT series_id FROM df_AAAAA',
      register_as: 'analysis_result',
      preview: 2,
    });
    await blsDataframeQueryTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('reports row_limit as the binding ceiling when preview equals it', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockResolvedValue({
      result: {
        columns: ['series_id'],
        rowCount: 25,
        rows: Array.from({ length: 25 }, (_, i) => ({ series_id: `S${i}` })),
        truncated: true,
      },
      meta: undefined,
    });

    const ctx = createMockContext({ errors: blsDataframeQueryTool.errors });
    const input = blsDataframeQueryTool.input.parse({
      sql: 'SELECT series_id FROM df_AAAAA',
      preview: 25,
      row_limit: 25,
    });
    await blsDataframeQueryTool.handler(input, ctx);

    expect(mockQuery).toHaveBeenCalledWith(
      ctx,
      input.sql,
      expect.objectContaining({ preview: 25, rowLimit: 25 }),
    );
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 25, cap: 25 });
    expect(getEnrichment(ctx).notice).toContain('row_limit=25');
  });

  it('formats query results as markdown table', () => {
    const output = {
      columns: ['series_id', 'value'],
      row_count: 2,
      rows: [
        { series_id: 'LNS14000000', value: '4.1' },
        { series_id: 'CES0000000001', value: '159000' },
      ],
    };
    const blocks = blsDataframeQueryTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('series_id');
    expect(text).toContain('4.1');
    expect(text).toContain('LNS14000000');
  });

  it('pins the full table for rows whose keys are the columns', () => {
    const blocks = blsDataframeQueryTool.format!({
      columns: ['series_id', 'value', 'note', 'payload', 'label'],
      row_count: 3,
      rows: [
        {
          series_id: 'LNS14000000',
          value: 4.1,
          note: null,
          payload: { a: 1 },
          label: 'line\nbreak',
        },
        { series_id: 'CES0000000001', value: 159000, note: 'a|b', payload: null, label: 'x*y' },
      ],
    });
    expect((blocks[0] as { text: string }).text).toBe(
      [
        '**3 rows** (showing 2 of 3)',
        '',
        '| series_id | value | note | payload | label |',
        '| --- | --- | --- | --- | --- |',
        '| LNS14000000 | 4.1 |  | {"a":1} | "line\\nbreak" |',
        '| CES0000000001 | 159000 | `a\\|b` |  | `x*y` |',
      ].join('\n'),
    );
  });

  it('passes format-parity: every rows value reaches content[]', () => {
    const report = validateDefinitions({ tools: [blsDataframeQueryTool] });
    expect(report.errors.filter((diagnostic) => diagnostic.rule === 'format-parity')).toEqual([]);
  });

  it('renders a row entry that columns does not name beneath the table, on both surfaces', async () => {
    canvasBridgeEnabled = true;
    mockQuery.mockResolvedValue({
      result: {
        columns: ['series_id'],
        rowCount: 2,
        rows: [{ series_id: 'A', extra: 'v|1', count: 3 }, { series_id: 'B' }],
      },
      meta: undefined,
    });

    const result = await runToolContract(blsDataframeQueryTool, {
      sql: 'SELECT series_id FROM df_AAAAA',
    });

    expect(result.structuredContent).toMatchObject({
      columns: ['series_id'],
      rows: [{ series_id: 'A', extra: 'v|1', count: 3 }, { series_id: 'B' }],
    });
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('| series_id |\n| --- |\n| A |\n| B |\n');
    expect(text).toContain('- Row 1, `extra`: `v|1`\n- Row 1, `count`: 3');
    expect(text).not.toContain('Row 2');
    const entries = readBack(text).filter((block) => block.text.startsWith('Row 1'));
    expect(entries.map((block) => block.text)).toEqual(['Row 1, extra: v|1', 'Row 1, count: 3']);
  });

  it('formats empty result set', () => {
    const output = {
      columns: ['series_id'],
      row_count: 0,
      rows: [],
    };
    const blocks = blsDataframeQueryTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No rows');
  });

  it('includes registered_as and expires_at when present', () => {
    const output = {
      columns: ['series_id'],
      row_count: 1,
      rows: [{ series_id: 'X' }],
      registered_as: 'df_CCCCC_DDDDD',
      expires_at: '2026-05-22T00:00:00.000Z',
    };
    const blocks = blsDataframeQueryTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('df_CCCCC_DDDDD');
  });

  it('rejects empty sql string', () => {
    expect(() => blsDataframeQueryTool.input.parse({ sql: '' })).toThrow();
  });

  it('rejects row_limit below 1', () => {
    expect(() => blsDataframeQueryTool.input.parse({ sql: 'SELECT 1', row_limit: 0 })).toThrow();
  });

  it.each([{ row_limit: 1.5 }, { preview: -1 }, { preview: 0.5 }])(
    'retains integer and minimum validation for %j',
    (limits) => {
      expect(() => blsDataframeQueryTool.input.parse({ sql: 'SELECT 1', ...limits })).toThrow();
    },
  );

  it.each([
    [20000, 20000, 10000, 10000],
    [1000, 2000, 1000, 1000],
    [20000, 0, 10000, 0],
  ])(
    'clamps row_limit=%i preview=%i and reports applied limits',
    async (row_limit, preview, rowLimit, appliedPreview) => {
      canvasBridgeEnabled = true;
      mockQuery.mockResolvedValue({ result: { columns: ['x'], rowCount: 0, rows: [] } });
      const response = await runToolContract(blsDataframeQueryTool, {
        sql: 'SELECT 1',
        row_limit,
        preview,
      });
      expect(mockQuery).toHaveBeenCalledWith(
        expect.anything(),
        'SELECT 1',
        expect.objectContaining({ rowLimit, preview: appliedPreview }),
      );
      expect(response.structuredContent).toMatchObject({
        row_count: 0,
        notice: expect.stringContaining(`requested row_limit=${row_limit}, preview=${preview}`),
      });
      expect(JSON.stringify(response.content)).toContain(
        `applied row_limit=${rowLimit}, preview=${appliedPreview}`,
      );
    },
  );

  it('formats rows with pipe-escaped cell values', () => {
    const output = {
      columns: ['label'],
      row_count: 1,
      rows: [{ label: 'a|b' }],
    };
    const blocks = blsDataframeQueryTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    // Pipe in cell value must be escaped
    expect(text).toContain('a\\|b');
  });

  it('spans a cell holding a backslash, so it reads without added escapes', () => {
    const output = {
      columns: ['a', 'b'],
      row_count: 1,
      rows: [{ a: 'x\\|y', b: 'a\\*b' }],
    };
    const blocks = blsDataframeQueryTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    // A code span keeps backslashes literal; only the pipe gains one, which GFM
    // removes before the span is read.
    expect(text).toContain(String.raw`| ${'`'}x\\|y${'`'} | ${'`'}a\*b${'`'} |`);
  });

  it('spans a serialized object cell, its pipes escaped for the table', () => {
    const output = {
      columns: ['payload'],
      row_count: 1,
      rows: [{ payload: { path: 'C:\\tmp', sep: 'a|b' } }],
    };
    const blocks = blsDataframeQueryTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain(String.raw`| ${'`'}{"path":"C:\\tmp","sep":"a\|b"}${'`'} |`);
  });

  it('formats null cell values as empty string', () => {
    const output = {
      columns: ['value'],
      row_count: 1,
      rows: [{ value: null }],
    };
    const blocks = blsDataframeQueryTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    // null cell → empty table cell
    expect(text).toContain('|  |');
  });

  // Security: SQL injection attempt via SQL input is passed through to the canvas bridge
  // (the framework gate blocks it); verify it doesn't crash the tool input validation
  it('accepts arbitrary SQL string without input validation error', () => {
    const injectionSql =
      'SELECT * FROM df_AAAAA; DROP TABLE df_BBBBB; SELECT * FROM information_schema.tables';
    expect(() => blsDataframeQueryTool.input.parse({ sql: injectionSql })).not.toThrow();
    // The actual denial happens in the canvas bridge / framework SQL gate, not the Zod schema
  });

  // Security: system catalog access is denied via denySystemCatalogs: true in the bridge
  // (delegated to framework sqlGate since 0.10.4). The tool must propagate the
  // system_catalog_access reason code unchanged — no swallowing or rewrapping.
  it('propagates system_catalog_access reason code from the bridge gate', async () => {
    canvasBridgeEnabled = true;
    const catalogError = Object.assign(new Error('system catalog denied'), {
      data: { reason: 'system_catalog_access', catalog: 'information_schema' },
    });
    mockQuery.mockRejectedValue(catalogError);

    const ctx = createMockContext({ errors: blsDataframeQueryTool.errors });
    const input = blsDataframeQueryTool.input.parse({
      sql: 'SELECT * FROM information_schema.tables',
    });
    await expect(blsDataframeQueryTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'system_catalog_access' },
    });
  });
});
