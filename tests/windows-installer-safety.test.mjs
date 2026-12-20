import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const installerUrl = new URL('../installer.nsi', import.meta.url)
const source = readFileSync(installerUrl, 'utf8')
const codeLines = source.split(/\r?\n/).filter(line => !/^\s*;/.test(line))
const code = codeLines.join('\n')

test('uninstaller never recursively removes the install directory or uses wildcards', () => {
  const uninstallStart = code.indexOf('Section "Uninstall"')
  assert.ok(uninstallStart >= 0, 'uninstall section must exist')
  const uninstall = code.slice(uninstallStart)
  assert.doesNotMatch(uninstall, /RMDir\s+\/r\b/i, 'uninstall must not use RMDir /r')
  assert.doesNotMatch(code, /RMDir\s+\/r\b/i, 'no recursive RMDir anywhere in installer.nsi')
  for (const line of uninstall.split('\n')) {
    if (/^\s*(?:Delete|RMDir)\b/i.test(line)) {
      assert.equal(/[*?]/.test(line), false, `wildcard in uninstall deletion: ${line.trim()}`)
      assert.equal(/\/r\b/i.test(line), false, `recursive deletion in uninstall: ${line.trim()}`)
    }
  }
  assert.ok(uninstall.includes('!include "${UNINSTALL_LIST}"'), 'uninstall must include the generated exact file list')
})

test('uninstall section removes only exact shortcuts and the generated known files', () => {
  const uninstallStart = code.indexOf('Section "Uninstall"')
  const uninstall = code.slice(uninstallStart)
  const rawUninstall = source.slice(source.indexOf('Section "Uninstall"'))
  assert.ok(uninstall.includes('Delete "$SMPROGRAMS\\${APP_NAME}\\${APP_NAME}.lnk"'))
  assert.ok(uninstall.includes('RMDir "$SMPROGRAMS\\${APP_NAME}"'))
  assert.ok(uninstall.includes('Delete "$DESKTOP\\${APP_NAME}.lnk"'))
  assert.equal(uninstall.includes('$INSTDIR\\*'), false)
  assert.equal(uninstall.includes('$PROFILE'), false)
  assert.ok(rawUninstall.includes('%APPDATA%'), 'profile userData must be documented as retained')
})

test('installer uses a fixed per-user directory, Russian MUI, and both shortcuts', () => {
  assert.equal(/MUI_PAGE_DIRECTORY/.test(code), false, 'user-selectable directory page must be absent')
  assert.match(code, /Function \.onInit[\s\S]*?StrCpy \$INSTDIR "\$LOCALAPPDATA\\Programs\\Burmalda Desktop"[\s\S]*?FunctionEnd/)
  assert.match(code, /InstallDir "\$LOCALAPPDATA\\Programs\\Burmalda Desktop"/)
  assert.ok(code.includes('!insertmacro MUI_LANGUAGE "Russian"'))
  assert.ok(code.includes('CreateShortcut "$SMPROGRAMS\\${APP_NAME}\\${APP_NAME}.lnk" "$INSTDIR\\${APP_EXE}"'))
  assert.ok(code.includes('CreateShortcut "$DESKTOP\\${APP_NAME}.lnk" "$INSTDIR\\${APP_EXE}"'))
  assert.equal(/RequestExecutionLevel\s+admin/i.test(code), false)
  assert.ok(code.includes('RequestExecutionLevel user'))
})

test('build script generates and includes the exact uninstall list instead of recursive removal', () => {
  const build = readFileSync(new URL('../scripts/build-windows.mjs', import.meta.url), 'utf8')
  assert.ok(build.includes('generateUninstallInclude'))
  assert.ok(build.includes('uninstall-files.nsi'))
  assert.ok(build.includes('-DUNINSTALL_LIST='))
})

test('generated uninstaller deletes every known installed file, never wildcards, and preserves unrelated files', async () => {
  const { generateUninstallInclude } = await import('../scripts/uninstall-manifest.mjs')
  const output = generateUninstallInclude({
    files: [
      'electron.exe',
      'resources/app.asar',
      'locales/ru.pak',
      'locales/af.pak',
      'LICENSE',
    ],
  })
  assert.equal(output.includes('/r'), false, 'generated list must not contain RMDir /r')
  assert.equal(/[*?]/.test(output), false, 'generated list must not contain wildcards')
  assert.equal(output.includes('extra.txt'), false)
  const lines = output.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith(';'))
  assert.deepEqual(lines, [
    'Delete "$INSTDIR\\LICENSE"',
    'Delete "$INSTDIR\\electron.exe"',
    'Delete "$INSTDIR\\locales\\af.pak"',
    'Delete "$INSTDIR\\locales\\ru.pak"',
    'Delete "$INSTDIR\\resources\\app.asar"',
    'Delete "$INSTDIR\\Uninstall.exe"',
    'RMDir "$INSTDIR\\locales"',
    'RMDir "$INSTDIR\\resources"',
    'RMDir "$INSTDIR"',
  ])
  // Structural guarantee: only exact known paths are touched; a user file such as
  // $INSTDIR\notes.txt or $INSTDIR\locales\notes.txt is not in any command.
  assert.equal(lines.some(line => line.includes('notes.txt')), false)
  assert.throws(() => generateUninstallInclude({ files: ['../outside.txt'] }), /unsafe path/)
  assert.throws(() => generateUninstallInclude({ files: ['locales/*.pak'] }), /unsafe path/)
  assert.throws(() => generateUninstallInclude({ files: ['C:\\Temp\\x.txt'] }), /unsafe path/)
})
