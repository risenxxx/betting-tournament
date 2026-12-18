import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { BrokerSettings, DatabaseSettings } from './config.ts';

/** `not_configured`: the setting is missing. `invalid_configuration`: it is there and cannot be used. */
export type Unavailable = 'not_configured' | 'invalid_configuration';

export interface Settings {
  database: { url: string; statementTimeoutMs: number } | Unavailable;
  broker: { url: string; vhost: string } | Unavailable;
}

export const SETTING_NAMES = [
  'MCP_DATABASE_URL',
  'MCP_RABBITMQ_MANAGEMENT_URL',
  'MCP_RABBITMQ_VHOST',
  'MCP_STATEMENT_TIMEOUT_MS',
] as const;
type Values = Partial<Record<(typeof SETTING_NAMES)[number], string>>;

/**
 * Returns a function that gives the settings as they are now. It reads the file at every call, so a file that is
 * created or corrected after the start is used by the next tool call, without a restart of the client.
 *
 * A variable that the client set in the environment of the server wins over the file, and an empty one counts as
 * unset. If the file exists and cannot be read, a group whose URL the client set is used with the values of the
 * client, and the other group is not valid: what the file would have said about it is unknown. Only the four `MCP_` names are read: the server must never pick up `DATABASE_URL` of the app.
 *
 * `report` gets what is wrong, with the names of the settings and never their values. The same problem is reported
 * once, not at every call.
 */
export function settingsReader(fromClient: Values, file: string, report: (problem: string) => void): () => Settings {
  let reported = '';
  const explain = (problems: string[]) => {
    const problem = problems.join('\n');
    if (problem !== '' && problem !== reported) report(problem);
    reported = problem;
  };
  const parse = <T>(schema: z.ZodType<T>, values: Values, problems: string[]): T | undefined => {
    const parsed = schema.safeParse(values);
    // The messages of the schemas name the variable and the rule. The input is not part of them.
    if (!parsed.success) problems.push(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
    return parsed.data;
  };

  return () => {
    const problems: string[] = [];
    let fromFile: Values = {};
    let unreadable = false;
    try {
      fromFile = parseEnv(readFileSync(file, 'utf8'));
    } catch (error) {
      // No file is the state before the setup. Anything else, such as a directory of that name, is a mistake.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        problems.push(`Invalid configuration: ${file} cannot be read`);
        unreadable = true;
      }
    }
    const values: Values = {};
    for (const name of SETTING_NAMES) {
      const value = fromClient[name] || fromFile[name];
      if (value !== undefined) values[name] = value;
    }

    const database = parse(DatabaseSettings, values, problems);
    const broker = parse(BrokerSettings, values, problems);
    explain(problems);
    return {
      database:
        !database || (unreadable && !fromClient.MCP_DATABASE_URL)
          ? 'invalid_configuration'
          : database.MCP_DATABASE_URL === undefined
            ? 'not_configured'
            : { url: database.MCP_DATABASE_URL, statementTimeoutMs: database.MCP_STATEMENT_TIMEOUT_MS },
      broker:
        !broker || (unreadable && !fromClient.MCP_RABBITMQ_MANAGEMENT_URL)
          ? 'invalid_configuration'
          : broker.MCP_RABBITMQ_MANAGEMENT_URL === undefined
            ? 'not_configured'
            : { url: broker.MCP_RABBITMQ_MANAGEMENT_URL, vhost: broker.MCP_RABBITMQ_VHOST },
    };
  };
}
