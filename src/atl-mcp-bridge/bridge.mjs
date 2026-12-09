import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const allowed = new Set(['get_current_status', 'list_activity_types', 'list_intervals', 'time_report', 'log_interval']);
const entrypoint = fileURLToPath(new URL('./node_modules/atimelogger-mcp/dist/index.js', import.meta.url));
const executable = process.execPath;
const token = process.env.ATL_TOKEN;
const client = new Client({ name: 'augent-atl-host', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: executable, args: [entrypoint], stderr: 'pipe',
  env: token ? { ATL_TOKEN: token } : {},
});
transport.stderr?.resume();
let writeStarted = false;
try {
  const list = process.argv[2] === '--catalog';
  const request = list ? undefined : JSON.parse(readFileSync(0, 'utf-8'));
  if (!list && (!token || !allowed.has(request?.name) || !request.args ||
      typeof request.args !== 'object' || Array.isArray(request.args))) throw new Error('Invalid ATL request');
  await client.connect(transport, { timeout: 3500 });
  if (list) {
    console.log(JSON.stringify((await client.listTools(undefined, { timeout: 3500 })).tools.filter(t => allowed.has(t.name))));
  } else {
    writeStarted = request.name === 'log_interval';
    const result = await client.callTool({ name: request.name, arguments: request.args }, undefined, { timeout: 7500 });
    const content = Array.isArray(result.content)
      ? result.content.filter(c => c.type === 'text').map(c => ({ type: 'text', text: c.text.split(token).join('[redacted]') }))
      : [];
    if (!content.length) throw new Error('Empty ATL result');
    console.log(JSON.stringify({ content, isError: result.isError === true }));
  }
} catch {
  console.log(JSON.stringify({
    isError: true,
    content: [{ type: 'text', text: writeStarted
      ? 'ATL did not confirm the entry. Check recent intervals before retrying.'
      : 'The aTimeLogger query could not be completed.' }],
  }));
} finally {
  await client.close().catch(() => {});
}
