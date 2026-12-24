import { messageOf } from '../app/errors.js';
import { CREDENTIAL_FIELDS } from '../infra/credentials.js';
import { inspectRepository, requireBuildable } from '../infra/git.js';
import type { Redactor } from '../infra/redact.js';
import { detectProject } from '../project/detect.js';
import { type ProviderId, providerInfo } from '../providers/catalog.js';
import { configuredProviders } from '../providers/registry.js';
import { CliError, type Deps } from './deps.js';
import { amount } from './format.js';
import { openSession, readConfig } from './session.js';

/** Checks everything a build needs, without starting one. */
export async function doctor(deps: Deps, redactor: Redactor): Promise<void> {
  let problems = 0;
  const ok = (text: string): void => deps.out(`  ok    ${text}`);
  const warn = (text: string): void => deps.out(`  warn  ${text}`);
  const fail = (text: string): void => {
    problems++;
    deps.out(`  FAIL  ${text}`);
  };

  deps.out('Repository');
  const repo = await inspectRepository(deps.cwd, deps.run);
  if (repo.remote === null) fail('there is no "origin" remote that providers can clone');
  else ok(`${repo.remote.host}/${repo.remote.path}`);
  try {
    requireBuildable(repo);
    ok(`commit ${repo.sha.slice(0, 7)} is pushed to ${repo.branch}`);
  } catch (error) {
    fail(messageOf(error));
  }

  const config = await readConfig(repo.root);
  const project = await detectProject(repo.root, config.directory);
  ok(`${project.framework} app in "${project.directory}"`);
  for (const warning of project.warnings) warn(warning);

  const session = await openSession(deps, redactor);
  const ids = configuredProviders(config);
  if (ids.length === 0) fail('no provider is configured: run "buildhop init"');
  for (const id of ids) {
    const info = providerInfo(id);
    deps.out(`\n${info.name}`);
    const adapter = session.adapters.find((a) => a.id === id);
    if (adapter === undefined) {
      fail(session.skipped.find((s) => s.id === id)?.reason ?? 'not ready');
      if (id in CREDENTIAL_FIELDS)
        for (const field of CREDENTIAL_FIELDS[id]) deps.out(`        ${field.label}: ${field.help}`);
      continue;
    }
    const support = adapter.supports({ framework: project.framework, target: config.target });
    if (support.supported) ok(`can build the "${config.target}" target`);
    else warn(support.reason ?? 'does not support this project');
    try {
      const quota = await adapter.getQuota();
      if (quota.blockedReason !== undefined) fail(`not used: ${quota.blockedReason}`);
      else
        ok(`credentials work, ${amount(quota.used, quota.unit)} of ${amount(quota.limit, quota.unit)} used`);
      if (quota.limit !== Infinity && quota.resetsAt === null && info.quota.reset === 'billing-cycle')
        warn(`the reset date is not known: set providers.${id}.billingDay in buildhop.json`);
    } catch (error) {
      fail(messageOf(error));
    }
    if (info.maturity === 'experimental') warn('this provider is experimental');
    moneyAdvice(id, warn);
  }
  if (problems > 0) throw new CliError(`\n${problems} ${problems === 1 ? 'problem' : 'problems'} to fix.`);
  deps.out('\nReady to build.');
}

function moneyAdvice(id: ProviderId, warn: (text: string) => void): void {
  const { overage } = providerInfo(id);
  if (overage.risk !== 'none') warn(`money: ${overage.advice}`);
}
