import YAML from 'yaml';

export function formatYaml(data: unknown): string {
  return YAML.stringify(data, {
    lineWidth: 0,
    indent: 2,
  });
}
