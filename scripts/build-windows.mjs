#!/usr/bin/env node
// Build from pinned Electron, NSIS and ASAR inputs.
import { execFileSync } from 'node:child_process'
import { rendererEntry, windowsAssetHash, windowsBaselineHash, audioResource, audioSha256, appExecutable, legacyExecutable, officialElectronExeSha256, packagedExeSha256, rendererStyles, iconSvg, iconSvgSha256, iconIco, iconIcoSha256 } from './windows-assets.mjs'
import { embedWindowsIcon, verifyWindowsIconTransform, verifyExecutableIcon } from './pe-icon.mjs'
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { generateUninstallInclude } from './uninstall-manifest.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOOLS = path.join(ROOT, 'tools')
const DOWNLOADS = path.join(TOOLS, 'downloads')
function cliOption(name, fallback) {
  const eq = `--${name}=`
  const index = process.argv.findIndex(arg => arg === `--${name}` || arg.startsWith(eq))
  if (index < 0) return fallback
  if (process.argv[index].startsWith(eq)) return process.argv[index].slice(eq.length)
  if (!process.argv[index + 1]) throw new Error(`missing value for --${name}`)
  return process.argv[index + 1]
}
function rootDir(option, fallback) {
  const resolved = path.resolve(ROOT, cliOption(option, fallback))
  if (resolved === ROOT || !resolved.startsWith(ROOT + path.sep)) {
    throw new Error(`--${option} must resolve inside ${ROOT}`)
  }
  return resolved
}
const BUILD = rootDir('build-dir', 'build')
const STAGE = path.join(BUILD, 'win-unpacked')
const ASAR_SRC = path.join(BUILD, 'app-asar')
const RELEASE = rootDir('out-dir', 'release')
const EVIDENCE = rootDir('evidence-dir', 'evidence')

const APP_VERSION = '0.3.0'
const APP_NAME = 'Burmalda Desktop'
const INSTALLER_NAME = `Burmalda-Desktop-Setup-${APP_VERSION}-x64.exe`
const EXPECTED = {
  electronVersion: '45.4.1',
  electronExeSha256: officialElectronExeSha256,
  packagedExeSha256,
  electronZip: 'electron-v45.4.1-win32-x64.zip',
  electronUrl: 'https://github.com/electron/electron/releases/download/v45.4.1/electron-v45.4.1-win32-x64.zip',
  electronShasumsUrl: 'https://github.com/electron/electron/releases/download/v45.4.1/SHASUMS256.txt',
  electronZipSha256: '2ba6223afa9121f42831fefe92c434334907540165294fc56697449d12e7cfe9',
  electronShasumsSha256: 'a65788ca53fc87e70ed646027ea795cddd36a1c2660759f8ad0492f189833b94',
  nsisVersion: 'v3.10-2',
  nsisDebSha256: 'a467b73f6498fa77eb7f5e69dbb3a740bff67fb5a136b74e2d85d5f077478538',
  nsisCommonDebSha256: '85235ccadf16de6ea9d9893f06e37e4767fba23c18030a0b6f29e484adb57bf8',
  makensisSha256: '685c102ed01dede93ccf1d62533c31885702762b488a8364be98d7d162992c91',
  asarVersion: '4.3.4',
  asarIntegrity: 'sha512-wMqBW59rlXFknVi29koZopvKlHBEOy2m48kHagjOGV+oQ8rxMjHmPvfdRVb0J+5j6eRHsoU0WotaBNCaepVLIA==',
  asarLockSha256: 'f28bc11a597f41792470d4f80017378bc768a9efa1075cd7be5d96805b413ccd',
}
const DIST_ALLOWLIST = [
  rendererEntry,
  rendererStyles,
  'dist/assets/livekit-client.e2ee.worker-sT2wOSDR.js',
  'dist/fonts/LICENSE-OFL.txt',
  'dist/fonts/Lato-Medium.ttf',
  'dist/fonts/Lato-Regular.ttf',
  'dist/fonts/Lato-Semibold.ttf',
  'dist/index.html',
  'dist/share-pcm-worklet.js',
]
const ELECTRON_ALLOWLIST = [
  'electron/api-policy.cjs',
  'electron/main.cjs',
  'electron/permissions.cjs',
  'electron/platform-audio.cjs',
  'electron/preload.cjs',
  'electron/runtime-config.cjs',
  'electron/session-vault.cjs',
  'electron/share-audio.cjs',
  'electron/share-policy.cjs',
  'electron/share-runtime.cjs',
  'electron/stream-binding.cjs',
  'electron/windows-audio.cjs',
]
const WINDOWS_PATCHED = new Set([
  'electron/main.cjs',
  'electron/share-runtime.cjs',
  'electron/session-vault.cjs',
])
const WINDOWS_NEW = new Set([
  'electron/platform-audio.cjs',
  'electron/runtime-config.cjs',
  'electron/windows-audio.cjs',
])

