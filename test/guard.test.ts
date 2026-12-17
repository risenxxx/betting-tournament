import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

// The PreToolUse hook gets the tool call as JSON on stdin. Exit code 2 blocks it.
function guard(command: string) {
  return spawnSync('node', ['.claude/hooks/guard.mjs'], {
    input: JSON.stringify({ tool_input: { command } }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: process.cwd() },
  }).status;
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
