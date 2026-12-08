/** Leave unconfigured NanoClaw groups alone. Tavily is registered under its canonical name. */
export function selectWebSearchServers<T>(servers: Record<string, T>, backend: string | undefined): Record<string, T> {
  if (backend !== 'off' && backend !== 'provider') return servers;
  const { tavily: _tavily, ...rest } = servers;
  return rest;
}

/** Provider mode preserves Codex defaults; both other modes explicitly disable its built-in tool. */
export function codexWebSearchArgs(backend: string | undefined): string[] {
  return backend === 'off' || backend === 'nanoclaw' ? ['-c', 'web_search="disabled"'] : [];
}
