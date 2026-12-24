export function isSafeId(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}
