import {existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {directory, localEnvironment, wrangler} from './local-tools.mjs';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--dry-run')) throw Error('Usage: node worker/release.mjs [--dry-run]');
const dry = args.includes('--dry-run');
const run = (program, argv, env) => {
  const result = spawnSync(program, argv, {cwd:directory, env, windowsHide:true, stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
};
const local = localEnvironment();
if (!existsSync(wrangler)) {
  const npm = process.platform === 'win32' ? path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js') : null;
  const install = ['ci','--ignore-scripts','--no-audit','--no-fund'];
  if (npm && existsSync(npm)) run(process.execPath,[npm,...install],local);
  else if (process.platform === 'win32') run(process.env.ComSpec || 'cmd.exe',['/d','/c','npm.cmd ci --ignore-scripts --no-audit --no-fund'],local);
  else run('npm',install,local);
}
const options = dry ? ['deploy','--dry-run','--outdir','.wrangler/bundle'] : ['deploy'];
const env = dry ? local : {...process.env, WRANGLER_WRITE_LOGS:'false', WRANGLER_SEND_METRICS:'false',
  TEMP:local.TEMP, TMP:local.TMP, TMPDIR:local.TMPDIR, NPM_CONFIG_CACHE:local.NPM_CONFIG_CACHE};
run(process.execPath,[wrangler,...options],env);