const sha256 = data => createHash('sha256').update(data).digest('hex')
const fileSha256 = file => sha256(readFileSync(file))
const assertFile = file => {
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`missing required file: ${path.relative(ROOT, file)}`)
}
const assertHash = (file, expected, label) => {
  assertFile(file)
  const actual = fileSha256(file)
  if (actual !== expected) throw new Error(`${label} hash mismatch: expected ${expected}, got ${actual} (${file})`)
  return actual
}
const fixedEnv = (extra = {}) => ({
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: process.env.HOME || os.homedir(),
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  TZ: 'UTC',
  ...extra,
})
function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: ROOT,
    env: fixedEnv(options.env || {}),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  })
}
function walkFiles(root) {
  const out = []
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) out.push(full)
      else throw new Error(`unexpected non-regular entry: ${path.relative(root, full)}`)
    }
  }
  if (existsSync(root)) visit(root)
  return out
}
const relativeSorted = (root, files) => files.map(file => path.relative(root, file).split(path.sep).join('/')).sort((a, b) => a.localeCompare(b, 'en'))

if (APP_VERSION !== JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version) {
  throw new Error('package.json version drifted from the pinned Windows milestone version')
}

const electronDir = path.join(DOWNLOADS, 'electron')
const electronZip = path.join(electronDir, EXPECTED.electronZip)
const electronSums = path.join(electronDir, 'SHASUMS256.txt')
assertHash(electronSums, EXPECTED.electronShasumsSha256, 'Electron SHASUMS256.txt')
const vendorLine = readFileSync(electronSums, 'utf8').split(/\r?\n/).find(line => line.endsWith(`*${EXPECTED.electronZip}`) || line.endsWith(` ${EXPECTED.electronZip}`))
if (!vendorLine) throw new Error('vendor SHASUMS256 does not list the pinned Windows archive')
const vendorHash = vendorLine.split(/\s+/)[0]
if (vendorHash !== EXPECTED.electronZipSha256) throw new Error('vendor SHASUMS256 line for Windows archive changed')
assertHash(electronZip, EXPECTED.electronZipSha256, 'Electron Windows archive')
const electronZipEntries = run('/usr/bin/unzip', ['-Z1', electronZip]).trim().split(/\r?\n/).filter(Boolean)
if (!electronZipEntries.includes('electron.exe') || !electronZipEntries.includes('resources/default_app.asar')) {
  throw new Error('unexpected Electron Windows archive contents')
}
const zipTest = run('/usr/bin/unzip', ['-t', electronZip])
if (!/No errors detected/.test(zipTest)) throw new Error('Electron Windows archive failed unzip integrity test')

const nsisRoot = path.join(TOOLS, 'nsis-root')
const makensis = path.join(nsisRoot, 'usr/bin/makensis')
const nsisData = path.join(nsisRoot, 'usr/share/nsis')
assertHash(makensis, EXPECTED.makensisSha256, 'isolated makensis')
assertHash(path.join(DOWNLOADS, 'nsis/nsis_3.10-2ubuntu2_amd64.deb'), EXPECTED.nsisDebSha256, 'NSIS package')
assertHash(path.join(DOWNLOADS, 'nsis/nsis-common_3.10-2ubuntu2_all.deb'), EXPECTED.nsisCommonDebSha256, 'NSIS common package')
for (const stub of ['lzma_solid-amd64-unicode', 'uninst']) assertFile(path.join(nsisData, 'Stubs', stub))
const nsisVersion = run(makensis, ['-VERSION'], { env: { NSISDIR: nsisData } }).trim()
if (nsisVersion !== EXPECTED.nsisVersion) throw new Error(`unexpected NSIS version: ${nsisVersion}`)

