# Agent notes

- After editing a file listed in `scripts/visualizer-inputs.mjs`, run `node scripts/build-visualizer.mjs`.
- Intentional changes to shared files require updating `test/fixtures/apple-silicon-baseline.json` (hashes, renamed/removed entries including the generated chunk, `sharedFeatureUpdate`) and the entry count in `test/intel-mac.test.mjs`.

## Verification

```sh
npm test
npx tsc --noEmit -p .
orca plugin test . --json
orca plugin check . --json
node scripts/test-topology-browser.mjs   # needs a running Orca
node scripts/test-pi-live-browser.mjs    # needs a running Orca
```

`scripts/preview-topology.mjs` reads the asset list at startup; restart it after rebuilding.
