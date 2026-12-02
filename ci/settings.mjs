export const MACOS = { xcode: '26.4.1', resourceClass: 'm4pro.medium' }
export const NODE26_BASELINE = '26.13.0'
// The bare major is the rolling latest stable Node 26 lane in the pinned Node orb.
export const NODES = Object.freeze(['22.23.4', '24.22.1', NODE26_BASELINE, '26.13.1', '26'])
export const RIG_TARGETS = Object.freeze(['supported', 'latest'])
export const GITLEAKS = {
  version: '8.24.3',
  url: 'https://github.com/gitleaks/gitleaks/releases/download/v8.24.3/gitleaks_8.24.3_darwin_arm64.tar.gz',
  sha256: 'b90f13bb8c90ab72083d9b0c842e39dafb82c0e5c3f872f407366b7a58909013'
}
export const ORCA = {
  version: '1.4.258',
  url: 'https://github.com/stablyai/orca/releases/download/v1.4.258/orca-macos-arm64.dmg',
  sha256: '101a3452097ec303ef43b5e5ff06a86dfa8c534e17154c85be0a9297eba55199',
  bundleId: 'com.stablyai.orca', teamId: '6CX3WHS9HZ'
}
