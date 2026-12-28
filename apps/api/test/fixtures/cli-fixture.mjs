/**
 * Synthetic CLI fixture for isolated local-agent bridge tests.
 * Reads the prompt from stdin and writes a deterministic reply including args and prompt.
 * If args contain "--fixture-fail", exits non-zero with a synthetic stderr path/secret
 * so tests can verify stderr is never surfaced to clients.
 */
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdin += chunk;
});
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  if (args.includes('--fixture-fail')) {
    process.stderr.write(
      'synthetic failure at /opt/example/private/cli-secret.txt token=sk-fixture-secret\n'
    );
    process.exit(7);
  }
  const modelIndex = args.indexOf('--model');
  const model = modelIndex >= 0 ? args[modelIndex + 1] || '' : '';
  process.stdout.write(
    `\x1b[32mfixture-cli-ok\x1b[0m args=${JSON.stringify(args)} model=${model} prompt=${stdin}`
  );
});
