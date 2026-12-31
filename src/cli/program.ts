import { Command, CommanderError, InvalidArgumentError } from 'commander';
import { OUTPUT_FORMATS } from '../types/caller';
import { getVersion } from '../utils/version';
import { isAppError, type AppError } from '../utils/errors';
import { createNodeCliIo, type CliIo } from './io';
import type { CliEnvironment } from './services';
import {
  runApiKeyCreate,
  runApiKeyList,
  runApiKeyRevoke,
  runApiKeyRotate,
  runBulkSearch,
  runExport,
  runLogin,
  runLogout,
  runSearch,
  type ApiKeyCreateCliOptions,
  type BulkSearchCliOptions,
  type CliCommandContext,
  type ExportCliOptions,
  type LoginCliOptions,
  type SearchCliOptions,
} from './commands';

export interface RunCliOptions {
  env?: CliEnvironment;
  io?: CliIo;
}

function parsePositiveInteger(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }
  return parsed;
}

function parseFormatChoice(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!(OUTPUT_FORMATS as readonly string[]).includes(normalized)) {
    throw new InvalidArgumentError(`Format must be one of: ${OUTPUT_FORMATS.join(', ')}.`);
  }
  return normalized;
}

function addFormatOptions(command: Command, defaultFormatName: string): Command {
  return command
    .option('--format <format>', `Output format: ${OUTPUT_FORMATS.join(', ')} (default: ${defaultFormatName})`, parseFormatChoice)
    .option('--json', 'Shorthand for --format json')
    .option('--xml', 'Shorthand for --format xml')
    .option('--yaml', 'Shorthand for --format yaml')
    .option('--text', 'Shorthand for --format text')
    .option('--csv', 'Shorthand for --format csv')
    .option('-o, --output <file>', 'Write output to a file (atomically, owner-only permissions) instead of stdout');
}

