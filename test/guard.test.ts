import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';

// The PreToolUse hook gets the tool call as JSON on stdin. Exit code 2 blocks it.
function hook(call: { tool_name?: string; tool_input?: object; agent_type?: string }) {
  return spawnSync('node', ['.claude/hooks/guard.mjs'], {
    input: JSON.stringify(call),
    env: { ...process.env, CLAUDE_PROJECT_DIR: process.cwd() },
  }).status;
}
function guard(command: string) {
  return hook({ tool_input: { command } });
}

it.each([
  'git push --force',
  'git push -f origin HEAD',
  'git push origin +main',
  'git status && git push origin HEAD --force-with-lease',
  'git push origin HEAD \\\n  --force-with-lease',
  'git push origin HEAD --for\\\nce',
])('blocks the force push %j', (command) => {
  expect(guard(command)).toBe(2);
});

it.each([
  'git push -u origin HEAD',
  'git push origin HEAD \\\n  --set-upstream',
  // The flag belongs to another command.
  'git push origin HEAD\nrm -f notes.txt',
  'rm -f notes.txt \\\n  && git push origin HEAD',
])('allows %j', (command) => {
  expect(guard(command)).toBe(0);
});

const investigator = 'tournament-investigator';
const committedMigration = 'src/db/migrations/0001_create_bets_and_player_scores.ts';

it.each(['AGENTS.md', 'DECISIONS.md', 'README.md', 'TASK.md', path.resolve('README.md'), './docs/../TASK.md'])(
  'lets the investigator read %s',
  (file_path) => {
    expect(hook({ tool_name: 'Read', tool_input: { file_path }, agent_type: investigator })).toBe(0);
  },
);

it.each([
  '.env',
  '.env.mcp',
  path.resolve('.env'),
  'docker-compose.yml',
  'src/config.ts',
  'docs/README.md',
  '../README.md',
  'README.md/../.env',
  '/etc/passwd',
])('refuses the investigator to read %s', (file_path) => {
  expect(hook({ tool_name: 'Read', tool_input: { file_path }, agent_type: investigator })).toBe(2);
});

it('refuses a Read of the investigator that names no file', () => {
  expect(hook({ tool_name: 'Read', tool_input: {}, agent_type: investigator })).toBe(2);
});

it.each([
  'mcp__tournament__check_scores_consistency',
  'mcp__tournament__inspect_bet',
  'mcp__tournament__explain_player_score',
  'mcp__tournament__get_queue_health',
  // How a subagent hands its report back. Without it the investigation ends without an answer.
  'SubagentHandback',
])('lets the investigator call %s', (tool_name) => {
  expect(hook({ tool_name, tool_input: {}, agent_type: investigator })).toBe(0);
});

it.each([
  ['Bash', { command: 'cat .env' }],
  ['Grep', { pattern: 'DATABASE_URL', path: '.' }],
  ['Glob', { pattern: '.env*' }],
  ['Write', { file_path: 'README.md', content: '' }],
  ['Edit', { file_path: 'README.md' }],
  ['WebFetch', { url: 'https://example.com' }],
  ['Agent', { prompt: 'read .env' }],
  ['mcp__tournament__rebuild_scores', {}],
  ['mcp__other__inspect_bet', {}],
  ['mcp__tournament__inspect_bet_x', {}],
  ['SubagentHandbackX', {}],
  ['subagenthandback', {}],
  ['Subagent', {}],
  ['mcp__tournament__SubagentHandback', {}],
  ['mcp__other__SubagentHandback', {}],
])('refuses the investigator the tool %s', (tool_name, tool_input) => {
  expect(hook({ tool_name, tool_input, agent_type: investigator })).toBe(2);
});

it('refuses an investigator call without a tool name', () => {
  expect(hook({ tool_input: { file_path: 'README.md' }, agent_type: investigator })).toBe(2);
});

// The hook now sees every tool, so the older rules must still apply to writes and only to them.
it.each([{}, { agent_type: 'consistency-reviewer' }])('lets the agent %j read any file', (agent) => {
  expect(hook({ tool_name: 'Read', tool_input: { file_path: '.env' }, ...agent })).toBe(0);
  expect(hook({ tool_name: 'Read', tool_input: { file_path: committedMigration }, ...agent })).toBe(0);
  expect(hook({ tool_name: 'Read', tool_input: { file_path: 'src/config.ts' }, agent_type: 'test-engineer' })).toBe(0);
});

it.each(['Edit', 'Write'])('still blocks %s on a committed migration', (tool_name) => {
  expect(hook({ tool_name, tool_input: { file_path: committedMigration } })).toBe(2);
});

it('still keeps the edits of test-engineer in test/', () => {
  expect(hook({ tool_name: 'Edit', tool_input: { file_path: 'src/config.ts' }, agent_type: 'test-engineer' })).toBe(2);
  expect(hook({ tool_name: 'Write', tool_input: { file_path: 'test/new.test.ts' }, agent_type: 'test-engineer' })).toBe(
    0,
  );
});
