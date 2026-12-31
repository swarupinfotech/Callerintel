/**
 * Runnable example: injecting your own DataProvider implementation.
 *
 *   npm run build
 *   node examples/sdk-custom-provider.cjs
 *
 * The provider below returns a clearly fictional demo record for the reserved
 * fictional number +1 202-555-0143 and marks itself `simulated: true`. Replace
 * it with an adapter for a source you are legally authorized to use; never
 * return invented identities from a production provider.
 */
const { CallerIntel, formatText } = require('../dist');

class DemoDirectoryProvider {
  constructor() {
    this.name = 'demo-directory';
    this.simulated = true;
  }

  /**
   * @param {string} e164 Normalized E.164 number, e.g. "+12025550143".
   * @param {{ requestId: string, signal?: AbortSignal }} context
   */
  async lookup(e164, context) {
    if (context.signal?.aborted) {
      throw new Error('Lookup was cancelled.');
    }
    if (e164 !== '+12025550143') {
      return { found: false };
    }
    return {
      found: true,
      caller: {
        name: 'Example Person',
        country: 'United States',
        region: 'District of Columbia',
      },
      confidence: 0.9,
      dataTimestamp: '2026-01-01T00:00:00.000Z',
      attribution: {
        source: 'Local demo directory',
        attribution: 'Fictional demonstration record. Not real caller data.',
        url: 'https://example.com/demo-directory',
      },
    };
  }
}

async function main() {
  const directory = new DemoDirectoryProvider();
  const client = new CallerIntel({
    provider: 'demo-directory',
    providers: [directory], // registered under its own `name`
    defaultCountry: 'US',
  });

  const hit = await client.search({ number: '(202) 555-0143' });
  console.log(formatText(hit));

  const miss = await client.search({ number: '+12025550100' });
  console.log(`\nSecond lookup -> status: ${miss.status}, caller: ${miss.caller}`);

  // The caller context is forwarded to the provider.
  const contextual = await client.search(
    { number: '+12025550143' },
    { requestId: 'example-request-0001', source: 'sdk' },
  );
  console.log(`Contextual lookup -> ${contextual.status}, confidence ${contextual.confidence.score}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
