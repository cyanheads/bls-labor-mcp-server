#!/usr/bin/env node
/**
 * @fileoverview bls-labor-mcp-server MCP server entry point. Registers all BLS tools
 * and initializes services via the framework's setup() callback.
 * @module index
 */

import { loadEnvFile } from 'node:process';
import { createApp, disabledTool, z } from '@cyanheads/mcp-ts-core';
import { normalizeEnv } from '@cyanheads/mcp-ts-core/config';
import { requestContextService, schedulerService, withExtra } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from './config/server-config.js';
import { blsDataframeDescribeTool } from './mcp-server/tools/definitions/bls-dataframe-describe.tool.js';
import { blsDataframeDropTool } from './mcp-server/tools/definitions/bls-dataframe-drop.tool.js';
import { blsDataframeQueryTool } from './mcp-server/tools/definitions/bls-dataframe-query.tool.js';
import { blsGetLatestTool } from './mcp-server/tools/definitions/bls-get-latest.tool.js';
import { blsGetSeriesTool } from './mcp-server/tools/definitions/bls-get-series.tool.js';
import { blsListSurveysTool } from './mcp-server/tools/definitions/bls-list-surveys.tool.js';
import { blsSearchSeriesTool } from './mcp-server/tools/definitions/bls-search-series.tool.js';
import { initBlsApiService } from './services/bls-api/bls-api-service.js';
import {
  getBlsCatalogService,
  initBlsCatalogService,
  scheduleBlsCatalogRefresh,
  shutdownBlsCatalogService,
} from './services/bls-catalog/bls-catalog-service.js';
import {
  initBlsObservationsService,
  shutdownBlsObservationsService,
} from './services/bls-observations/bls-observations-service.js';
import { runObservationsSubprocess } from './services/bls-observations/subprocess.js';
import { initCanvasBridge } from './services/canvas-bridge/canvas-bridge.js';

/**
 * Load .env before choosing tools without validating framework config outside
 * createApp's startup-error boundary. Native loading preserves exported values.
 */
try {
  loadEnvFile();
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
}
if (normalizeEnv({ provider: process.env.CANVAS_PROVIDER_TYPE }).provider === undefined) {
  process.env.CANVAS_PROVIDER_TYPE = 'duckdb';
}

/** Select tools without parsing config before createApp can report startup errors. */
const registrationEnv = normalizeEnv({
  canvasProviderType: process.env.CANVAS_PROVIDER_TYPE,
  dataframeDropEnabled: process.env.BLS_DATAFRAME_DROP_ENABLED,
});
const canvasEnabled = registrationEnv.canvasProviderType === 'duckdb';
const dataframeDropEnabled = z
  .stringbool()
  .default(false)
  .safeParse(registrationEnv.dataframeDropEnabled);

const canvasDisabled = {
  reason: 'DataCanvas is disabled in this deployment.',
  hint: 'CANVAS_PROVIDER_TYPE=duckdb',
};
const describeTool = canvasEnabled
  ? blsDataframeDescribeTool
  : disabledTool(blsDataframeDescribeTool, canvasDisabled);
const queryTool = canvasEnabled
  ? blsDataframeQueryTool
  : disabledTool(blsDataframeQueryTool, canvasDisabled);
const dropTool = !canvasEnabled
  ? disabledTool(blsDataframeDropTool, canvasDisabled)
  : dataframeDropEnabled.success && dataframeDropEnabled.data
    ? blsDataframeDropTool
    : disabledTool(blsDataframeDropTool, {
        reason: 'bls_dataframe_drop is disabled by default — TTL handles lifecycle.',
        hint: 'BLS_DATAFRAME_DROP_ENABLED=true',
      });

const canvasInstructions = canvasEnabled
  ? 'Large results spill to a DataCanvas dataframe: describe dataset.name with bls_dataframe_describe before using the table in bls_dataframe_query SQL.'
  : 'DataCanvas is disabled; full results return inline.';
