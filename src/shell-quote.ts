/** `value` as one single-quoted POSIX shell word, with any `'` in it escaped. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}
