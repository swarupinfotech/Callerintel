#!/usr/bin/env node
/**
 * Runnable example: complete REST API flow against a running server.
 *
 * Start the API in another terminal (development configuration):
 *   cp .env.example .env        # adjust if needed (development mock/OTP providers)
 *   npm run build && npm start
 *
 * Then run:
 *   node examples/api-flow.mjs
 *
 * Environment overrides:
 *   CALLERINTEL_BASE_URL       default http://127.0.0.1:3000
 *   CALLERINTEL_DEMO_IDENTIFIER default demo@example.test
 *   CALLERINTEL_OTP_CODE       required when the server uses a real HTTP OTP provider
 *   CALLERINTEL_DEMO_NUMBER    default +919876543210
 */

const baseUrl = (process.env.CALLERINTEL_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const identifier = process.env.CALLERINTEL_DEMO_IDENTIFIER || 'demo@example.test';
const lookupNumber = process.env.CALLERINTEL_DEMO_NUMBER || '+919876543210';

async function api(method, path, { token, body, expect = 'json' } = {}) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  if (expect === 'text') {
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${method} ${path} -> HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    return { response, text };
  }

  const payload = await response.json();
  if (!response.ok || payload.success === false) {
    const error = payload.error || {};
    throw new Error(`${method} ${path} -> HTTP ${response.status} ${error.code || ''}: ${error.message || 'unknown error'}`);
  }
  return { response, data: payload.data, meta: payload.meta };
}

async function main() {
  console.log(`API base URL: ${baseUrl}\n`);

  // 1. Health
  const healthResponse = await fetch(`${baseUrl}/api/v1/health`);
  const health = await healthResponse.json();
  console.log(`Health: ${health.status} | version ${health.version} | database ${health.checks.database}`);
  console.log(
    `Provider: ${health.provider.name} (simulated: ${health.provider.simulated})` +
      (health.provider.simulated ? '  <-- development mock data; results are not real identities' : ''),
  );

  // 2. Request an OTP
  const login = await api('POST', '/auth/login', { body: { identifier } });
  console.log(`\nOTP requested for ${login.data.destinationMasked} (${login.data.channel}), expires ${login.data.expiresAt}`);

  // The development OTP provider returns the code in the response. A real HTTP
  // OTP provider sends it through your SMS/email channel and never returns it.
  const code = process.env.CALLERINTEL_OTP_CODE || login.data.developmentCode;
  if (!code) {
    throw new Error(
      'The server did not return a development code. Set CALLERINTEL_OTP_CODE to the code delivered by your OTP provider.',
    );
  }

  // 3. Verify the OTP and obtain a Bearer session token
  const verified = await api('POST', '/auth/verify-otp', {
    body: { identifier, challengeId: login.data.challengeId, code },
  });
  const token = verified.data.token;
  console.log(`Logged in as ${verified.data.user.identifierMasked}; session expires ${verified.data.expiresAt}`);

  // 4. Single lookup (JSON envelope)
  const search = await api('POST', '/search', { token, body: { number: lookupNumber } });
  console.log(`\nLookup ${search.data.phone.e164}: status=${search.data.status}`);
  if (search.data.caller) {
    console.log(`  caller: ${search.data.caller.displayName} [${search.data.caller.kind}]`);
  }
  console.log(`  confidence: ${search.data.confidence ? search.data.confidence.level : 'n/a'}`);
  console.log(`  provider: ${search.data.provider.name} (simulated: ${search.data.provider.simulated})`);
  console.log(`  disclaimer: ${search.data.disclaimer}`);
  console.log(`  requestId: ${search.meta.requestId}`);

  // 5. Same lookup rendered as CSV (server-side formatter)
  const csv = await api('POST', '/search?format=csv', {
    token,
    body: { number: lookupNumber },
    expect: 'text',
  });
  console.log('\nCSV response:');
  console.log(csv.text.split('\r\n').slice(0, 2).join('\n'));

  // 6. Bulk lookup (AT MOST 30 entries per REST request)
  const bulk = await api('POST', '/search/bulk', {
    token,
    body: {
      numbers: [lookupNumber, '+14155552671', 'not-a-number', lookupNumber],
      batchSize: 2,
      concurrency: 2,
    },
  });
  console.log('\nBulk summary:', JSON.stringify(bulk.data.summary));
  console.log(`Bulk batch ID: ${bulk.data.batchId}; batches: ${bulk.data.totalBatches}`);

  // 7. Owner-scoped history (metadata only: masked numbers, no caller names)
  const history = await api('GET', '/history?limit=5', { token });
  console.log(`\nHistory: ${history.data.total} record(s) for this user`);
  for (const item of history.data.items) {
    console.log(`  ${item.lookedUpAt}  ${item.numberMasked}  ${item.status}  provider=${item.provider}  batch=${item.batchId ?? '-'}`);
  }

  // 8. Logout revokes the session server-side
  const logout = await api('POST', '/auth/logout', { token });
  console.log(`\n${logout.data.message}`);

  try {
    await api('GET', '/history', { token });
    console.log('Unexpected: history request succeeded after logout.');
  } catch (error) {
    console.log(`After logout: ${error.message}`);
  }
}

main().catch((error) => {
  console.error(`\nAPI flow failed: ${error.message}`);
  console.error('Is the API server running with the development configuration from .env.example?');
  process.exitCode = 1;
});