const asarDir = path.join(TOOLS, 'asar')
const asarLock = path.join(asarDir, 'package-lock.json')
assertHash(asarLock, EXPECTED.asarLockSha256, 'isolated @electron/asar lockfile')
const asarPkg = JSON.parse(readFileSync(path.join(asarDir, 'node_modules/@electron/asar/package.json'), 'utf8'))
const lockedAsar = JSON.parse(readFileSync(asarLock, 'utf8')).packages['node_modules/@electron/asar']
if (asarPkg.version !== EXPECTED.asarVersion || lockedAsar.integrity !== EXPECTED.asarIntegrity) {
  throw new Error('isolated @electron/asar version/integrity mismatch')
}
const asarModule = await import(pathToFileURL(path.join(asarDir, 'node_modules/@electron/asar/lib/asar.js')).href)

const iconSvgPath = path.join(ROOT, iconSvg)
const iconIcoPath = path.join(ROOT, iconIco)
assertHash(iconSvgPath, iconSvgSha256, 'Burmalda icon source SVG')
assertHash(iconIcoPath, iconIcoSha256, 'Burmalda multi-size ICO')
const iconSvgBytes = readFileSync(iconSvgPath)
const iconIcoBytes = readFileSync(iconIcoPath)

for (const relative of [...DIST_ALLOWLIST, ...ELECTRON_ALLOWLIST]) {
  const pinned = windowsAssetHash(relative)
  if (!pinned && !WINDOWS_NEW.has(relative)) throw new Error(`runtime file has no pinned baseline: ${relative}`)
  const current = fileSha256(path.join(ROOT, relative))
  if (relative.startsWith('dist/') && current !== pinned) {
    throw new Error(`renderer payload drifted from the verified Windows inputs: ${relative}`)
  }
  if (relative.startsWith('electron/') && !WINDOWS_PATCHED.has(relative) && !WINDOWS_NEW.has(relative) && current !== windowsBaselineHash(relative)) {
    throw new Error(`unpatched electron file drifted from the pinned baseline: ${relative}`)
  }
}
for (const forbidden of ['dist/test', 'public/test', 'node_modules', 'artifacts', 'profiles']) {
  if (DIST_ALLOWLIST.some(file => file.startsWith(forbidden)) || ELECTRON_ALLOWLIST.some(file => file.startsWith(forbidden))) {
    throw new Error(`forbidden test/asset path in runtime allowlist: ${forbidden}`)
  }
}

rmSync(BUILD, { recursive: true, force: true })
mkdirSync(ASAR_SRC, { recursive: true })
mkdirSync(EVIDENCE, { recursive: true })
for (const relative of [...DIST_ALLOWLIST, ...ELECTRON_ALLOWLIST].sort((a, b) => a.localeCompare(b, 'en'))) {
  const from = path.join(ROOT, relative)
  const to = path.join(ASAR_SRC, relative)
  assertFile(from)
  mkdirSync(path.dirname(to), { recursive: true })
  copyFileSync(from, to)
}
const sourcePackage = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const runtimePackage = {
  name: sourcePackage.name,
  productName: APP_NAME,
  private: true,
  version: APP_VERSION,
  description: sourcePackage.description,
  type: 'module',
  main: 'electron/main.cjs',
}
const runtimePackageText = JSON.stringify(runtimePackage, null, 2) + '\n'
writeFileSync(path.join(ASAR_SRC, 'package.json'), runtimePackageText)
const asarEntries = [...DIST_ALLOWLIST, ...ELECTRON_ALLOWLIST, 'package.json']
  .sort((a, b) => a.localeCompare(b, 'en'))

// Pack with an explicit ordering file so identical inputs produce identical headers.
const orderingPath = path.join(BUILD, 'app-asar.ordering')
writeFileSync(orderingPath, asarEntries.join('\n') + '\n')
const asarPath = path.join(BUILD, 'app.asar')
await asarModule.createPackageWithOptions(ASAR_SRC, asarPath, { ordering: orderingPath, dot: false })
const listed = asarModule.listPackage(asarPath).map(entry => entry.replace(/^\/+/, '')).sort((a, b) => a.localeCompare(b, 'en'))
const listedFiles = listed.filter(entry => {
  const target = path.join(ASAR_SRC, entry)
  return existsSync(target) && lstatSync(target).isFile()
})
if (JSON.stringify(listedFiles) !== JSON.stringify(asarEntries)) {
  throw new Error(`ASAR allowlist mismatch:\nexpected ${asarEntries.join(', ')}\nactual   ${listedFiles.join(', ')}`)
}
for (const entry of asarEntries) {
  const packed = asarModule.extractFile(asarPath, entry)
  const source = readFileSync(path.join(ASAR_SRC, entry))
  if (sha256(packed) !== sha256(source)) throw new Error(`ASAR content mismatch: ${entry}`)
}

