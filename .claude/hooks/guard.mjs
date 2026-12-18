// PreToolUse hook: exit code 2 blocks the tool call and shows stderr to the agent.
// It stops honest mistakes. CI (scripts/check-migrations.sh) is the actual enforcement, and for
// tournament-investigator the credentials of the MCP server are, which cannot write.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS = 'src/db/migrations';
// What tournament-investigator may use. Its tool list says the same; this also limits what Read opens,
// because .env holds credentials that can write.
const INVESTIGATOR_DOCUMENTS = ['AGENTS.md', 'DECISIONS.md', 'README.md', 'TASK.md'];
// SubagentHandback is how a subagent returns its report. It reads and changes nothing.
const INVESTIGATOR_TOOLS = [
  ...['check_scores_consistency', 'inspect_bet', 'explain_player_score', 'get_queue_health'].map(
    (name) => `mcp__tournament__${name}`,
  ),
  'SubagentHandback',
];
const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const { tool_name: tool, tool_input: input = {}, agent_type: agent } = JSON.parse(readFileSync(0, 'utf8'));

function block(reason) {
  console.error(reason);
  process.exit(2);
}

function isCommitted(file) {
  return spawnSync('git', ['cat-file', '-e', `HEAD:${file}`], { cwd: root }).status === 0;
}

// Follows symbolic links, so a link with an allowed name does not open another file.
function realPath(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

if (agent === 'tournament-investigator') {
  if (tool === 'Read') {
    const file = typeof input.file_path === 'string' ? realPath(path.resolve(root, input.file_path)) : '';
    if (!INVESTIGATOR_DOCUMENTS.some((name) => file === path.join(realPath(root), name))) {
      block(`tournament-investigator reads only ${INVESTIGATOR_DOCUMENTS.join(', ')} in the repository root.`);
    }
  } else if (!INVESTIGATOR_TOOLS.includes(tool)) {
    block(
      `tournament-investigator uses only Read, the diagnostic tools of the MCP server and the report handback, not ${tool}.`,
    );
  }
}

// The rules below are about writes. The hook runs for every tool, and reading stays allowed.
const target = tool === 'Read' ? undefined : (input.file_path ?? input.notebook_path);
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
