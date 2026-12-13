# bls-labor-mcp-server - Directory Structure

Generated on: 2026-12-13 20:12:08

```text
bls-labor-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   └── template.md
├── docs/
│   ├── design.md
│   ├── idea.md
│   └── observation-mirror.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── prune-musl-packages.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── bls-labor-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       └── definitions/
│   │           ├── bls-dataframe-describe.tool.ts
│   │           ├── bls-dataframe-drop.tool.ts
│   │           ├── bls-dataframe-query.tool.ts
│   │           ├── bls-get-latest.tool.ts
│   │           ├── bls-get-series.tool.ts
│   │           ├── bls-list-surveys.tool.ts
│   │           └── bls-search-series.tool.ts
│   ├── services/
│   │   ├── bls-api/
│   │   │   ├── bls-api-service.ts
│   │   │   ├── series-id-markdown.ts
│   │   │   └── types.ts
│   │   ├── bls-catalog/
│   │   │   ├── area-filter.ts
│   │   │   ├── bls-catalog-service.ts
│   │   │   ├── oews-composition.ts
│   │   │   └── types.ts
│   │   ├── bls-observations/
│   │   │   ├── bls-observations-service.ts
│   │   │   ├── ingester.ts
│   │   │   ├── subprocess.ts
│   │   │   └── types.ts
│   │   ├── bls-periods/
│   │   │   └── period-codes.ts
│   │   ├── canvas-bridge/
│   │   │   └── canvas-bridge.ts
│   │   └── labstat/
│   │       └── labstat-stream.ts
│   └── index.ts
├── tests/
│   ├── fixtures/
│   │   ├── labstat-listings/
│   │   │   ├── ce.files
│   │   │   ├── ce.listing
│   │   │   ├── ce.stale
│   │   │   ├── jt.files
│   │   │   ├── jt.listing
│   │   │   ├── jt.stale
│   │   │   ├── pc.files
│   │   │   ├── pc.listing
│   │   │   ├── pc.stale
│   │   │   ├── wp.files
│   │   │   ├── wp.listing
│   │   │   └── wp.stale
│   │   ├── bls-live-responses.ts
│   │   ├── duckdb-canvas.ts
│   │   ├── linear-time.test.ts
│   │   ├── linear-time.ts
│   │   └── markdown-read-back.ts
│   ├── integration/
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── agent-doc-entry.test.ts
│   ├── services/
│   │   ├── bls-api/
│   │   │   ├── bls-api-mirror.test.ts
│   │   │   ├── bls-api-service-retry.test.ts
│   │   │   ├── bls-api-service.test.ts
│   │   │   └── series-id-markdown.test.ts
│   │   ├── bls-catalog/
│   │   │   ├── area-filter.test.ts
│   │   │   ├── bls-catalog-lifecycle.test.ts
│   │   │   ├── bls-catalog-refresh.test.ts
│   │   │   ├── bls-catalog-service.test.ts
│   │   │   ├── oews-composition.test.ts
│   │   │   └── oews-fixtures.ts
│   │   ├── bls-observations/
│   │   │   ├── bls-observations-routing.test.ts
│   │   │   ├── bls-observations-service.test.ts
│   │   │   ├── ingester.test.ts
│   │   │   ├── labstat-fake.ts
│   │   │   ├── mirror-migration.test.ts
│   │   │   └── subprocess.test.ts
│   │   ├── bls-periods/
│   │   │   └── period-codes.test.ts
│   │   ├── canvas-bridge/
│   │   │   └── canvas-bridge.test.ts
│   │   ├── labstat/
│   │   │   └── labstat-stream.test.ts
│   │   └── service-shutdown.test.ts
│   ├── tools/
│   │   ├── bls-data-tools.service.test.ts
│   │   ├── bls-dataframe-describe.tool.test.ts
│   │   ├── bls-dataframe-drop.tool.test.ts
│   │   ├── bls-dataframe-markdown.test.ts
│   │   ├── bls-dataframe-query.canvas.test.ts
│   │   ├── bls-dataframe-query.tool.test.ts
│   │   ├── bls-get-latest.tool.test.ts
│   │   ├── bls-get-series.canvas.test.ts
│   │   ├── bls-get-series.tool.test.ts
│   │   ├── bls-list-surveys.tool.test.ts
│   │   ├── bls-search-series.catalog.test.ts
│   │   ├── bls-search-series.harvest.test.ts
│   │   └── bls-search-series.tool.test.ts
│   └── server-registration.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
