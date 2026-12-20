import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as policy from '../scripts/windows-assets.mjs'

const read = relative => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8')
const codeLines = source => source.split(/\r?\n/).filter(line => !/^\s*;/.test(line)).join('\n')

test('packaged Windows executable name is pinned to Burmalda.exe', () => {
  assert.equal(policy.appExecutable, 'Burmalda.exe')
  assert.equal(policy.legacyExecutable, 'electron.exe')
})

test('installer and shortcuts target Burmalda.exe, never legacy electron.exe', () => {
  const source = read('installer.nsi')
  const code = codeLines(source)
  assert.ok(code.includes('!define APP_EXE "Burmalda.exe"'))
  assert.equal(/\belectron\.exe\b/i.test(code), false, 'installer code must not reference legacy electron.exe')
  assert.ok(code.includes('CreateShortcut "$SMPROGRAMS\\${APP_NAME}\\${APP_NAME}.lnk" "$INSTDIR\\${APP_EXE}"'))
  assert.ok(code.includes('CreateShortcut "$DESKTOP\\${APP_NAME}.lnk" "$INSTDIR\\${APP_EXE}"'))
  assert.ok(code.includes('WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\\${APP_EXE}"'))
})

test('upgrade never blindly deletes legacy electron.exe or recursively removes files', () => {
  const source = read('installer.nsi')
  const code = codeLines(source)
  assert.doesNotMatch(code, /Delete\s+"\$INSTDIR\\electron\.exe"/i)
  assert.doesNotMatch(code, /RMDir\s+\/r\b/i)
  assert.doesNotMatch(code, /Delete\s+[^\n]*[*?]/)
  assert.match(source, /previous lab-only candidate/i)
  assert.match(source, /never deletes.*electron\.exe|not delete.*electron\.exe/i)
})

test('build stages verified Electron as Burmalda.exe via the pinned icon-only transform', () => {
  const build = read('scripts/build-windows.mjs')
  assert.ok(build.includes('officialElectronExeSha256'))
  assert.ok(build.includes('packagedExeSha256'))
  assert.ok(build.includes("embedWindowsIcon(archivedElectronBytes, iconIcoBytes)"))
  assert.ok(build.includes("verifyWindowsIconTransform(archivedElectronBytes, packagedExeBytes, iconIcoBytes)"))
  assert.ok(build.includes("writeFileSync(electronExe, packagedExeBytes)"))
  assert.ok(build.includes('rmSync(archivedElectronExe)'))
  assert.ok(build.includes("assertHash(archivedElectronExe, EXPECTED.electronExeSha256"))
  assert.ok(build.includes("assertHash(electronExe, EXPECTED.packagedExeSha256"))
  assert.equal(build.includes('renameSync(archivedElectronExe, electronExe)'), false)
  assert.ok(build.includes("if (existsSync(archivedElectronExe)) throw new Error('legacy electron.exe remained in staged payload')"))
  assert.ok(build.includes("entry === legacyExecutable ? appExecutable : entry"))
  assert.ok(build.includes("const electronExe = path.join(STAGE, appExecutable)"))
  assert.ok(build.includes("renamed: [{ from: legacyExecutable, to: appExecutable }]"))
})

test('static verifier seams map archive electron.exe to Burmalda.exe, separately pin the original and check reproducible icon transform', () => {
  const verify = read('scripts/verify-windows-release.mjs')
  assert.ok(verify.includes("import { rendererEntry, windowsAssetHash, audioResource, audioSha256, appExecutable, legacyExecutable, officialElectronExeSha256, packagedExeSha256"))
  assert.ok(verify.includes("zipFiles.includes(legacyExecutable)"))
  assert.ok(verify.includes("zipFiles.map(entry => (entry === legacyExecutable ? appExecutable : entry))"))
  assert.ok(verify.includes('sha256(archiveElectronExe) === officialElectronExeSha256'))
  assert.ok(verify.includes('manifest.electron.sourceExeSha256 === officialElectronExeSha256'))
  assert.ok(verify.includes('sha256(stagedElectronBuffer) === packagedExeSha256'))
  assert.ok(verify.includes('sha256(stagedElectronBuffer) === manifest.electron.exeSha256'))
  assert.ok(verify.includes('embedWindowsIcon(archiveElectronBuffer, iconIcoBytes).buffer'))
  assert.ok(verify.includes('verifyWindowsIconTransform(archiveElectronBuffer, stagedElectronBuffer, iconIcoBytes)'))
  assert.ok(verify.includes('verifyExecutableIcon(installer, iconIcoBytes)'))
  assert.ok(verify.includes('!existsSync(path.join(STAGE, legacyExecutable))'))
  assert.ok(verify.includes('manifest.electron.executable === appExecutable'))
  assert.ok(verify.includes('manifest.electron.renamedFrom === legacyExecutable'))
  assert.ok(verify.includes('CreateShortcut: "$SMPROGRAMS\\\\Burmalda Desktop\\\\Burmalda Desktop.lnk"->"$INSTDIR\\\\Burmalda.exe"'))
  assert.ok(verify.includes('CreateShortcut: "$DESKTOP\\\\Burmalda Desktop.lnk"->"$INSTDIR\\\\Burmalda.exe"'))
  assert.ok(verify.includes('!uninstallCommands.some(line => /electron\\.exe/i.test(line))'))
})

test('new exact uninstall list removes Burmalda.exe but preserves legacy electron.exe and unrelated files', async () => {
  const { generateUninstallInclude } = await import('../scripts/uninstall-manifest.mjs')
  const output = generateUninstallInclude({
    files: ['Burmalda.exe', 'resources/app.asar', 'resources/burmalda-audio.exe', 'locales/ru.pak', 'LICENSE'],
  })
  const lines = output.split('\n').map(line => line.trim()).filter(Boolean)
  assert.ok(lines.includes('Delete "$INSTDIR\\Burmalda.exe"'))
  assert.equal(lines.some(line => /electron\.exe/i.test(line)), false, 'legacy electron.exe is user-owned residue after upgrade and must not be deleted blindly')
  assert.equal(output.includes('/r'), false)
  assert.equal(/[*?]/.test(output), false)
  assert.equal(lines.includes('RMDir "$INSTDIR"'), true)
})
