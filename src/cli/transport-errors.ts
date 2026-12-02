import { getLaunchdLabel, getSystemdUnit } from '../install-slug.js';
import { SOURCE_ROOT } from '../paths.js';

export function formatTransportError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes('ENOENT') || msg.includes('ECONNREFUSED')) {
    if (process.env.NANOCLAW_DEPLOYMENT_ROOT) {
      return [
        `ncl: cannot reach NanoClaw host (${msg}).`,
        `Start the host from ${SOURCE_ROOT} with the same NANOCLAW_DEPLOYMENT_ROOT.`,
        ``,
      ].join('\n');
    }
    return [
      `ncl: cannot reach NanoClaw host (${msg}).`,
      `Is the host running? Start it with: pnpm run dev`,
      `Or, if installed as a service:`,
      `  macOS:  launchctl kickstart -k gui/$(id -u)/${getLaunchdLabel()}`,
      `  Linux:  systemctl --user restart ${getSystemdUnit()}`,
      `  Linux without systemd (e.g. WSL):  bash start-nanoclaw.sh (from ${process.cwd()})`,
      ``,
    ].join('\n');
  }
  return `ncl: transport error: ${msg}\n`;
}
