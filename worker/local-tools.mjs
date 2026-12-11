import {spawn} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const directory = path.dirname(fileURLToPath(import.meta.url));
export const wrangler = path.join(directory, 'node_modules/wrangler/wrangler-dist/cli.js');
export function localEnvironment() {
  const local = path.join(directory, '.local');
  const dir = name => {
    const target = path.join(local, name);
    mkdirSync(target, {recursive:true});
    return target;
  };
  const keep = /^(Path|SystemRoot|SystemDrive|ComSpec|PATHEXT|OS|ProgramFiles(?:\(x86\))?|ProgramW6432|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|WINDIR|ALLUSERSPROFILE|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|LANG|LC_ALL)$/i;
  const system = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
  return {...system, TEMP:dir('tmp'), TMP:dir('tmp'), TMPDIR:dir('tmp'), USERPROFILE:dir('profile'),
    APPDATA:dir('appdata'), LOCALAPPDATA:dir('appdata'), XDG_CONFIG_HOME:dir('config'), XDG_CACHE_HOME:dir('cache'),
    NPM_CONFIG_CACHE:dir('npm-cache'), WRANGLER_LOG_PATH:dir('logs'), WRANGLER_WRITE_LOGS:'false',
    WRANGLER_SEND_METRICS:'false', WRANGLER_NO_SKILLS_UPDATE_PROMPTS:'true',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false', CI:'1', NO_COLOR:'1'};
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const params = process.argv.slice(2);
  if (!(params[0] === 'dev' || (params[0] === 'deploy' && params.includes('--dry-run')))) {
    throw Error('Use the package deploy command for an authenticated deployment.');
  }
  const processHandle = spawn(process.execPath, [wrangler, ...params],
    {cwd:directory, env:localEnvironment(), stdio:'inherit', windowsHide:true});
  processHandle.on('exit', code => { process.exitCode = code ?? 1; });
}
