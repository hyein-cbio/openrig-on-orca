#!/usr/bin/env node
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { visualizerInputs } from './visualizer-inputs.mjs'
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const output = path.join(root, 'src', 'visualizer')
const producer = 'openrig-topology-assets-v1'

export async function buildVisualizer() {
  try {
    await readdir(output)
    const existing = JSON.parse(await readFile(path.join(output, 'assets.json'), 'utf8'))
    if (existing.producer !== producer) throw new Error('Refusing to replace unrecognized visualizer output')
  } catch (error) { if (error.code !== 'ENOENT' || error.path !== output) throw error }
  const temporary = await mkdtemp(path.join(root, 'src', '.visualizer-build-'))
  try {
    // Build the existing browser entry from Mermaid core; all entries share the pinned sanitizer.
    const mermaidCore = 'node_modules/mermaid/dist/mermaid.core.mjs'
    const entryPoints = { app: 'src/topology-client.mjs', topology: 'src/topology.mjs', workspace: 'src/plugin-client.mjs', 'mermaid/mermaid.esm.min': mermaidCore }
    const siblingModules = ['./topology.mjs', './mermaid/mermaid.esm.min.mjs']
    // The panel generates Dagre flowcharts; keep the other Mermaid loaders intact.
    // Fail the build when a Mermaid update changes the pinned loader registry.
    let removedElkLoader = false
    const omitElk = { name: 'omit-unused-mermaid-elk', setup(builder) {
      builder.onLoad({ filter: /[\\/]mermaid[\\/]dist[\\/]chunks[\\/]mermaid\.core[\\/]chunk-CFHHFPVC\.mjs$/ }, async ({ path: file }) => {
        const source = await readFile(file, 'utf8')
        const registration = /,\r?\n      \.\.\.elkLayoutLoaders\(\)(?=\r?\n    \] : \[\])/
        const loader = /^var elkLayoutLoaders = [\s\S]+?^\}, "elkLayoutLoaders"\);\r?\n/m
        if (!loader.test(source) || !registration.test(source)) throw new Error('Pinned Mermaid ELK registration changed')
        removedElkLoader = true
        return { contents: source.replace(registration, '').replace(loader, ''), loader: 'js', resolveDir: path.dirname(file) }
      })
    } }
    const viewer = await build({ absWorkingDir: root, metafile: true, entryPoints, bundle: true, splitting: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true, charset: 'utf8', legalComments: 'linked', outdir: temporary, outExtension: { '.js': '.mjs' }, external: siblingModules, plugins: [omitElk] })
    if (Object.values(viewer.metafile.outputs).some(file => file.imports.some(item => item.external && !siblingModules.includes(item.path)))) throw new Error('Browser bundle has an unexpected external import')
    const bundledInputs = Object.keys(viewer.metafile.inputs)
    if (!removedElkLoader || Object.keys(viewer.metafile.outputs).some(file => /(?:^|\/)elk-[^/]+\.mjs$/.test(file)) || bundledInputs.some(file => /(?:^|\/)elkjs\//.test(file))) throw new Error('ELK must not be bundled')
    const purify = bundledInputs.filter(file => /(?:^|\/)node_modules\/dompurify\//.test(file))
    if (purify.length !== 1 || !purify[0].startsWith('node_modules/dompurify/') || !bundledInputs.includes(mermaidCore)) {
      throw new Error('Mermaid and the viewer must bundle the same pinned DOMPurify module')
    }
    // DOMPurify's bundled regenerator header points to Babel's MIT license.
    // https://github.com/babel/babel/blob/bf3497da72a3c6385d049675955ffdb6b81c5fa0/packages/babel-helpers/LICENSE
    const regeneratorLicense = await readFile(path.join(root, 'vendor/babel-helpers/LICENSE'), 'utf8')
    for (const file of Object.keys(viewer.metafile.outputs).filter(name => name.endsWith('.LEGAL.txt'))) {
      const notice = path.resolve(root, file), contents = await readFile(notice, 'utf8')
      if (contents.includes('/*! regenerator-runtime --')) await writeFile(notice, contents + '\n' + regeneratorLicense)
    }
    const shell = await readFile(path.join(root, 'src', 'plugin.html'), 'utf8')
    const topology = await readFile(path.join(root, 'src', 'topology.html'), 'utf8')
    const body = /<body>([\s\S]*?)<\/body>/.exec(topology)?.[1]?.replace('<main class="studio">', '<section class="studio">').replace('</main>', '</section>')
    if (!body || shell.split('<!-- TOPOLOGY_CONTENT -->').length !== 2) throw new Error('Invalid unified panel template')
    await writeFile(path.join(temporary, 'plugin.html'), shell.replace('<!-- TOPOLOGY_CONTENT -->', body))
    const piEsp = path.join(root, 'vendor', 'pi-esp')
    await cp(path.join(piEsp, 'view.css'), path.join(temporary, 'pi-esp-view.css'))
    const versions = {}, packages = [], visited = new Set()
    await mkdir(path.join(temporary, 'licenses'))
    async function packageAt(name, from) {
      for (let directory = from; ; directory = path.dirname(directory)) {
        const candidate = path.join(directory, 'node_modules', name)
        try { return { directory: candidate, pkg: JSON.parse(await readFile(path.join(candidate, 'package.json'), 'utf8')) } }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        if (path.dirname(directory) === directory) throw new Error(`Missing dependency: ${name}`)
      }
    }
    async function notices(name, from) {
      const { directory, pkg } = await packageAt(name, from)
      const identity = `${pkg.name}@${pkg.version}`
      if (visited.has(identity)) return
      visited.add(identity)
      const destination = path.join(temporary, 'licenses', `${pkg.name.replace(/^@/, '').replaceAll('/', '__')}@${pkg.version}`)
      await mkdir(destination)
      const licenses = []
      for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isFile() && /^(licen[cs]e|copying|notice)([.-]|$)/i.test(entry.name) && !/\.(?:[cm]?js|ts|sh|py|bat|ps1|exe|map)$/i.test(entry.name)) {
        await cp(path.join(directory, entry.name), path.join(destination, entry.name)); licenses.push(entry.name)
      }
      packages.push({ name: pkg.name, version: pkg.version, license: pkg.license || 'See upstream package', repository: typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || '', distribution: `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`, licenses })
      for (const dependency of Object.keys(pkg.dependencies || {}).sort()) await notices(dependency, directory)
    }
    for (const name of ['mermaid', 'yaml', 'dompurify', 'marked']) {
      const { pkg } = await packageAt(name, root)
      versions[name] = { version: pkg.version, license: pkg.license }
      await notices(name, root)
    }
    versions['pi-esp'] = { version: '0.1.0', license: 'MIT' }
    for (const [name, version, repository, distribution] of [
      ['pi-esp', '0.1.0', 'https://github.com/phiat/pi-esp', 'Vendored browser snapshot (see SOURCE.md)'],
      ['orca-native-chat', '1.4.263', 'https://github.com/stablyai/orca', 'Adapted prompt layout only (see SOURCE.md)']
    ]) {
      const destination = path.join(temporary, 'licenses', `${name}@${version}`)
      await mkdir(destination)
      for (const file of ['LICENSE', 'SOURCE.md']) await cp(path.join(root, 'vendor', name, file), path.join(destination, file))
      packages.push({ name, version, license: 'MIT', repository, distribution, licenses: ['LICENSE'] })
    }
    packages.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, 'en'))
    await writeFile(path.join(temporary, 'licenses', 'packages.json'), JSON.stringify(packages, null, 2) + '\n')
    await writeFile(path.join(temporary, 'licenses', 'README.md'), '# Third-party notices\n\nThe bundled Mermaid core, YAML, DOMPurify, Marked and pi-esp view are redistributed under their upstream licenses. License and notice files for their production dependency closure are included here (some packages are metadata/type-only and not executed). See packages.json for exact versions, license declarations, distribution links and source repositories, including the EPL-2.0 ELK source repository. See pi-esp@0.1.0/SOURCE.md for the browser renderer and orca-native-chat@1.4.263/SOURCE.md for the adapted prompt layout. The Orca chat runtime is not bundled. The topology uses Dagre; the optional ELK runtime is not shipped. Source maps, fonts and native build tools are not shipped.\n')
    const files = []
    async function inventory(directory) {
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) await inventory(file)
        else { const bytes = await readFile(file); files.push({ path: path.relative(temporary, file).split(path.sep).join('/'), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }) }
      }
    }
    await inventory(temporary)
    const inputs = {}
    for (const file of visualizerInputs) inputs[file] = createHash('sha256').update(await readFile(path.join(root, file))).digest('hex')
    await writeFile(path.join(temporary, 'assets.json'), JSON.stringify({ producer, dependencies: versions, inputs, files }, null, 2) + '\n')
    await rm(output, { recursive: true, force: true })
    await rename(temporary, output)
    return { files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0), dependencies: versions, noticePackages: packages.length }
  } finally { await rm(temporary, { recursive: true, force: true }) }
}
if (process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()) console.log(JSON.stringify(await buildVisualizer(), null, 2))
