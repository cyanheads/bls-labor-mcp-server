/**
 * @fileoverview Entrypoint integration tests for environment defaults and published skills.
 * @module tests/server-registration.test
 */
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const root = process.cwd();
let fixture: string;
let entry: string;
let preload: string;

const CLIENT_SCRIPT = `
  import { Client } from '@modelcontextprotocol/client';
  import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
  const transport = new StdioClientTransport({
    command: process.env.TEST_RUNTIME,
    args: ['--import', process.env.TEST_PRELOAD, process.env.TEST_ENTRY],
    cwd: process.env.TEST_CWD,
    env: process.env,
    stderr: 'pipe',
  });
  const stderr = [];
  transport.stderr?.on('data', (chunk) => stderr.push(String(chunk)));
  const client = new Client({ name: 'server-registration-test', version: '1.0.0' });
  let surface;
  try {
    await client.connect(transport, { timeout: 10000 });
    const tools = await client.listTools();
    const resources = client.getServerCapabilities()?.resources ? await client.listResources() : { resources: [] };
    const skill = resources.resources.find((resource) => resource.uri.includes('bls-labor-guide/SKILL.md'));
    const contents = skill ? await client.readResource({ uri: skill.uri }) : undefined;
    if (process.env.TEST_CALL_TOOL) {
      await client.callTool({ name: process.env.TEST_CALL_TOOL, arguments: {} });
    }
    surface = {
      names: tools.tools.map((tool) => tool.name),
      instructions: client.getInstructions(),
      skill: contents?.contents,
    };
  } finally {
    await client.close();
  }
  process.stdout.write(JSON.stringify({ ...surface, stderr: stderr.join('') }));
`;

/** Answers every request offline; logs each one when TEST_FETCH_LOG names a file. */
const OFFLINE_PRELOAD = `
  import { appendFileSync } from 'node:fs';
  globalThis.fetch = async (input, init) => {
    if (process.env.TEST_FETCH_LOG) {
      const url = input instanceof Request ? input.url : String(input);
      appendFileSync(process.env.TEST_FETCH_LOG, (init?.method ?? 'GET') + ' ' + url + '\\n');
    }
    return new Response('series_id\\tseries_title\\n', { status: 200 });
  };
`;

interface RegisteredSurface {
  instructions: string;
  names: string[];
  skill?: { text?: string }[];
  /** Everything the server wrote to stderr before it exited. */
  stderr: string;
}

beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'bls-registration-'));
  entry = join(fixture, 'index.mjs');
  preload = join(fixture, 'offline.mjs');
  await writeFile(preload, OFFLINE_PRELOAD);
  await writeFile(join(fixture, 'package.json'), await readFile(join(root, 'package.json')));
  await symlink(join(root, 'node_modules'), join(fixture, 'node_modules'));
  await cp(join(root, 'skills'), join(fixture, 'skills'), { recursive: true });
  const compiler = join(root, 'node_modules/esbuild/bin/esbuild');
  const flags = ['--bundle', '--platform=node', '--format=esm', '--packages=external'];
  // Keep the dual-role child module separate so its main-entry guard stays real.
  await execFileAsync(
    'node',
    [
      compiler,
      'src/services/bls-observations/subprocess.ts',
      ...flags,
      `--outfile=${join(fixture, 'services/bls-observations/subprocess.js')}`,
    ],
    { cwd: root },
  );
  await execFileAsync(
    'node',
    [
      compiler,
      'src/index.ts',
      ...flags,
      '--external:./services/bls-observations/subprocess.js',
      `--outfile=${entry}`,
    ],
    { cwd: root },
  );
});

afterAll(async () => {
  await rm(fixture, { recursive: true });
});

/** Keep all launch state isolated; the preload prevents every external request. */
async function launchEnv(extra: Record<string, string> = {}, dotenv?: string) {
  const cwd = await mkdtemp(join(fixture, 'client-'));
  if (dotenv !== undefined) await writeFile(join(cwd, '.env'), dotenv);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith('BLS_') &&
        !key.startsWith('CANVAS_') &&
        !key.startsWith('MCP_') &&
        key !== 'DO_NOT_TRACK' &&
        key !== 'NODE_OPTIONS',
    ),
  );
  return {
    cwd,
    env: {
      ...env,
      BLS_CATALOG_DB_PATH: ':memory:',
      BLS_OBSERVATIONS_MIRROR_ENABLED: 'false',
      LOGS_DIR: join(cwd, 'logs'),
      MCP_TRANSPORT_TYPE: 'stdio',
      OTEL_ENABLED: 'false',
      // A usage report's install ID lands here, never in the user's config directory.
      XDG_CONFIG_HOME: join(cwd, 'config'),
      ...extra,
    },
  };
}

