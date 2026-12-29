/** Augents is a separate stdio server; native NanoClaw tools are not imported here. */
import './augent-notes.js';
import './augent-atl.js';
import './augent-calendar.js';
import './augent-scheduler.js';
import './augent-workspace.js';
import './observations-controller.js';
import '../mailbox/compose.js';
import { getAgentMailbox, readMailboxContext } from '../mailbox/index.js';
import { startMcpServer } from './server.js';

async function main(): Promise<void> {
  const mailbox = getAgentMailbox();
  await mailbox.start(await readMailboxContext());
  try {
    await startMcpServer((action) => mailbox.run(action), 'augents');
  } finally {
    await mailbox.stop();
  }
}

main().catch((error: unknown) => {
  console.error('[augents-mcp] Startup error:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
