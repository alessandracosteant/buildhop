import { readFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { Redactor } from '../infra/redact.js';
import { PROVIDER_IDS } from '../providers/catalog.js';
import * as commands from './commands.js';
import { demo } from './demo.js';
import { CliError, type Deps, EXIT } from './deps.js';
import { doctor } from './doctor.js';
import { init, type InitOptions } from './init.js';

const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

/** Runs one command and returns the exit code. All output passes through the redactor. */
export async function runCli(args: readonly string[], outer: Deps): Promise<number> {
  const redactor = new Redactor();
  const deps: Deps = {
    ...outer,
    out: (text) => outer.out(redactor.clean(text)),
    err: (text) => outer.err(redactor.clean(text)),
  };
  const program = new Command('buildhop')
    .description('Run iOS builds on the free plans of several CI providers, hopping when a quota runs out.')
    .version(version)
    .exitOverride()
    .configureOutput({
      writeOut: (text) => deps.out(text.trimEnd()),
      writeErr: (text) => deps.err(text.trimEnd()),
    })
    .addHelpText(
      'after',
      '\nExit codes: 1 failure, 2 no provider available, 3 a build may still be running.',
    );
  const providers = PROVIDER_IDS.join(', ');

  program
    .command('init')
    .description('detect the app and write the configuration files')
    .option('-d, --directory <path>', 'folder of the app, for monorepos')
    .option('-p, --provider <id...>', `providers to set up: ${providers}`)
    .option('-s, --set <provider.key=value...>', 'answer a question in advance')
    .option('-f, --force', 'rewrite generated files that changed')
    .action((options: InitOptions) => init(deps, options));
  program
    .command('login')
    .description('store credentials in the system keychain')
    .argument('<provider>')
    .action((provider: string) => commands.login(deps, redactor, provider));
  program
    .command('logout')
    .description('delete credentials from the system keychain')
    .argument('<provider>')
    .action((provider: string) => commands.logout(deps, redactor, provider));
  program
    .command('quota')
    .description('show what is left on every provider')
    .option('--json', 'machine-readable output')
    .action((options: { json?: boolean }) => commands.quota(deps, redactor, options));
  program
    .command('build')
    .description('build the current commit on the best provider')
    .option('-t, --target <target>', 'simulator, unsigned, signed or testflight')
    .option('-p, --provider <id>', 'use this provider only')
    .option('-n, --dry-run', 'show the choice and the figures, start nothing')
    .option('--json', 'machine-readable output, with --dry-run')
    .option('-o, --output <folder>', 'where to save the artifacts')
    .option('--no-download', 'leave the artifacts on the provider')
    .action((options: commands.BuildOptions) => commands.build(deps, redactor, options));
  program
    .command('status')
    .description('list recent jobs, or show one')
    .argument('[job]')
    .option('--json', 'machine-readable output')
    .action((job: string | undefined, options: { json?: boolean }) =>
      commands.status(deps, redactor, job, options),
    );
  program
    .command('download')
    .description('download the artifacts of a job, the last one by default')
    .argument('[job]')
    .option('-o, --output <folder>', 'where to save the artifacts')
    .action((job: string | undefined, options: { output?: string }) =>
      commands.download(deps, redactor, job, options),
    );
  program
    .command('cancel')
    .description('cancel a running job, the last one by default')
    .argument('[job]')
    .option('--forget', 'only close the job on this machine, after checking the provider')
    .action((job: string | undefined, options: { forget?: boolean }) =>
      commands.cancel(deps, redactor, job, options),
    );
  program
    .command('doctor')
    .description('check everything a build needs')
    .action(() => doctor(deps, redactor));
  program
    .command('demo')
    .description('watch a hop between simulated providers')
    .action(() => demo(deps));

  try {
    await program.parseAsync(args, { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof CliError) {
      deps.err(error.message);
      return error.exitCode;
    }
    const debug = deps.env['BUILDHOP_DEBUG'] === '1' && error instanceof Error;
    deps.err(debug ? (error.stack ?? error.message) : error instanceof Error ? error.message : String(error));
    return EXIT.failure;
  }
}