mkdirSync(STAGE, { recursive: true })
run('/usr/bin/unzip', ['-q', electronZip, '-d', STAGE])
// Electron prefers resources/app.asar when present; the bundled default app archive is
// dead weight and is removed so the final payload has one unambiguous application archive.
const defaultApp = path.join(STAGE, 'resources/default_app.asar')
assertFile(defaultApp)
rmSync(defaultApp)
mkdirSync(path.join(STAGE, 'resources'), { recursive: true })
copyFileSync(asarPath, path.join(STAGE, 'resources/app.asar'))
const audioSource = path.join(ROOT, 'native/build/burmalda-audio.exe')
const audioStaged = path.join(STAGE, audioResource)
if (!lstatSync(audioSource).isFile()) throw new Error('native helper must be a regular file')
assertHash(audioSource, audioSha256, 'Windows audio helper')
copyFileSync(audioSource, audioStaged)
assertHash(audioStaged, audioSha256, 'packaged Windows audio helper')
// Electron 45.4.1 App::IsPackaged checks the executable basename; electron.exe is
// explicitly treated as unpackaged. Stage the verified official PE as Burmalda.exe and
// replace only its RT_ICON/RT_GROUP_ICON resources with the genuine Burmalda ICO. The
// deterministic transform keeps the file size and every byte outside .rsrc identical.
const archivedElectronExe = path.join(STAGE, legacyExecutable)
assertFile(archivedElectronExe)
assertHash(archivedElectronExe, EXPECTED.electronExeSha256, 'official Electron executable')
const archivedElectronBytes = readFileSync(archivedElectronExe)
const { buffer: packagedExeBytes } = embedWindowsIcon(archivedElectronBytes, iconIcoBytes)
if (packagedExeBytes.length !== archivedElectronBytes.length) throw new Error('icon transform changed executable size')
if (sha256(packagedExeBytes) !== EXPECTED.packagedExeSha256) {
  throw new Error(`packaged Burmalda executable hash mismatch: ${sha256(packagedExeBytes)}`)
}
verifyWindowsIconTransform(archivedElectronBytes, packagedExeBytes, iconIcoBytes)
verifyExecutableIcon(packagedExeBytes, iconIcoBytes)
const electronExe = path.join(STAGE, appExecutable)
writeFileSync(electronExe, packagedExeBytes)
rmSync(archivedElectronExe)
assertHash(electronExe, EXPECTED.packagedExeSha256, 'packaged Burmalda executable')
if (existsSync(archivedElectronExe)) throw new Error('legacy electron.exe remained in staged payload')
const stagedEntries = relativeSorted(STAGE, walkFiles(STAGE))
const expectedEntries = [
  ...electronZipEntries.filter(entry => !entry.endsWith('/')).map(entry => (entry === legacyExecutable ? appExecutable : entry)),
  'resources/app.asar', audioResource,
].filter(entry => entry !== 'resources/default_app.asar').sort((a, b) => a.localeCompare(b, 'en'))
if (JSON.stringify(stagedEntries) !== JSON.stringify(expectedEntries)) {
  throw new Error('staged payload does not equal official Electron archive minus default_app.asar plus app.asar and pinned process audio helper')
}
if (asarEntries.some(entry => entry.includes('dist/test') || entry.includes('node_modules') || entry.includes('artifacts') || entry.includes('profile') || entry.includes('backup') || entry.includes('.env'))) {
  throw new Error('forbidden content in ASAR allowlist')
}

