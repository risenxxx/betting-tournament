// PreToolUse hook: exit code 2 blocks the tool call and shows stderr to the agent.
// It stops honest mistakes. CI (scripts/check-migrations.sh) is the actual enforcement.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS = 'src/db/migrations';
const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const { tool_input: input = {}, agent_type: agent } = JSON.parse(readFileSync(0, 'utf8'));

function block(reason) {
  console.error(reason);
  process.exit(2);
}

function isCommitted(file) {
  return spawnSync('git', ['cat-file', '-e', `HEAD:${file}`], { cwd: root }).status === 0;
}

const target = input.file_path ?? input.notebook_path;
if (target) {
  const absolute = path.resolve(root, target);
  const directory = path.dirname(absolute);
  const file = path.relative(root, absolute);
  if (directory === path.join(root, MIGRATIONS) && isCommitted(file)) {
    block(`${file} is committed and therefore immutable. Add a new migration instead.`);
  }
  if (agent === 'test-engineer' && !file.startsWith(`test${path.sep}`)) {
    block(`test-engineer edits files in test/ only, not ${file}.`);
  }
}

// The shell removes a backslash before a line break, so such lines are one command.
const commands = (input.command ?? '').replace(/\\\n/g, '');
// Each simple command on its own, so a flag of a neighbouring command does not count.
for (const command of commands.split(/[;&|\n]+/)) {
  if (!/\bgit\b.*\bpush\b/.test(command)) continue;
  if (/\s(--force\S*|-[a-zA-Z]*f[a-zA-Z]*|\+\S+)(\s|$)/.test(command)) {
    block('Force push is not allowed in this repository.');
  }
}
