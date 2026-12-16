/** Display labels are never service IDs or proxy routing keys. */
export function validAgentAlias(name) {
  return typeof name === 'string' && name.length <= 64 && name === name.trim()
    && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u.test(name);
}
