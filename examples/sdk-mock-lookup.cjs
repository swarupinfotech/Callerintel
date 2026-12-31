/**
 * Runnable example: single lookups with the synthetic development mock provider.
 *
 *   npm run build
 *   node examples/sdk-mock-lookup.cjs
 *
 * Every result produced by the mock provider is labeled as simulated data.
 * It is not a real caller identity and exists only for development and tests.
 */
const { CallerIntel, formatOutput, formatText, formatCsv } = require('../dist');

async function main() {
  const client = new CallerIntel({
    provider: 'mock',
    allowMockProvider: true,
    defaultCountry: 'IN',
    mockProviderOptions: { mode: 'found' },
  });

  console.log(`Provider: ${client.providerName} (simulated: ${client.providerSimulated})`);
  console.log(`Registered providers: ${client.providers.join(', ')}\n`);

  // National-format input uses the default country (IN).
  const found = await client.search({ number: '9876543210' });
  console.log('--- text format ---');
  console.log(formatText(found));

  // International input with an explicit country override.
  const usResult = await client.search({ number: '4155552671', defaultCountry: 'US' });
  console.log('--- CSV format ---');
  console.log(formatCsv(usResult));

  // The mock provider can also simulate "not found" and outage modes.
  const notFoundClient = new CallerIntel({
    provider: 'mock',
    allowMockProvider: true,
    mockProviderOptions: { mode: 'not-found' },
  });
  const notFound = await notFoundClient.search({ number: '+14155552671' });
  console.log(`Not-found mode -> status: ${notFound.status}, caller: ${notFound.caller}`);

  const failClient = new CallerIntel({
    provider: 'mock',
    allowMockProvider: true,
    mockProviderOptions: { mode: 'error' },
  });
  try {
    await failClient.search({ number: '+14155552671' });
  } catch (error) {
    console.log(`Error mode -> ${error.code}: ${error.message}`);
  }

  // The result is a plain object, so any formatter (or JSON.stringify) works.
  console.log('--- JSON keys ---');
  console.log(Object.keys(JSON.parse(formatOutput(found, 'json'))).join(', '));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
