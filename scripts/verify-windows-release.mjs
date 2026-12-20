#!/usr/bin/env node
// Static checks for the installer, payload and ASAR; no Windows execution.
import { execFileSync } from 'node:child_process'
import { rendererEntry, windowsAssetHash, audioResource, audioSha256, appExecutable, legacyExecutable, officialElectronExeSha256, packagedExeSha256, rendererStyles, iconSvg, iconSvgSha256, iconIco, iconIcoSha256, windowsBaselineHash } from './windows-assets.mjs'
import { embedWindowsIcon, verifyWindowsIconTransform, verifyExecutableIcon, listIconSurfaces, parseIco } from './pe-icon.mjs'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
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
  if (resolved === ROOT || !resolved.startsWith(ROOT + path.sep)) throw new Error(`--${option} must resolve inside ${ROOT}`)
  return resolved
}
const SKIP_DETERMINISM = process.argv.includes('--skip-determinism')
const RELEASE = rootDir('out-dir', 'release')
const BUILD = rootDir('build-dir', 'build')
const EVIDENCE = rootDir('evidence-dir', 'evidence')
const STAGE = path.join(BUILD, 'win-unpacked')
const ASAR_SRC = path.join(BUILD, 'app-asar')
const APP_VERSION = '0.3.0'
const INSTALLER = `Burmalda-Desktop-Setup-${APP_VERSION}-x64.exe`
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
const EXPECTED_ASAR = [...DIST_ALLOWLIST, ...ELECTRON_ALLOWLIST, 'package.json'].sort((a, b) => a.localeCompare(b, 'en'))
const BANNED = /(?:^|\/)(?:dist\/test|public\/test|test|tests|node_modules|artifacts?|profiles?|backups?|\.env|session\.vault)(?:\/|$)|(?:\.map|\.pdb)$/i

const sha256 = data => createHash('sha256').update(data).digest('hex')
const fileSha256 = file => sha256(readFileSync(file))
const checks = []
function check(name, condition, details) {
  const row = { name, ok: Boolean(condition), ...(details === undefined ? {} : { details }) }
  checks.push(row)
  if (!row.ok) throw new Error(`VERIFY FAILED: ${name}${details ? ` (${details})` : ''}`)
}
function readJson(file) { return JSON.parse(readFileSync(file, 'utf8')) }
function walk(root) {
  const out = []
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'))
      else throw new Error(`unexpected non-file entry: ${full}`)
    }
  }
  visit(root)
  return out.sort((a, b) => a.localeCompare(b, 'en'))
}

const manifest = readJson(path.join(EVIDENCE, 'build-manifest.json'))
const sumsPath = path.join(RELEASE, 'SHA256SUMS')
const sums = readFileSync(sumsPath, 'utf8').trimEnd().split('\n')
check('release directory has exactly installer and SHA256SUMS', JSON.stringify(readdirSync(RELEASE).sort()) === JSON.stringify([INSTALLER, 'SHA256SUMS'].sort()), readdirSync(RELEASE).join(', '))
check('SHA256SUMS has one entry for the installer', sums.length === 1 && sums[0] === `${manifest.artifact.sha256}  ${INSTALLER}`, sums[0])
const installerPath = path.join(RELEASE, INSTALLER)
const installer = readFileSync(installerPath)
check('installer SHA256 matches build manifest and SHA256SUMS', sha256(installer) === manifest.artifact.sha256 && fileSha256(installerPath) === manifest.artifact.sha256, manifest.artifact.sha256)
check('installer bytes match manifest', installer.length === manifest.artifact.bytes, `${installer.length} bytes`)