async function runClient(
  runtime: string,
  launch: Awaited<ReturnType<typeof launchEnv>>,
  extra: Record<string, string> = {},
): Promise<RegisteredSurface> {
  const { stdout } = await execFileAsync('node', ['--input-type=module', '-e', CLIENT_SCRIPT], {
    cwd: root,
    env: {
      ...launch.env,
      TEST_RUNTIME: runtime,
      TEST_PRELOAD: preload,
      TEST_ENTRY: entry,
      TEST_CWD: launch.cwd,
      ...extra,
    },
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout) as RegisteredSurface;
}

async function readRegisteredSurface(
  runtime: string,
  extra: Record<string, string> = {},
  dotenv?: string,
): Promise<RegisteredSurface> {
  return runClient(runtime, await launchEnv(extra, dotenv));
}

/**
 * Runs one session that makes a single tool call, so the usage-report window is
 * not empty, then shuts the server down. Returns every request the server made,
 * as `METHOD url`, and its stderr.
 */
async function runCountedSession(runtime: string, extra: Record<string, string>) {
  const launch = await launchEnv(extra);
  const fetchLog = join(launch.cwd, 'fetch.log');
  await writeFile(fetchLog, '');
  const session = await runClient(runtime, launch, {
    TEST_CALL_TOOL: 'bls_list_surveys',
    TEST_FETCH_LOG: fetchLog,
  });
  const requests = (await readFile(fetchLog, 'utf8')).split('\n').filter(Boolean);
  return { requests, stderr: session.stderr };
}

const REPORT_REQUEST = 'POST https://telemetry.cyanheads.com/v1/reports';

describe.each(['node', 'bun'])('server registration on %s', (runtime) => {
  const coreTools = ['bls_list_surveys', 'bls_search_series', 'bls_get_latest', 'bls_get_series'];
  const canvasTools = [...coreTools, 'bls_dataframe_describe', 'bls_dataframe_query'];

  it('characterizes explicit canvas and drop registration', async () => {
    const surface = await readRegisteredSurface(runtime, {
      CANVAS_PROVIDER_TYPE: 'duckdb',
      BLS_DATAFRAME_DROP_ENABLED: 'true',
    });
    expect(surface.names).toEqual([...canvasTools, 'bls_dataframe_drop']);
    // Search reach per survey and composed OEWS IDs (#119, #121).
    expect(surface.instructions).toContain(
      'Discover surveys with bls_list_surveys when needed (its searchCoverage marks the surveys bls_search_series reaches)',
    );
    expect(surface.instructions).toContain(
      'Under survey OE, bls_search_series composes OEWS SeriesIDs from code tables, marked composed and unconfirmed until bls_get_series returns them.',
    );
  });

  it.each([undefined, '', '  ', `\${CANVAS_PROVIDER_TYPE}`])(
    'defaults an unconfigured provider (%s) to DuckDB',
    async (value) => {
      const surface = await readRegisteredSurface(
        runtime,
        value === undefined ? {} : { CANVAS_PROVIDER_TYPE: value },
      );
      expect(surface.names).toEqual(canvasTools);
      expect(surface.instructions).toContain('Large results spill');
    },
  );

  it.each(['false', 'true'])('honors exported none regardless of drop=%s', async (drop) => {
    const surface = await readRegisteredSurface(runtime, {
      CANVAS_PROVIDER_TYPE: 'none',
      BLS_DATAFRAME_DROP_ENABLED: drop,
    });
    expect(surface.names).toEqual(coreTools);
    expect(surface.instructions).toContain('full results return inline');
  });

  it('honors .env-only none from a neutral working directory', async () => {
    const surface = await readRegisteredSurface(runtime, {}, 'CANVAS_PROVIDER_TYPE=none\n');
    expect(surface.names).toEqual(coreTools);
  });

  it('preserves exported configuration over .env', async () => {
    const surface = await readRegisteredSurface(
      runtime,
      { CANVAS_PROVIDER_TYPE: 'none' },
      'CANVAS_PROVIDER_TYPE=duckdb\n',
    );
    expect(surface.names).toEqual(coreTools);
  });

  it('serves the actual guide when the client working directory has no skills', async () => {
    const surface = await readRegisteredSurface(runtime, { CANVAS_PROVIDER_TYPE: 'none' });
    expect(surface.skill?.[0]?.text).toContain('name: bls-labor-guide');
    expect(surface.skill?.[0]?.text).toContain('dataset.name');
  });

  it('sends no usage report unless MCP_USAGE_REPORTING=true', async () => {
    const session = await runCountedSession(runtime, {});
    expect(session.requests).not.toContain(REPORT_REQUEST);
    expect(session.stderr).not.toContain('Usage reporting');
  });

  it('sends no usage report under DO_NOT_TRACK even when opted in', async () => {
    const session = await runCountedSession(runtime, {
      MCP_USAGE_REPORTING: 'true',
      DO_NOT_TRACK: '1',
    });
    expect(session.requests).not.toContain(REPORT_REQUEST);
    expect(session.stderr).not.toContain('Usage reporting is on');
  });

  it('sends the usage report to the project receiver when opted in', async () => {
    const session = await runCountedSession(runtime, { MCP_USAGE_REPORTING: 'true' });
    expect(session.stderr).toContain(
      'Usage reporting is on: a summary of tool calls goes to https://telemetry.cyanheads.com/v1/reports once a day and at shutdown.',
    );
    expect(session.requests.filter((request) => request === REPORT_REQUEST)).toHaveLength(1);
  });

  it('sends the usage report to MCP_USAGE_REPORTING_ENDPOINT when set', async () => {
    const session = await runCountedSession(runtime, {
      MCP_USAGE_REPORTING: 'true',
      MCP_USAGE_REPORTING_ENDPOINT: 'http://127.0.0.1:9/reports',
    });
    expect(session.requests).toContain('POST http://127.0.0.1:9/reports');
    expect(session.requests).not.toContain(REPORT_REQUEST);
  });

  it.each(['BLS_DATAFRAME_DROP_ENABLED', 'MCP_HTTP_PORT'])(
    'prints a clean startup banner for invalid %s',
    async (variable) => {
      const launch = await launchEnv({ [variable]: 'not-valid' });
      const result = await execFileAsync(runtime, ['--import', preload, entry], {
        ...launch,
        timeout: 10000,
      }).catch((error: { code: number; stderr: string }) => error);
      expect(result).toMatchObject({ code: 1 });
      expect(result.stderr).toContain('Configuration error — server failed to start');
      expect(result.stderr).toContain(variable);
      expect(result.stderr).not.toContain('Core services constructed');
      expect(result.stderr).not.toMatch(/\n\s+at /);
    },
  );
});
