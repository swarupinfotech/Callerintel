#!/usr/bin/env node
// Lightweight, dependency-free repository security scan.
//
// This is a defense-in-depth check, not a replacement for dedicated secret
// scanning (gitleaks/trufflehog), SAST, or dependency auditing. It fails when
// high-confidence credential material, local secret/runtime files, or
// disallowed data-source/PII integrations are found in the working tree.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-test',
  'coverage',
  'data',
  '.callerintel',
  '.idea',
  '.vscode',
]);
const SKIPPED_FILES = new Set(['package-lock.json', 'npm-shrinkwrap.json']);
const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.yml',
  '.yaml',
  '.example',
  '.txt',
  '.sql',
  '',
]);

const findings = [];
const files = [];

function addFinding(file, line, rule, message) {
  findings.push({ file, line, rule, message });
}

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      walk(join(directory, entry.name));
    } else if (entry.isFile()) {
      const fullPath = join(directory, entry.name);
      const rel = relative(ROOT, fullPath).replace(/\\/g, '/');
      files.push(rel);
      scanRuntimeArtifact(rel);
      if (!SKIPPED_FILES.has(entry.name)) {
        scanFileContent(rel, fullPath);
      }
    }
  }
}

function scanRuntimeArtifact(rel) {
  const base = rel.split('/').pop() ?? rel;
  const isExampleEnv = base === '.env.example';
  if (
    (base === '.env' || base.startsWith('.env.')) &&
    !isExampleEnv
  ) {
    addFinding(rel, 0, 'local-secret-file', 'Local .env file must not be present in the workspace/package.');
  }
  if (
    /\.(db|db-wal|db-shm|sqlite|sqlite3|pem|key|p12|pfx)$/i.test(base) ||
    rel.startsWith('data/') ||
    rel.startsWith('.callerintel/')
  ) {
    addFinding(rel, 0, 'runtime-artifact', 'Local runtime data, credentials, or private key files must not be present.');
  }
}

const CONTENT_RULES = [
  {
    id: 'private-key-block',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/,
    message: 'Private key material detected.',
  },
  {
    id: 'aws-access-key',
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
    message: 'AWS access key identifier detected.',
  },
  {
    id: 'github-token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/,
    message: 'GitHub token detected.',
  },
  {
    id: 'slack-token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    message: 'Slack token detected.',
  },
  {
    id: 'google-api-key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
    message: 'Google API key detected.',
  },
  {
    id: 'stripe-secret-key',
    pattern: /\bsk_live_[0-9A-Za-z]{16,}\b/,
    message: 'Stripe live secret key detected.',
  },
  {
    id: 'twilio-auth-token-assignment',
    pattern: /^\s*(?:export\s+)?TWILIO_AUTH_TOKEN\s*=\s*\S+/m,
    message: 'Twilio Account Auth Token is not used by this project and must not be configured.',
  },
  {
    id: 'twilio-api-secret-assignment',
    pattern: /^\s*(?:export\s+)?TWILIO_API_KEY_SECRET\s*=\s*\S+/m,
    message: 'A literal Twilio API key secret is assigned in a committed file.',
    allow: (rel) => rel === '.env.example',
  },
];

function scanFileContent(rel, fullPath) {
  const extension = extname(rel).toLowerCase();
  const base = rel.split('/').pop() ?? rel;
  if (!TEXT_EXTENSIONS.has(extension) && !base.startsWith('.') && base !== 'Dockerfile') {
    return;
  }
  let buffer;
  try {
    buffer = readFileSync(fullPath);
  } catch {
    return;
  }
  if (buffer.includes(0)) {
    return; // binary
  }
  const text = buffer.toString('utf8');

  // The documented example intentionally leaves the Twilio secret empty, so
  // the allow callback above still catches a filled-in value.
  for (const rule of CONTENT_RULES) {
    if (rule.allow?.(rel)) {
      continue;
    }
    const match = rule.pattern.exec(text);
    if (match) {
      const line = text.slice(0, match.index).split(/\r?\n/).length;
      addFinding(rel, line, rule.id, rule.message);
    }
  }

  // Source-only rules: the bundled code must not call undocumented caller-data
  // endpoints or implement prohibited identity/financial data features. This
  // scanner contains the rule patterns themselves, so it is excluded.
  if (
    rel !== 'scripts/security-scan.mjs' &&
    (rel.startsWith('src/') || rel.startsWith('scripts/') || rel.startsWith('examples/'))
  ) {
    const sourceRules = [
      {
        id: 'undocumented-truecaller-integration',
        pattern: /truecaller/i,
        message: 'Source must not reference Truecaller or undocumented Truecaller endpoints.',
      },
      {
        id: 'prohibited-pii-feature',
        pattern: /\b(?:aadhaar|pan_number|pan_verification|aadhaar_number)\b/i,
        message: 'Prohibited government-ID/financial features are not allowed in this project.',
      },
      {
        id: 'dynamic-code-execution',
        // Exclude member method calls such as ioredis `client.eval(script, ...)`:
        // only standalone JavaScript eval( and new Function( are prohibited.
        pattern: /(?<!\.)\b(?:eval\s*\(|new\s+Function\s*\()/,
        message: 'Dynamic code execution is not expected in source files.',
      },
    ];
    for (const rule of sourceRules) {
      const match = rule.pattern.exec(text);
      if (match) {
        const line = text.slice(0, match.index).split(/\r?\n/).length;
        addFinding(rel, line, rule.id, rule.message);
      }
    }
  }
}

// Workspace-level hygiene checks.
if (!existsSync(join(ROOT, '.env.example'))) {
  addFinding('.env.example', 0, 'missing-env-example', 'The documented environment example is missing.');
}
if (existsSync(join(ROOT, '.gitignore'))) {
  const ignore = readFileSync(join(ROOT, '.gitignore'), 'utf8');
  for (const required of ['.env', 'data/', 'coverage/', '.callerintel/']) {
    if (!ignore.includes(required)) {
      addFinding('.gitignore', 0, 'gitignore-missing-entry', `Expected .gitignore to ignore "${required}".`);
    }
  }
} else {
  addFinding('.gitignore', 0, 'missing-gitignore', 'A .gitignore protecting local secrets and data is required.');
}

walk(ROOT);

files.sort();
findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

console.log(`Security scan root: ${ROOT}`);
console.log(`Files scanned: ${files.length}`);
console.log(
  'Checks: high-confidence credential patterns, local secret/runtime artifacts, undocumented Truecaller/PII code, dynamic code execution, .env.example and .gitignore hygiene.',
);
if (findings.length === 0) {
  console.log('Result: PASS (0 findings)');
  process.exit(0);
}
console.error(`Result: FAIL (${findings.length} finding(s))`);
for (const finding of findings) {
  const location = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
  console.error(`  [${finding.rule}] ${location} - ${finding.message}`);
}
process.exit(1);