const peOffset = installer.readUInt32LE(0x3c)
const machine = installer.readUInt16LE(peOffset + 4)
const optionalMagic = installer.readUInt16LE(peOffset + 24)
const subsystem = installer.readUInt16LE(peOffset + 24 + 68)
const characteristicDll = (installer.readUInt16LE(peOffset + 22) & 0x2000) !== 0
check('installer is an MZ/PE executable with a valid PE signature', installer[0] === 0x4d && installer[1] === 0x5a && installer.subarray(peOffset, peOffset + 4).toString('binary') === 'PE\0\0')
check('installer PE is amd64 (0x8664, PE32+ GUI)', machine === 0x8664 && optionalMagic === 0x20b && subsystem === 2 && !characteristicDll, { machine: `0x${machine.toString(16)}`, optionalMagic: `0x${optionalMagic.toString(16)}`, subsystem })
const fileOutput = execFileSync('/usr/bin/file', [installerPath], { encoding: 'utf8' }).trim()
check('file(1) identifies a Windows x86-64 GUI PE32+ installer', /PE32\+ executable.*MS Windows/.test(fileOutput) && /x86-64/.test(fileOutput), fileOutput)
const strings16 = execFileSync('/usr/bin/strings', ['-el', installerPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
check('installer version resources carry Burmalda Desktop and 0.3.0', strings16.includes('Burmalda Desktop') && strings16.includes('0.3.0') && strings16.includes('Burmalda Desktop Setup'), 'PE version strings found')

const actualStage = walk(STAGE)
const nsisLog = readFileSync(path.join(EVIDENCE, 'nsis-build.log'), 'utf8')
const uninstallIncludePath = path.join(BUILD, 'uninstall-files.nsi')
check('generated uninstall include exists and matches manifest', existsSync(uninstallIncludePath) && fileSha256(uninstallIncludePath) === manifest.installer?.uninstall?.generatedIncludeSha256)
const uninstallInclude = readFileSync(uninstallIncludePath, 'utf8')
const uninstallCommands = uninstallInclude.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith(';'))
check('uninstall include has no recursive RMDir or wildcards', !uninstallCommands.some(line => /\/r\b/i.test(line) || /[*?]/.test(line)))
check('generated uninstall list never blindly deletes legacy electron.exe', !uninstallCommands.some(line => /electron\.exe/i.test(line)))
const expectedDeletes = [...actualStage].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(entry => entry.split('/').join('\\')).concat('Uninstall.exe')
const actualDeletes = uninstallCommands.filter(line => line.startsWith('Delete ')).map(line => /^Delete "\$INSTDIR\\(.+)"$/.exec(line)?.[1]).filter(Boolean)
check('uninstall include deletes exactly every known payload file plus Uninstall.exe', JSON.stringify(actualDeletes) === JSON.stringify(expectedDeletes), `${actualDeletes.length} deletes vs ${expectedDeletes.length}`)
const uninstallRmdirs = uninstallCommands.filter(line => line.startsWith('RMDir ')).map(line => /^RMDir "\$INSTDIR(?:\\(.+))?"$/.exec(line))
const rmdirDirs = uninstallRmdirs.filter(Boolean).map(match => match[1] || '')
const expectedDirs = [...new Set(expectedDeletes.flatMap(entry => {
  const parts = entry.split('\\'); parts.pop(); const dirs = []
  while (parts.length) { dirs.push(parts.join('\\')); parts.pop() }
  return dirs
}))]
check('uninstall uses only explicit non-recursive RMDir for known dirs and root',
  uninstallRmdirs.every(Boolean) && rmdirDirs[rmdirDirs.length - 1] === '' && new Set(rmdirDirs).size === rmdirDirs.length
  && expectedDirs.every(dir => rmdirDirs.includes(dir)) && rmdirDirs.length === expectedDirs.length + 1,
  rmdirDirs.join(' | '))
check('NSIS build log shows no recursive RMDir or wildcard deletes', !/RMDir:\s*\/r\b/i.test(nsisLog) && !/Delete:.*[*?]/.test(nsisLog))
const logDeletes = [...nsisLog.matchAll(/^Delete: "\$INSTDIR\\([^"\r\n]+)"$/gm)].map(match => match[1])
check('built NSIS log contains every exact uninstall Delete command', JSON.stringify(logDeletes) === JSON.stringify(expectedDeletes), `${logDeletes.length} exact deletes in log`)
check('fixed per-user install dir, no directory page, Russian UI and both shortcuts are in the compiled script log',
  nsisLog.includes('InstallDir: "$LOCALAPPDATA\\Programs\\Burmalda Desktop"')
  && !nsisLog.includes('MUI_PAGE_DIRECTORY')
  && /Name: "Burmalda Desktop"/.test(nsisLog)
  && nsisLog.includes('CreateShortcut: "$SMPROGRAMS\\Burmalda Desktop\\Burmalda Desktop.lnk"->"$INSTDIR\\Burmalda.exe"')
  && nsisLog.includes('CreateShortcut: "$DESKTOP\\Burmalda Desktop.lnk"->"$INSTDIR\\Burmalda.exe"')
  && nsisLog.includes('DisplayIcon=$INSTDIR\\Burmalda.exe')
  && nsisLog.includes('Delete: "$DESKTOP\\Burmalda Desktop.lnk"')
  && nsisLog.includes('File: "Burmalda.exe"')
  && !nsisLog.includes('$INSTDIR\\electron.exe')
  && !nsisLog.includes('File: "electron.exe"')
  && nsisLog.includes('Processed 1 file'))
check('packaged installer script is the Windows-safety revision', fileSha256(path.join(ROOT, 'installer.nsi')) === manifest.installer?.scriptSha256,
  manifest.installer?.scriptSha256)
check('NSIS log shows a genuinely 64-bit target', nsisLog.includes('Target: amd64-unicode'))
check('installer script passes the verified Burmalda ICO to installer and uninstaller icons',
  (nsisLog.includes('!define: "ICON_FILE"=') || nsisLog.includes('Command line defined: "ICON_FILE=')) &&
  nsisLog.includes('!define: "MUI_ICON"=') && nsisLog.includes('!define: "MUI_UNICON"=') &&
  nsisLog.includes('burmalda.ico"'))
const iconIcoPath = path.join(ROOT, iconIco)
const iconSvgPath = path.join(ROOT, iconSvg)
const iconIcoBytes = readFileSync(iconIcoPath)
check('Burmalda icon source SVG matches the authoritative favicon hash',
  fileSha256(iconSvgPath) === iconSvgSha256 && iconSvgSha256 === '897444aeee24c43856e184302f5115ab7f2089e3e96485ccc32ea47345bd68f1')
check('Burmalda multi-size ICO is pinned and contains all seven sizes',
  fileSha256(iconIcoPath) === iconIcoSha256 &&
  JSON.stringify(parseIco(iconIcoBytes).map(image => image.width)) === JSON.stringify([16, 24, 32, 48, 64, 128, 256]),
  iconIcoSha256)
let installerIconCheck = true
let installerIconDetail = ''
try { verifyExecutableIcon(installer, iconIcoBytes) } catch (error) { installerIconCheck = false; installerIconDetail = error.message }
check('installer PE carries the genuine multi-size Burmalda icon', installerIconCheck, installerIconDetail)

const electronZip = path.join(ROOT, 'tools/downloads/electron/electron-v45.4.1-win32-x64.zip')
const zipFiles = execFileSync('/usr/bin/unzip', ['-Z1', electronZip], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  .trim().split(/\r?\n/).filter(entry => entry && !entry.endsWith('/')).sort((a, b) => a.localeCompare(b, 'en'))
check('official Electron archive contains electron.exe for the pinned rename', zipFiles.includes(legacyExecutable))
const mappedZipFiles = zipFiles.map(entry => (entry === legacyExecutable ? appExecutable : entry))
const expectedStage = [...mappedZipFiles.filter(entry => entry !== 'resources/default_app.asar'), 'resources/app.asar', audioResource].sort((a, b) => a.localeCompare(b, 'en'))
check('final runtime payload set is exact', JSON.stringify(actualStage) === JSON.stringify(expectedStage), `${actualStage.length} files vs ${expectedStage.length}`)
check('default_app.asar removed and app.asar installed; no unpacked app dir', !existsSync(path.join(STAGE, 'resources/default_app.asar')) && existsSync(path.join(STAGE, 'resources/app.asar')) && !existsSync(path.join(STAGE, 'resources/app')))
check('packaged executable is Burmalda.exe and legacy electron.exe is absent from stage',
  existsSync(path.join(STAGE, appExecutable)) && !existsSync(path.join(STAGE, legacyExecutable)), appExecutable)
const payloadRows = readJson(path.join(EVIDENCE, 'payload-files.json')).files
check('source and packaged process audio helper match pinned build',
  fileSha256(path.join(STAGE, audioResource)) === audioSha256 &&
  fileSha256(path.join(ROOT, 'native/build/burmalda-audio.exe')) === audioSha256 &&
  manifest.electron.audioSha256 === audioSha256 &&
  payloadRows.some(row => row.path === audioResource && row.role === 'windows-process-audio' && row.sha256 === audioSha256))
const audioPE = readFileSync(path.join(STAGE, audioResource))
const audioOffset = audioPE.readUInt32LE(60)
check('audio helper is an x64 PE32+ application', audioPE.readUInt16LE(0) === 0x5a4d &&
  audioPE.readUInt32LE(audioOffset) === 0x4550 && audioPE.readUInt16LE(audioOffset+4) === 0x8664 &&
  audioPE.readUInt16LE(audioOffset+24) === 0x20b && !(audioPE.readUInt16LE(audioOffset+22) & 0x2000))
check('payload manifest row count matches stage files', payloadRows.length === actualStage.length && payloadRows.every((row, i) => row.path === actualStage[i]))
const recomputedStage = actualStage.map(relative => {
  const data = readFileSync(path.join(STAGE, relative))
  return { path: relative, bytes: data.length, sha256: sha256(data) }
})
check('every staged runtime file matches payload manifest hashes', JSON.stringify(recomputedStage) === JSON.stringify(payloadRows.map(({ path: p, bytes, sha256: h }) => ({ path: p, bytes, sha256: h }))))
const archiveElectronExe = execFileSync('/usr/bin/unzip', ['-p', electronZip, legacyExecutable], { maxBuffer: 512 * 1024 * 1024 })
const archiveElectronBuffer = Buffer.from(archiveElectronExe)
const stagedElectronBuffer = readFileSync(path.join(STAGE, appExecutable))
check('official Electron archive electron.exe member still matches the separately pinned original hash',
  sha256(archiveElectronExe) === officialElectronExeSha256 &&
  manifest.electron.sourceExeSha256 === officialElectronExeSha256,
  sha256(archiveElectronExe))
check('staged Burmalda.exe hash matches the pinned reproducible icon-only transform',
  sha256(stagedElectronBuffer) === packagedExeSha256 &&
  sha256(stagedElectronBuffer) === manifest.electron.exeSha256 &&
  sha256(stagedElectronBuffer) !== sha256(archiveElectronExe) &&
  manifest.electron.executable === appExecutable &&
  manifest.electron.renamedFrom === legacyExecutable &&
  JSON.stringify(manifest.electron.renamed) === JSON.stringify([{ from: legacyExecutable, to: appExecutable }]) &&
  manifest.electron.icon?.icoSha256 === iconIcoSha256 &&
  manifest.electron.icon?.sourceSha256 === iconSvgSha256 &&
  manifest.electron.icon?.transform === 'pe-icon-only-v1' &&
  JSON.stringify(manifest.electron.icon?.sizes) === JSON.stringify([16, 24, 32, 48, 64, 128, 256]),
  manifest.electron.exeSha256)
const recomputedTransformed = embedWindowsIcon(archiveElectronBuffer, iconIcoBytes).buffer
check('recomputing the icon transform from the pinned official input equals staged Burmalda.exe byte-for-byte',
  recomputedTransformed.equals(stagedElectronBuffer))
let transformOk = true
let transformDetail = ''
let transformDiffStart = -1
let transformDiffEnd = -1
try {
  verifyWindowsIconTransform(archiveElectronBuffer, stagedElectronBuffer, iconIcoBytes)
  for (let i = 0; i < archiveElectronBuffer.length; i++) {
    if (archiveElectronBuffer[i] !== stagedElectronBuffer[i]) {
      if (transformDiffStart < 0) transformDiffStart = i
      transformDiffEnd = i
    }
  }
} catch (error) { transformOk = false; transformDetail = error.message }
check('icon transform is strictly icon-only: same length, only .rsrc bytes change, non-icon resources preserved',
  transformOk && stagedElectronBuffer.length === archiveElectronBuffer.length &&
  transformDiffStart >= 0xed24c00 && transformDiffEnd < 0xed3d000,
  transformOk ? `changed ${transformDiffStart.toString(16)}..${transformDiffEnd.toString(16)}` : transformDetail)
let iconSurfaceOk = true
let iconSurfaceDetail = ''
try {
  const surface = listIconSurfaces(stagedElectronBuffer)
  iconSurfaceOk = surface.ok && surface.iconCount === 7 && surface.count === 7 &&
    JSON.stringify(surface.entries.map(entry => entry.width)) === JSON.stringify([16, 24, 32, 48, 64, 128, 256])
  iconSurfaceDetail = JSON.stringify(surface.entries.map(entry => [entry.width, entry.bytes, entry.sha256.slice(0, 12)]))
} catch (error) { iconSurfaceOk = false; iconSurfaceDetail = error.message }
check('staged Burmalda.exe embeds the seven-size Burmalda icon, not Electron OEM resources',
  iconSurfaceOk, iconSurfaceDetail)
check('payload has no banned test/artifact/profile/backup files', ![...actualStage, ...EXPECTED_ASAR].some(entry => BANNED.test(entry) || entry.includes('dist/test') || entry.includes('public/test')))

const asarPath = path.join(STAGE, 'resources/app.asar')
const asarModule = await import(pathToFileURL(path.join(ROOT, 'tools/asar/node_modules/@electron/asar/lib/asar.js')).href)
const rawList = asarModule.listPackage(asarPath).map(entry => entry.replace(/^\/+/, '')).sort((a, b) => a.localeCompare(b, 'en'))
const asarFiles = rawList.filter(entry => existsSync(path.join(ASAR_SRC, entry)) && statSync(path.join(ASAR_SRC, entry)).isFile())
check('ASAR entries equal the exact allowlist', JSON.stringify(asarFiles) === JSON.stringify(EXPECTED_ASAR), `${asarFiles.length} entries`)
check('ASAR has no unpacked companion directory', !existsSync(`${asarPath}.unpacked`))
const asarManifest = readJson(path.join(EVIDENCE, 'asar-files.json'))
check('ASAR hash matches manifest and payload', fileSha256(asarPath) === manifest.app.asar.sha256 && asarManifest.sha256 === manifest.app.asar.sha256, manifest.app.asar.sha256)
const asarHashes = {}
for (const entry of EXPECTED_ASAR) {
  const packed = asarModule.extractFile(asarPath, entry)
  const staged = readFileSync(path.join(ASAR_SRC, entry))
  check(`ASAR content matches staged source: ${entry}`, sha256(packed) === sha256(staged), sha256(packed))
  asarHashes[entry] = sha256(packed)
  const row = asarManifest.entries.find(item => item.path === entry)
  check(`ASAR manifest row matches archive: ${entry}`, row && row.sha256 === sha256(packed) && row.bytes === packed.length)
}
for (const entry of DIST_ALLOWLIST) {
  check(`dist file matches verified renderer inputs: ${entry}`, asarHashes[entry] === windowsAssetHash(entry), asarHashes[entry])
}
for (const entry of ELECTRON_ALLOWLIST) {
  const baseline = windowsBaselineHash(entry)
  if (baseline) {
    const expectedChanged = ['electron/main.cjs', 'electron/share-runtime.cjs', 'electron/session-vault.cjs'].includes(entry)
    if (expectedChanged) check(`patched electron file differs from pinned baseline: ${entry}`, asarHashes[entry] !== baseline)
    else check(`unpatched electron file equals pinned baseline: ${entry}`, asarHashes[entry] === baseline, asarHashes[entry])
  }
  check(`ASAR electron file matches Windows worktree: ${entry}`, asarHashes[entry] === fileSha256(path.join(ROOT, entry)))
}
const runtimePkg = JSON.parse(asarModule.extractFile(asarPath, 'package.json').toString('utf8'))
check('runtime package.json has exact locked fields', JSON.stringify(Object.keys(runtimePkg)) === JSON.stringify(['name', 'productName', 'private', 'version', 'description', 'type', 'main'])
  && runtimePkg.name === 'burmalda-desktop' && runtimePkg.productName === 'Burmalda Desktop'
  && runtimePkg.version === APP_VERSION && runtimePkg.main === 'electron/main.cjs' && runtimePkg.type === 'module', JSON.stringify(runtimePkg))
check('runtime package.json hash matches manifest', sha256(asarModule.extractFile(asarPath, 'package.json')) === manifest.app.runtimePackageSha256)
for (const forbidden of ['dist/test/share-source.html', 'public/test/share-source.html', 'src/lib/voiceCall.ts', 'scripts/build-windows.mjs', 'run-audio-modes.sh', 'package-lock.json']) {
  check(`ASAR excludes non-runtime/test file: ${forbidden}`, !rawList.includes(forbidden))
}

const runtime = await import(pathToFileURL(path.join(ROOT, 'electron/runtime-config.cjs')).href)
const config = runtime.default.resolveRuntimeConfig({
  platform: 'win32', packaged: true,
  env: { BURMALDA_BACKEND_URL: 'https://evil.example', BURMALDA_SFU_URL: 'wss://evil.example/sfu', BURMALDA_RENDERER_URL: 'http://127.0.0.1:5173' },
})
check('Windows packaged backend/SFU defaults locked to production', config.locked === true && config.backend === 'https://burmalda.uwu.nz:9443' && config.sfu.url === 'wss://burmalda.uwu.nz:9443/burmalda-livekit', config.backend)
const runtimeConfigCode = asarModule.extractFile(asarPath, 'electron/runtime-config.cjs').toString('utf8')
check('packaged ASAR contains both locked production endpoints', runtimeConfigCode.includes("PRODUCTION_BACKEND_ORIGIN = 'https://burmalda.uwu.nz:9443'") && runtimeConfigCode.includes("PRODUCTION_SFU_URL = 'wss://burmalda.uwu.nz:9443/burmalda-livekit'"))
check('Windows packaged ignores dev/test env overrides', config.devUrl === '' && config.testSourceWindow === false && config.diagnostics === '')
const network = runtime.default.createNetworkPolicy({ sfu: config.sfu, devUrl: config.devUrl })
check('app://burmalda origin is the only renderer page origin', network.isAllowedPage('app://burmalda/index.html') && !network.isAllowedPage('app://burmalda.evil/') && !network.isAllowedPage('http://127.0.0.1:5173/'))
check('SFU path is limited to the production wss endpoint', network.isAllowedRequest('wss://burmalda.uwu.nz:9443/burmalda-livekit/rtc') && !network.isAllowedRequest('wss://burmalda.uwu.nz:9443/burmalda-livekit') && !network.isAllowedRequest('wss://evil.example/rtc'))
const platformAudio = await import(pathToFileURL(path.join(ROOT, 'electron/platform-audio.cjs')).href)
const winAudio = platformAudio.default.createPlatformAudio({ platform: 'win32' })
check('No Windows audio on a non-Windows build host', winAudio.available() === false && winAudio.reason() === 'windows-audio-unavailable' && winAudio.bindable === false)
const capture = winAudio.createCapture({ diagnostics: () => {} })
const listed = await capture.list()
check('Windows audio listing returns unavailable with explicit reason', JSON.stringify(listed) === JSON.stringify({ available: false, streams: [], reason: 'windows-audio-unavailable' }))
let startCode = null
try { await capture.start({}) } catch (error) { startCode = error.code }
check('Windows audio start is refused fail-closed', startCode === 'windows-audio-unavailable')
check('Windows audio backend advertises source-bound mode and an owner resolver',
  winAudio.sourceBound === true && typeof winAudio.resolveWindowOwner === 'function')
check('Windows audio backend advertises the narrow Opera branch resolver',
  typeof winAudio.resolveWindowBranch === 'function')
let ownerCode = null
try { await winAudio.resolveWindowOwner('12345') } catch (error) { ownerCode = error.code }
check('Non-Windows host refuses window owner resolution fail-closed', ownerCode === 'windows-audio-unavailable')
const mainCode = asarModule.extractFile(asarPath, 'electron/main.cjs').toString('utf8')
check('main display handler passes video only (no loopback/system audio)', mainCode.includes('callback(source ? { video: source } : null)') && !/callback\([^)]*audio/i.test(mainCode))
const winAudioCode = asarModule.extractFile(asarPath, 'electron/windows-audio.cjs').toString('utf8').replace(/^\s*\/\/.*$/gm, '')
check('Windows audio module does not ask Chromium for system audio', !/getDisplayMedia|getUserMedia|setDisplayMediaRequestHandler|loopback|systemMix/i.test(winAudioCode))
check('ASAR uses external process capture, never the legacy stub',
  winAudioCode.includes("join(process.resourcesPath, 'burmalda-audio.exe')") &&
  winAudioCode.includes('shell: false') && winAudioCode.includes('0x424d4131') && !winAudioCode.includes('windows-audio-unimplemented'))
check('Windows audio module pins source-bound owner commands',
  winAudioCode.includes('sourceBound: true') && winAudioCode.includes("'owner'") && winAudioCode.includes("'capture-owner'") &&
  winAudioCode.includes('resolveWindowOwner'))
check('Windows audio helper hash equals the validated Opera branch helper pin',
  audioSha256 === 'b77768eab8fd4097fefe24ba7fbc350e5670b3d5b0c5097e2228831d887e275f' &&
  manifest.electron.audioSha256 === audioSha256, audioSha256)
check('Windows audio module pins the validated Opera branch resolver and capture commands',
  winAudioCode.includes("'owner-branch'") && winAudioCode.includes("'capture-branch'") &&
  winAudioCode.includes('resolveWindowBranch') && winAudioCode.includes('launchBranchNative') &&
  winAudioCode.includes('validBranch'))
check('Windows audio module keeps wall-clock 20 ms PCM pacing and bounded catch-up',
  winAudioCode.includes('const TICK_MS = 20') && winAudioCode.includes('MAX_CATCHUP_FRAMES = 4') &&
  winAudioCode.includes('performance.now()') && winAudioCode.includes('framesEmitted'))
const rendererWorkletCode = asarModule.extractFile(asarPath, 'dist/share-pcm-worklet.js').toString('utf8')
check('ASAR carries the fixed worklet queue accounting/prefill identical to public source',
  sha256(asarModule.extractFile(asarPath, 'dist/share-pcm-worklet.js')) === fileSha256(path.join(ROOT, 'public/share-pcm-worklet.js')) &&
  rendererWorkletCode.includes('this.queuedFrames -= take') &&
  rendererWorkletCode.includes('this.prefillFrames = 4 * 960') &&
  rendererWorkletCode.includes('this.maxQueuedFrames = 24_000'))
const shareRuntimeCode = asarModule.extractFile(asarPath, 'electron/share-runtime.cjs').toString('utf8')
check('Windows share runtime binds async display grants to share/source epochs and blocks duplicate startAudio',
  shareRuntimeCode.includes('let shareEpoch = 0') && shareRuntimeCode.includes('let sourceGrantEpoch = 0') &&
  shareRuntimeCode.includes('grantCurrent') && shareRuntimeCode.includes("'share-display-stale'") &&
  shareRuntimeCode.includes("if (capture || pendingCapture) return { ok: false, reason: 'already-active' }") &&
  shareRuntimeCode.includes('resolveWindowBranch') && shareRuntimeCode.includes('resolveWindowBinding'))
const rendererCode = asarModule.extractFile(asarPath, rendererEntry).toString('utf8')
const rendererStylesCode = asarModule.extractFile(asarPath, rendererStyles).toString('utf8')
check('Viewer-controls renderer bundle carries local share volume and fullscreen controls',
  ['Громкость звука демонстрации', 'Во весь экран', 'Выйти из полноэкранного режима'].every(text => rendererCode.includes(text))
  && rendererCode.includes('requestFullscreen') && rendererCode.includes('exitFullscreen')
  && rendererCode.includes('fullscreenchange'))
check('Packaged viewer styles include the fullscreen overlay, idle-chrome rule and focus safety reveal',
  rendererStylesCode.includes('.voice-remote-stage:fullscreen{')
  && rendererStylesCode.includes('.voice-remote-stage:fullscreen[data-chrome-idle=true] .voice-remote-panel{')
  && rendererStylesCode.includes('.voice-remote-stage:fullscreen[data-chrome-idle=true] .voice-remote-panel:focus-within{'))
check('Source-bound Windows renderer carries the parent-authored UI strings',
  ['Звук демонстрации', 'Звук всех приложений, кроме Бурмалды', 'Только звук выбранного приложения',
    'Не удалось определить источник звука. Демонстрация продолжится без звука приложения.'].every(text => rendererCode.includes(text)))
check('Renderer bundle never carries raw owner resolution identifiers',
  !rendererCode.includes('GetWindowThreadProcessId') && !rendererCode.includes('capture-owner'))
check('existing microphone consent and incoming-share paths remain in main + verified Windows renderer bundle',
  mainCode.includes('desktop:mic-authorize') && mainCode.includes('desktop:share-begin')
  && mainCode.includes('setDisplayMediaRequestHandler') && rendererCode.includes('screen_share_audio')
  && DIST_ALLOWLIST.every(entry => asarHashes[entry] === windowsAssetHash(entry)))
check('session vault stays version 1 and DPAPI branch is present', asarModule.extractFile(asarPath, 'electron/session-vault.cjs').toString('utf8').includes("platform === 'win32') return { available: true, backend: 'dpapi', reason: 'ok' }") && asarModule.extractFile(asarPath, 'electron/session-vault.cjs').toString('utf8').includes('const VERSION = 1'))

if (!SKIP_DETERMINISM) {
  const hashColumns = text => text.trim().split('\n').map(line => line.trim().split(/\s+/)[0]).join('\n')
  const run1Hashes = readFileSync(path.join(EVIDENCE, 'determinism-run1-hashes.txt'), 'utf8').trim()
  const run2Hashes = readFileSync(path.join(EVIDENCE, 'determinism-run2-hashes.txt'), 'utf8').trim()
  check('two consecutive clean builds produce identical installer and ASAR hashes',
    hashColumns(run1Hashes) === hashColumns(run2Hashes)
    && run1Hashes.includes(manifest.artifact.sha256)
    && run1Hashes.includes(manifest.app.asar.sha256), run2Hashes.replace(/\n/g, '; '))
}

const result = {
  verifiedAt: new Date().toISOString(),
  scope: 'Static/package verification on Linux. No Windows execution, installation, capture or audio/video call was run.',
  installer: { file: INSTALLER, bytes: installer.length, sha256: manifest.artifact.sha256, pe: { machine: 'amd64', optionalMagic: 'PE32+', subsystem: 'Windows GUI' }, fileOutput },
  payload: {
    files: actualStage.length,
    bytes: actualStage.reduce((sum, entry) => sum + statSync(path.join(STAGE, entry)).size, 0),
    executable: appExecutable,
    sourceExeSha256: manifest.electron.sourceExeSha256,
    electronExeSha256: manifest.electron.exeSha256,
    icon: manifest.electron.icon,
  },
  asar: { entries: EXPECTED_ASAR.length, sha256: manifest.app.asar.sha256, bytes: statSync(asarPath).size },
  checks: checks.map(row => ({ name: row.name, ok: row.ok })),
  passed: checks.length,
  failed: 0,
}
writeFileSync(path.join(EVIDENCE, 'verification.json'), JSON.stringify(result, null, 2) + '\n')
console.log(`VERIFY OK: ${checks.length} checks passed; installer ${manifest.artifact.sha256}; ASAR ${manifest.app.asar.sha256}`)
