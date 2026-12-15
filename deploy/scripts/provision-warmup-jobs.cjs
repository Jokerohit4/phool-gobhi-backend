#!/usr/bin/env node
/*
 * Provisions the production warm-up pings: one Cloud Scheduler job per service
 * that sends GET /health every five minutes, so Cloud Run keeps an instance
 * warm. Replaces the old local Windows task, which only worked while a
 * developer machine was on.
 *
 * Idempotent: re-running creates what is missing and updates what exists.
 *  - dedicated service account (no roles except run.invoker on each backend)
 *  - roles/run.invoker on every private backend in deploy/services.json
 *  - job warmup-<service>-prod per backend, authenticated with an OIDC token
 *  - job warmup-gateway-prod (the gateway /health is public, no token)
 * notification-service is skipped: it has its own tick job.
 *
 * Usage: node deploy/scripts/provision-warmup-jobs.cjs [--dry-run]
 * Needs a gcloud login that can manage IAM, Cloud Run and Cloud Scheduler.
 * Exit: 0 = done, 1 = a gcloud command failed.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const dryRun = process.argv.includes('--dry-run');
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'services.json'), 'utf8'));
const { project, region } = manifest;
const SCHEDULE = '*/5 * * * *';
const ACCOUNT_ID = 'health-warmup-prod';
const ACCOUNT = `${ACCOUNT_ID}@${project}.iam.gserviceaccount.com`;
const SKIP = new Set(['gateway', 'notification-service']);
const win = process.platform === 'win32';

// cmd.exe splits unquoted arguments, so quote anything with spaces or globs.
const quote = (arg) => (win && /[\s*]/.test(arg) ? `"${arg}"` : arg);

function gcloud(args, { mutates = false, allowFail = false } = {}) {
  if (mutates && dryRun) {
    console.log(`  [dry-run] gcloud ${args.join(' ')}`);
    return '';
  }
  try {
    return execFileSync('gcloud', args.map(quote), {
      encoding: 'utf8',
      shell: win,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    if (allowFail) return null;
    console.error(`gcloud ${args.slice(0, 4).join(' ')} failed:\n${error.stderr || error.message}`);
    process.exit(1);
  }
}

function upsertJob(name, url, oidc) {
  const base = [
    '--project', project, '--location', region, '--schedule', SCHEDULE,
    '--time-zone', 'Etc/UTC', '--uri', `${url}/health`, '--http-method', 'GET',
    '--attempt-deadline', '60s', '--description', `Keeps ${name.replace('warmup-', '')} warm`, '--quiet',
  ];
  if (oidc) base.push('--oidc-service-account-email', ACCOUNT, '--oidc-token-audience', url);
  const exists = gcloud(['scheduler', 'jobs', 'describe', name, '--project', project, '--location', region, '--format', 'value(name)'], { allowFail: true });
  gcloud(['scheduler', 'jobs', exists ? 'update' : 'create', 'http', name, ...base], { mutates: true });
  console.log(`${exists ? 'updated' : 'created'} ${name}`);
}

const serviceUrl = (cloudRunName) =>
  gcloud(['run', 'services', 'describe', cloudRunName, '--project', project, '--region', region, '--format', 'value(status.url)']);

console.log(`${dryRun ? 'DRY RUN: ' : ''}project=${project} region=${region}`);

const accountExists = gcloud(['iam', 'service-accounts', 'describe', ACCOUNT, '--project', project, '--format', 'value(email)'], { allowFail: true });
if (!accountExists) {
  gcloud(['iam', 'service-accounts', 'create', ACCOUNT_ID, '--project', project, '--display-name', 'Prod warm-up pings (Cloud Scheduler)'], { mutates: true });
  console.log(`created service account ${ACCOUNT}`);
}

for (const [key, entry] of Object.entries(manifest.services)) {
  if (SKIP.has(key)) continue;
  const cloudRunName = `${entry.cloudRunServiceBaseName || key}-prod`;
  const url = serviceUrl(cloudRunName);
  if (!url) { console.error(`cannot resolve ${cloudRunName}`); process.exit(1); }
  gcloud(['run', 'services', 'add-iam-policy-binding', cloudRunName, '--project', project, '--region', region,
    '--member', `serviceAccount:${ACCOUNT}`, '--role', 'roles/run.invoker', '--quiet'], { mutates: true });
  upsertJob(`warmup-${cloudRunName}`, url, true);
}

const gatewayUrl = serviceUrl('gateway-prod');
if (!gatewayUrl) { console.error('cannot resolve gateway-prod'); process.exit(1); }
upsertJob('warmup-gateway-prod', gatewayUrl, false);

console.log('Done. New IAM bindings can take a minute or two to apply before the first OIDC call succeeds.');
