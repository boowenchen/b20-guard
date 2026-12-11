import {writeFile} from 'node:fs/promises';
// Keep the original public entry points while tsc preserves the shared data/ layout.
await writeFile(new URL('./build/server.js',import.meta.url),"import './mcp-server/server.js';\n");
await writeFile(new URL('./build/core.mjs',import.meta.url),"export * from './mcp-server/core.mjs';\n");