// Uninstaller safety: exact installed-file list, generated from the verified payload;
// no recursive RMDir and no wildcard deletion.
const uninstallListPath = path.join(BUILD, 'uninstall-files.nsi')
writeFileSync(uninstallListPath, generateUninstallInclude({ files: stagedEntries }))
rmSync(RELEASE, { recursive: true, force: true })
mkdirSync(RELEASE, { recursive: true })
const installerPath = path.join(RELEASE, INSTALLER_NAME)
const nsisArgs = [
  '-V4', '-WX',
  `-DAPP_VERSION=${APP_VERSION}`,
  '-DAPP_VERSION_QUAD=0.3.0.0',
  `-DSTAGE_DIR=${STAGE}`,
  `-DOUTFILE=${installerPath}`,
  `-DUNINSTALL_LIST=${uninstallListPath}`,
  `-DICON_FILE=${iconIcoPath}`,
  path.join(ROOT, 'installer.nsi'),
]
let nsisLog = ''
try {
  nsisLog = run(makensis, nsisArgs, { env: { NSISDIR: nsisData } })
} catch (error) {
  nsisLog = `${error.stdout || ''}${error.stderr || ''}`
  writeFileSync(path.join(EVIDENCE, 'nsis-build.log'), nsisLog)
  throw error
}
writeFileSync(path.join(EVIDENCE, 'nsis-build.log'), nsisLog)
assertFile(installerPath)
const installerBytes = readFileSync(installerPath)
verifyExecutableIcon(installerBytes, iconIcoBytes)
const installerHash = sha256(installerBytes)
const checksumText = `${installerHash}  ${INSTALLER_NAME}\n`
writeFileSync(path.join(RELEASE, 'SHA256SUMS'), checksumText)

const payload = walkFiles(STAGE)
  .map(file => {
    const relative = path.relative(STAGE, file).split(path.sep).join('/')
    const data = readFileSync(file)
    return {
      path: relative,
      bytes: data.length,
      sha256: sha256(data),
      role: relative === 'resources/app.asar' ? 'application-asar'
        : relative === audioResource ? 'windows-process-audio'
          : 'official-electron-runtime',
    }
  })
  .sort((a, b) => a.path.localeCompare(b.path, 'en'))
writeFileSync(path.join(EVIDENCE, 'payload-files.json'), JSON.stringify({ stage: STAGE, files: payload }, null, 2) + '\n')

const asarFileRows = asarEntries.map(entry => {
  const data = readFileSync(path.join(ASAR_SRC, entry))
  return { path: entry, bytes: data.length, sha256: sha256(data) }
})
writeFileSync(path.join(EVIDENCE, 'asar-files.json'), JSON.stringify({
  path: asarPath,
  bytes: statSync(asarPath).size,
  sha256: fileSha256(asarPath),
  entries: asarFileRows,
}, null, 2) + '\n')

const changedFromBaseline = [...DIST_ALLOWLIST, ...ELECTRON_ALLOWLIST]
  .filter(relative => windowsBaselineHash(relative) !== fileSha256(path.join(ROOT, relative)))
  .map(relative => ({
    path: relative,
    baselineSha256: windowsBaselineHash(relative) || null,
    windowsSha256: fileSha256(path.join(ROOT, relative)),
  }))
