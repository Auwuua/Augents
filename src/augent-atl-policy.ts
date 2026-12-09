export function augentAtlEnabled(group: string, session?: string): boolean {
  return process.env.NANOCLAW_AUGENT_ATL === '1' &&
    group === process.env.NANOCLAW_AUGENT_ATL_GROUP_ID &&
    (session === undefined || session === process.env.NANOCLAW_AUGENT_ATL_SESSION_ID);
}
