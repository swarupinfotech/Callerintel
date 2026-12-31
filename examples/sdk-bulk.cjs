/**
 * Runnable example: bulk lookups with deduplication, validation, bounded
 * concurrency, and progress reporting (synthetic mock provider).
 *
 *   npm run build
 *   node examples/sdk-bulk.cjs
 */
const { CallerIntel, formatCsv } = require('../dist');

async function main() {
  const client = new CallerIntel({
    provider: 'mock',
    allowMockProvider: true,
    defaultCountry: 'IN',
    bulk: { batchSize: 2, concurrency: 2, maxNumbers: 100 },
  });

  const numbers = [
    '+919876543210',
    '9876543210', // duplicate of index 0 after normalization
    '+91 98765 43210', // duplicate of index 0 after normalization
    'not-a-phone-number', // invalid entry, reported but does not abort the run
    '+14155552671',
    '+44 7911 123456', // sample UK mobile number
  ];

  const report = await client.bulkSearch(
    { numbers, batchSize: 2, concurrency: 2 },
    {
      principalId: 'sdk:example',
      source: 'sdk',
      onProgress: (progress) => {
        console.log(
          `progress ${progress.processed}/${progress.total} (${progress.percentage}%) ` +
            `found=${progress.summary.success} duplicate=${progress.summary.duplicate} ` +
            `invalid=${progress.summary.invalid}`,
        );
      },
    },
  );

  console.log('\nSummary:', JSON.stringify(report.summary));
  console.log(`Batch ID: ${report.batchId}`);
  console.log(`Batches: ${report.totalBatches} (size ${report.batchSize}, concurrency ${report.concurrency})`);
  console.log('\nPer-entry status:');
  for (const entry of report.results) {
    const detail =
      entry.status === 'success' || entry.status === 'not_found'
        ? `${entry.phone.e164} -> ${entry.result.caller?.displayName ?? 'no caller'}`
        : entry.status === 'duplicate'
          ? `duplicate of index ${entry.duplicateOf} (${entry.phone.e164})`
          : `${entry.error.code}: ${entry.error.message}`;
    console.log(`  [${entry.index}] ${entry.status.padEnd(9)} ${entry.input.padEnd(18)} ${detail}`);
  }

  console.log('\nCSV report (first 3 lines):');
  console.log(formatCsv(report).split('\r\n').slice(0, 3).join('\n'));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
