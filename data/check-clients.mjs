import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url)),evidence=join(root,'evidence'),scratch=join(root,'.local','client-check');
mkdirSync(scratch,{recursive:true});
const env={...process.env,TEMP:scratch,TMP:scratch,TMPDIR:scratch,PYTHONDONTWRITEBYTECODE:'1',
  FOUNDRY_CACHE_DIR:scratch,npm_config_cache:join(root,'.npm-cache'),B20_BASE_RPC:'https://mainnet.base.org'};
const node=process.execPath;
const npm=process.platform==='win32'?[node,join(dirname(node),'node_modules/npm/bin/npm-cli.js')]:['npm'];
const commands=[
  ['apex-mcp-build.txt',[...npm,'--prefix','mcp-server','run','build']],
  ['apex-mcp-tests.txt',[...npm,'--prefix','mcp-server','test']],
  ['apex-offline-verification.json',[node,'data/verify-edition.mjs']],
  ['apex-live-verification.json',[node,'verify-receipt.mjs','evidence/receipts/NVDAc-5.json','--rpc','https://base.drpc.org']],
  ['apex-mcp-transports.txt',[node,'mcp-server/tests/apex-transport.mjs']],
  ['apex-contract-mcp.json',[node,'mcp-server/tests/integration.mjs']]
];
const checks=[];
for (const [file,[program,...args]] of commands) {
  const started=new Date();
  const result=spawnSync(program,args,{cwd:root,env,encoding:'utf8',windowsHide:true,maxBuffer:8*1024*1024});
  if (result.error) throw result.error;
  const output=result.stdout+(result.stderr?'\n'+result.stderr:'');
  writeFileSync(join(evidence,file),output,'utf8');
  checks.push({file,startedAt:started.toISOString(),durationMs:Date.now()-started.getTime(),exitCode:result.status});
  writeFileSync(join(evidence,'apex-client-checks.json'),JSON.stringify(checks,null,2)+'\n','utf8');
  if(result.status!==0) throw Error('Acceptance failed; inspect '+file);
  console.log(file+' exit 0');
}
