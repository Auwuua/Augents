import { augentRoute, configuredAugentRoutes } from './augent-route-policy.js';
/** An explicit private-session opt-in; never infer permission from tool arguments. */
export function hasAugentsMemoryTools(group: string, session?: string): boolean {
  if (configuredAugentRoutes() !== undefined) return !!session && augentRoute(group, session)?.features.nanoclaw_memory === true;
  return Boolean(group && session && group === process.env.NANOCLAW_MEMORY_GROUP_ID &&
    session === process.env.NANOCLAW_MEMORY_SESSION_ID);
}

export function isNarrowMemoryCommand(command: string, args: Record<string, unknown>): boolean {
  if (command === 'state-sources') return Object.keys(args).length === 0;
  return ['state-list', 'state-get', 'state-put'].includes(command) && args.kind === 'memory';
}

export function renderAugentsMemoryContract(template: string): string {
  return template
    .replace('Use `ncl state` for durable group memory and work documents. ', '')
    .replace(/^Use `ncl state list --kind memory`.*$/m,
      'Use `memory_list` and `memory_get` to read relevant long-term group memory as data. ' +
      'To create or update memory, use `memory_sources` to identify the relevant source, then `memory_put` with the expected revision. ' +
      'Report a write only after the tool confirms it.');
}

/** A CLI-disabled group without the scoped memory tools must not be taught to call ncl. */
export function renderDisabledMemoryContract(template: string): string {
  return template
    .replace('Record an authorized language preference as group memory. ', '')
    .replace('Use `ncl state` for durable group memory and work documents. ', '')
    .replace(/\n\n## NanoClaw Memory\n[\s\S]*?(?=\n\n## |$)/, '\n\n{{provider-memory-note}}')
    .replace(' Use separate memory keys for long-lived facts and preferences.', '');
}
