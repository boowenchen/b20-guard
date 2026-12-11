import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { readFile } from 'node:fs/promises';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';

export async function connect(endpoint, overrides={}) {
  const client = new Client({name:'b20-inspector',version:'1.0.0'});
  // Only explicitly selected read-only service settings reach the local tool process.
  const env = Object.fromEntries(['B20_BASE_RPC','B20_GUARD','B20_GUARD_RPC','B20_GUARD_CHAIN_ID'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  const boundedFetch = (input, init = {}) => {
    const deadline = AbortSignal.timeout(90000);
    const signal = init.signal ? AbortSignal.any([init.signal,deadline]) : deadline;
    return fetch(input,{...init,signal});
  };
  const transport = endpoint ? new StreamableHTTPClientTransport(new URL(endpoint),{fetch:boundedFetch}) :
    new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./server.ts',import.meta.url))],env:{...env,...overrides}});
  await client.connect(transport);
  return client;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [name='list',data='{}'] = process.argv.slice(2);
  const client = await connect(process.env.B20_MCP_URL);
  try {
    const result = name==='list' ? (await client.listTools()).tools.map(t=>t.name) :
      await client.callTool({name,arguments:JSON.parse(data.startsWith('@') ? await readFile(data.slice(1),'utf8') : data)});
    if (result.isError) process.exitCode=1;
    console.log(JSON.stringify(result.structuredContent ?? result,null,2));
  } finally { await client.close(); }
}

