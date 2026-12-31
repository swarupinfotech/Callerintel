export function formatJson(data: unknown): string {
  const serialized = JSON.stringify(data, null, 2);
  return `${serialized ?? 'null'}\n`;
}