const instructions = `Use bls_* for published US labor, price, and employment statistics. A free BLS_API_KEY is optional (25 requests/day without, 500 with). Surveys use two-letter codes; series use opaque SeriesIDs. Discover surveys with bls_list_surveys when needed (its searchCoverage marks the surveys bls_search_series reaches), resolve concepts through bls_search_series (offline, no quota), then use bls_get_series for history or bls_get_latest for a current observation. Under survey OE, bls_search_series composes OEWS SeriesIDs from code tables, marked composed and unconfirmed until bls_get_series returns them. Fetch series outside the offline index using a known BLS SeriesID. IDs are trimmed, uppercased, and deduplicated; batch history is more quota-efficient than per-series latest requests. ${canvasInstructions}`;

await createApp({
  name: 'bls-labor-mcp-server',
  title: 'bls-labor-mcp-server',
  instructions,
  skills: 'skills',
  landing: { requireAuth: false },
  // No tool asks the caller for input mid-handler, so nothing needs a session.
  sessionMode: 'stateless',
  // Sends nothing unless the user sets MCP_USAGE_REPORTING=true.
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  tools: [
    blsListSurveysTool,
    blsSearchSeriesTool,
    blsGetLatestTool,
    blsGetSeriesTool,
    describeTool,
    queryTool,
    dropTool,
  ],
  resources: [],
  prompts: [],

  async setup(core) {
    const cfg = getServerConfig();
    initBlsApiService(core.config, core.storage);
    initBlsCatalogService(core.config, core.storage);
    initBlsObservationsService();
    initCanvasBridge(core.canvas);

    // Load catalog in background — non-blocking. Until the index holds series,
    // bls_search_series throws catalog_loading while a harvest runs and
    // catalog_unavailable once one ends empty or stops. The hourly job, on
    // every transport, retries an empty index and re-harvests surveys whose
    // TTL lapsed or whose retry came due; teardown removes it.
    getBlsCatalogService()
      .load()
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[bls-labor-mcp-server] Catalog load error: ${msg}\n`);
      });
    await scheduleBlsCatalogRefresh();

    // Schedule observation mirror refresh — HTTP transport only.
    // Stdio operators run syncs out-of-band (e.g. `node dist/services/bls-observations/subprocess.js`).
    const transport = core.config?.mcpTransportType ?? 'stdio';
    if (
      cfg.observationsMirrorEnabled &&
      cfg.observationsMirrorRefreshCron &&
      transport === 'http'
    ) {
      const bootCtx = requestContextService.createRequestContext({
        operation: 'bls-observations-refresh-init',
      });
      core.logger.info('Scheduling observations mirror refresh', bootCtx);

      await schedulerService.schedule(
        'bls-observations-refresh',
        cfg.observationsMirrorRefreshCron,
        async (jobCtx) => {
          const logContext = (meta?: Readonly<Record<string, unknown>>) =>
            meta ? withExtra(jobCtx, meta) : jobCtx;
          const mirrorLog = {
            debug: (m: string, meta?: Readonly<Record<string, unknown>>) =>
              core.logger.debug(m, logContext(meta)),
            info: (m: string, meta?: Readonly<Record<string, unknown>>) =>
              core.logger.info(m, logContext(meta)),
            notice: (m: string, meta?: Readonly<Record<string, unknown>>) =>
              core.logger.notice(m, logContext(meta)),
            warning: (m: string, meta?: Readonly<Record<string, unknown>>) =>
              core.logger.warning(m, logContext(meta)),
            error: (m: string, meta?: Readonly<Record<string, unknown>>) =>
              core.logger.error(m, logContext(meta)),
          };
          // Offload to a subprocess — synchronous SQLite writes must not block
          // the server's event loop. WAL allows concurrent readers throughout.
          await runObservationsSubprocess({ log: mirrorLog });
        },
        'Incremental LABSTAT observation harvest into the bls-observations SQLite mirror.',
      );
      schedulerService.start('bls-observations-refresh');
    }
  },

  /**
   * Release the two SQLite handles setup() opened — the catalog index and the
   * observations mirror. Both are started before awaiting, so a failure in one
   * still closes the other. The catalog shutdown first removes its refresh job
   * and stops an in-flight harvest, which would otherwise reopen the store
   * after close(). The canvas and the observations refresh job are
   * framework-owned and disposed without a hook.
   */
  async teardown() {
    await Promise.all([shutdownBlsCatalogService(), shutdownBlsObservationsService()]);
  },
});