/** Builds the Commander program. Exported for help/usage tests and CLI embedding. */
export function createProgram(options: { io: CliIo; env: CliEnvironment }): Command {
  const { io, env } = options;
  const context: CliCommandContext = { env, io };

  const program = new Command();
  program
    .name('callerintel')
    .description(
      'Provider-agnostic caller identification CLI. Lookups use an authorized data provider and require a verified OTP login session. Development mock data is always labeled.',
    )
    .version(getVersion(), '-V, --version', 'Print the CLI version')
    .helpOption('-h, --help', 'Display help')
    .showHelpAfterError('(run with --help for usage)')
    .configureOutput({
      writeOut: (text) => io.write(text),
      writeErr: (text) => io.writeError(text),
    })
    .exitOverride();

  program
    .command('login')
    .description('Log in with a one-time code sent by the configured authentication provider')
    .option('--identifier <email-or-phone>', 'Email address or phone number (prompted when omitted)')
    .option('--code <code>', 'Verification code for non-interactive use (prompted when omitted)')
    .addHelpText(
      'after',
      '\nThe session token is stored in the local session file with owner-only permissions.\n' +
        'In non-production environments the development OTP provider prints the code to stderr\n' +
        'because no SMS/email transport is configured. Production requires an HTTP OTP provider.\n',
    )
    .action(async (opts: LoginCliOptions) => {
      await runLogin(opts, context);
    });

  program
    .command('logout')
    .description('Revoke the current session on the server and delete the local session file')
    .option('--all', 'Revoke every active session for the logged-in user, not just the current one')
    .addHelpText(
      'after',
      '\nThe local session file is always removed. If the server cannot be reached or configuration\n' +
        'is unavailable, a warning is printed explaining that server-side revocation did not run.\n',
    )
    .action(async (opts: { all?: boolean }) => {
      await runLogout(context, opts);
    });

  const apiKeys = program
    .command('apikeys')
    .description('Manage durable API keys stored in the configured database');

  apiKeys
    .command('create')
    .description('Create an API key and print its secret once')
    .option('--id <id>', 'Key identifier ([A-Za-z0-9_-]{1,64}); generated when omitted')
    .option('--name <name>', 'Human-readable label (defaults to the id)')
    .option('--scopes <list>', 'Comma-separated scopes: search, bulk, history, admin (default: search,bulk,history)')
    .option('--expires-in-days <days>', 'Expire the key after this many days', parsePositiveInteger)
    .addHelpText(
      'after',
      '\nThe raw secret is printed once and only its keyed hash is stored. Requires database access\n' +
        'through the same configuration used by the API server. Admin scope grants API-key management.\n',
    )
    .action(async (opts: ApiKeyCreateCliOptions) => {
      await runApiKeyCreate(opts, context);
    });

  apiKeys
    .command('list')
    .description('List API key metadata (never secrets) as JSON')
    .action(async () => {
      await runApiKeyList(context);
    });

  apiKeys
    .command('rotate')
    .description('Replace the secret for an existing API key')
    .argument('<id>', 'API key identifier')
    .action(async (id: string) => {
      await runApiKeyRotate(id, context);
    });

  apiKeys
    .command('revoke')
    .description('Revoke an API key')
    .argument('<id>', 'API key identifier')
    .action(async (id: string) => {
      await runApiKeyRevoke(id, context);
    });

  addFormatOptions(
    program
      .command('search')
      .description('Look up caller information for a single phone number')
      .argument('<number>', 'Phone number in international format, or national format with --default-country')
      .option('--default-country <code>', 'ISO 3166-1 alpha-2 country for national-format numbers (defaults to DEFAULT_COUNTRY)'),
    'text',
  )
    .addHelpText(
      'after',
      '\nRequires a valid local session from "callerintel login". Default output is human-readable text.\n' +
        'Examples:\n' +
        '  callerintel search "+14155550123"\n' +
        '  callerintel search "+14155550123" --json\n' +
        '  callerintel search "9876543210" --default-country IN --format yaml\n',
    )
    .action(async (number: string, opts: SearchCliOptions) => {
      await runSearch(number, opts, context);
    });

  addFormatOptions(
    program
      .command('bulksearch')
      .description('Look up caller information for many phone numbers from a file')
      .argument('<file>', 'Text file with one number per line (# comments allowed), or a JSON array of strings')
      .option('--batch-size <count>', 'Numbers per internal batch (1-30; defaults to BULK_BATCH_SIZE)', parsePositiveInteger)
      .option('--concurrency <count>', 'Concurrent provider lookups per batch (1-10; defaults to BULK_CONCURRENCY)', parsePositiveInteger)
      .option('--quiet', 'Suppress progress lines on stderr'),
    'json',
  )
    .addHelpText(
      'after',
      '\nRequires a valid local session from "callerintel login". Duplicates, invalid entries, and\n' +
        'per-number provider failures are reported in the result instead of aborting the run.\n' +
        'Progress is written to stderr; the report goes to stdout or --output.\n' +
        'Examples:\n' +
        '  callerintel bulksearch numbers.txt\n' +
        '  callerintel bulksearch numbers.txt --batch-size 20 --format csv --output report.csv\n' +
        '  callerintel bulksearch numbers.json --quiet --yaml\n',
    )
    .action(async (file: string, opts: BulkSearchCliOptions) => {
      await runBulkSearch(file, opts, context);
    });

  addFormatOptions(
    program
      .command('export')
      .description('Convert saved JSON results to JSON, XML, YAML, text, or CSV')
      .argument('<results.json>', 'JSON file from search/bulksearch, or an API { success, data } response body'),
    'text',
  )
    .addHelpText(
      'after',
      '\nWithout --format, the format is inferred from the --output extension (.json, .xml, .yaml,\n' +
        '.csv, .txt); otherwise text is used. REST API envelopes are unwrapped automatically.\n' +
        'Examples:\n' +
        '  callerintel export results.json --yaml\n' +
        '  callerintel export bulk-results.json --output report.csv\n' +
        '  callerintel export search-response.json --xml --output search.xml\n',
    )
    .action(async (source: string, opts: ExportCliOptions) => {
      await runExport(source, opts, context);
    });

  program.addHelpText(
    'after',
    '\nExamples:\n' +
      '  callerintel login\n' +
      '  callerintel search "+14155550123" --json\n' +
      '  callerintel bulksearch numbers.txt --format csv --output report.csv\n' +
      '  callerintel export results.json --yaml\n' +
      '  callerintel logout\n\n' +
      'Configuration is read from the environment (and .env when the CLI entry point is used).\n' +
      'See README.md and .env.example for all variables. Simulated mock data is for development only.\n',
  );

  return program;
}

function formatAppErrorForCli(error: AppError): string {
  const lines = [`Error [${error.code}]: ${error.message}`];
  if (Array.isArray(error.details)) {
    for (const issue of error.details) {
      lines.push(`  - ${issue.path}: ${issue.message}`);
    }
  }
  if (error.retryAfterSeconds !== undefined) {
    lines.push(`  Retry after ${error.retryAfterSeconds} second(s).`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Runs the CLI in-process and returns the intended process exit code. Never
 * calls process.exit(), so tests and embedders can invoke it safely.
 */
export async function runCli(argv: string[], options: RunCliOptions = {}): Promise<number> {
  const io = options.io ?? createNodeCliIo();
  const env = options.env ?? process.env;
  const program = createProgram({ io, env });

  try {
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      // --help and --version write output and "fail" with exit code 0.
      return error.exitCode === 0 ? 0 : error.exitCode || 2;
    }
    if (isAppError(error)) {
      io.writeError(formatAppErrorForCli(error));
      return 1;
    }
    io.writeError(
      `Unexpected CLI error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    if (env.CALLERINTEL_DEBUG === 'true' && error instanceof Error && error.stack) {
      io.writeError(`${error.stack}\n`);
    }
    return 1;
  }
}
