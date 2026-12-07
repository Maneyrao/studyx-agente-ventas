import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('portable Agent A consumer', () => {
  it('loads the real schemas and generator without a runtime alias or Botpress credentials', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'studyx-portable-import-'));
    const root = process.cwd();
    try {
      const config = path.join(directory, 'tsconfig.json');
      writeFileSync(config, JSON.stringify({ compilerOptions: {
        target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler',
        paths: { '@/*': [path.join(root, 'src/*')] },
      } }));
      const local = (file: string) => JSON.stringify(pathToFileURL(path.join(root, file)).href);
      const source = `import { registerHooks } from 'node:module';
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === '@botpress/runtime') throw new Error('BOTPRESS_RUNTIME_FORBIDDEN');
          return next(specifier, context);
        }});
        const { AgentATurnProposalV1Schema } = await import(${local('botpress-agent/src/schemas/agent-a-brain.ts')});
        const { generateDeepSeekAgentATurnProposalV1 } = await import(${local('botpress-agent/src/lib/conversation/agent-a-brain.ts')});
        const { resolveAgentAPlannerlessProposalV2 } = await import(${local('botpress-agent/src/lib/conversation/resolve-agent-a-plannerless.ts')});
        const { runAgentATurn } = await import(${local('src/features/orchestration/application/run-agent-a-turn.ts')});
        if (typeof runAgentATurn !== 'function') throw new Error('shared engine unavailable');
        if (AgentATurnProposalV1Schema.safeParse({}).success) throw new Error('invalid proposal accepted');
        if (typeof generateDeepSeekAgentATurnProposalV1 !== 'function' || typeof resolveAgentAPlannerlessProposalV2 !== 'function') throw new Error('engine unavailable');
        console.log('portable-engine-loaded');`;
      const consumer = path.join(directory, 'consumer.mts');
      writeFileSync(consumer, source);
      const result = execFileSync(process.execPath, ['--import', pathToFileURL(path.join(root, 'node_modules/tsx/dist/loader.mjs')).href, consumer], {
        cwd: root, encoding: 'utf8', timeout: 20_000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', TSX_TSCONFIG_PATH: config },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(result.trim()).toBe('portable-engine-loaded');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