const manifest = {
  generatedAt: new Date().toISOString(),
  milestone: 'Windows x64 combined candidate: viewer controls + validated Opera mixed-tree window-audio branch with stale-grant epoch binding, preserving prior icon-only PE, PCM clocking/playback pacing, pre-auth parity and locked endpoints',
  runtimeClaim: 'Not executed on Windows. Only packaging, PE structure, ASAR/payload allowlist, origin/config policy and Linux-side unit tests were verified.',
  artifact: {
    file: INSTALLER_NAME,
    path: installerPath,
    bytes: installerBytes.length,
    sha256: installerHash,
    architecture: 'NSIS Target amd64-unicode (PE32+ x86-64 installer; x64 Electron runtime payload)',
    signing: 'unsigned; no signing bypass performed',
  },
  app: {
    name: sourcePackage.name,
    productName: APP_NAME,
    version: APP_VERSION,
    runtimePackage,
    runtimePackageSha256: sha256(runtimePackageText),
    asar: { bytes: statSync(asarPath).size, sha256: fileSha256(asarPath), entries: asarEntries.length },
  },
  electron: {
    version: EXPECTED.electronVersion,
    archive: EXPECTED.electronZip,
    archiveUrl: EXPECTED.electronUrl,
    archiveSha256: EXPECTED.electronZipSha256,
    vendorShasumsUrl: EXPECTED.electronShasumsUrl,
    vendorShasumsSha256: EXPECTED.electronShasumsSha256,
    vendorVerifiedBeforeUnpack: true,
    archiveBytes: statSync(electronZip).size,
    executable: appExecutable,
    renamedFrom: legacyExecutable,
    renamed: [{ from: legacyExecutable, to: appExecutable }],
    sourceExeSha256: EXPECTED.electronExeSha256,
    exeSha256: fileSha256(electronExe),
    icon: {
      source: iconSvg,
      sourceSha256: sha256(iconSvgBytes),
      ico: iconIco,
      icoSha256: sha256(iconIcoBytes),
      sizes: [16, 24, 32, 48, 64, 128, 256],
      transform: 'pe-icon-only-v1',
      changedSection: '.rsrc',
      bytesOutsideRsrcPreserved: true,
      executableBytesBefore: archivedElectronBytes.length,
      executableBytesAfter: packagedExeBytes.length,
    },
    archiveEntryCount: electronZipEntries.filter(entry => !entry.endsWith('/')).length,
    removed: ['resources/default_app.asar'],
    added: ['resources/app.asar', audioResource],
    audioSha256,
    payloadFileCount: payload.length,
    payloadBytes: payload.reduce((sum, row) => sum + row.bytes, 0),
  },
  toolchain: {
    host: 'Linux x86_64 (build host only; not a Windows runtime test)',
    node: process.version,
    electronZipSha256: EXPECTED.electronZipSha256,
    nsis: {
      version: nsisVersion,
      binarySha256: EXPECTED.makensisSha256,
      packages: {
        'nsis_3.10-2ubuntu2_amd64.deb': EXPECTED.nsisDebSha256,
        'nsis-common_3.10-2ubuntu2_all.deb': EXPECTED.nsisCommonDebSha256,
      },
      isolatedExtraction: 'tools/nsis-root (NSISDIR=tools/nsis-root/usr/share/nsis)',
      target: 'amd64-unicode',
    },
    asar: {
      version: EXPECTED.asarVersion,
      integrity: EXPECTED.asarIntegrity,
      lockfileSha256: EXPECTED.asarLockSha256,
      isolatedPath: 'tools/asar',
    },
  },
  source: {
    baseline: 'scripts/windows-assets.mjs',
    changedFromBaseline,
    allowlist: { dist: DIST_ALLOWLIST, electron: ELECTRON_ALLOWLIST, runtimePackage: ['package.json'] },
  },
  installer: {
    script: 'installer.nsi',
    scriptSha256: fileSha256(path.join(ROOT, 'installer.nsi')),
    icon: { file: iconIco, sha256: sha256(iconIcoBytes), installerAndUninstaller: true },
    fixedInstallDir: '$LOCALAPPDATA\\Programs\\Burmalda Desktop',
    userSelectableDirectory: false,
    requestExecutionLevel: 'user',
    uiLanguages: ['Russian', 'English'],
    shortcuts: ['Start Menu', 'Desktop'],
    uninstall: {
      generatedInclude: path.relative(ROOT, uninstallListPath).split(path.sep).join('/'),
      generatedIncludeSha256: fileSha256(uninstallListPath),
      exactInstalledFiles: stagedEntries.length,
      deletesUninstaller: true,
      recursiveRmdir: false,
      wildcardDeletes: false,
    },
  },
  evidence: {
    nsisLog: path.relative(ROOT, path.join(EVIDENCE, 'nsis-build.log')).split(path.sep).join('/'),
    nsisLogSha256: fileSha256(path.join(EVIDENCE, 'nsis-build.log')),
    payloadFiles: path.relative(ROOT, path.join(EVIDENCE, 'payload-files.json')).split(path.sep).join('/'),
    asarFiles: path.relative(ROOT, path.join(EVIDENCE, 'asar-files.json')).split(path.sep).join('/'),
    sha256sums: path.relative(ROOT, path.join(RELEASE, 'SHA256SUMS')).split(path.sep).join('/'),
  },
}
writeFileSync(path.join(EVIDENCE, 'build-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify({
  installer: installerPath,
  releaseDir: RELEASE,
  bytes: installerBytes.length,
  sha256: installerHash,
  asarSha256: manifest.app.asar.sha256,
  asarEntries: asarEntries.length,
  payloadFiles: payload.length,
  payloadBytes: manifest.electron.payloadBytes,
  uninstallIncludeSha256: manifest.installer.uninstall.generatedIncludeSha256,
}, null, 2))
