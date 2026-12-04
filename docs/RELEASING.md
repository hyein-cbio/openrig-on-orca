# Release OpenRig for Orca

The Community release tag must match `version` in the root `orca-plugin.json`, with a `v` prefix. Orca installs the tagged repository root, using the same `src/worker.ts` on Intel and Apple Silicon. No npm package or platform-specific plugin artifact is required.

1. Review the exact release commit. Audit both lockfiles with `npm audit --audit-level=moderate` and `(cd managed-runtime && npm audit --audit-level=moderate)`. Run `npm run security:history`, `npm test`, `npm run typecheck`, `orca plugin validate . --json`, `orca plugin check . --json`, and `orca plugin test . --json`. If browser dependencies or inputs changed, rebuild the visualizer and verify the generated assets before tagging. Verify the shared package on macOS ARM64 and [native Intel](INTEL-CI.md) before claiming support for both in the listing.
2. Merge and push the release commit to the public [GitHub repository](https://github.com/hyein-cbio/openrig-on-orca). The root MIT license and format 2 manifest are already in the repository. Orca derives the publisher from the repository owner; no manifest `publisher` is needed.
3. Set the GitHub discovery topic `orca-plugin` in addition to the descriptive topics `agent-fleet`, `orchestration`, and `openrig`. Tag the reviewed release commit and push only that tag. From a checkout where `HEAD` is the reviewed and pushed commit:

   ```sh
   gh repo edit hyein-cbio/openrig-on-orca --add-topic orca-plugin --add-topic agent-fleet --add-topic orchestration --add-topic openrig
   tag="v$(node -p "require('./orca-plugin.json').version")"
   git tag -a "$tag" -m "OpenRig for Orca $tag"
   git push origin "refs/tags/$tag"
   ```

4. Check the [listing status](https://orca.dev/plugins/hyein-cbio/openrig-on-orca). When listed, verify installation and the trusted-worker permission prompt in a clean Orca profile. A GitHub Release page is optional; do not move or reuse a published tag. For updates, bump the manifest, package and root lockfile versions together and publish a new tag.
5. If the directory holds a release for `code` or `size` review, give maintainers the tag and commit, tracked file count and uncompressed size of the tagged tree, the relevant build source, any changes to the execution profile or capabilities, and a summary of release checks.

See [Orca's publishing instructions](https://orca.dev/plugins/add) and [listing policy](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-listing-policy.md).
