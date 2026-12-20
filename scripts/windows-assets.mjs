export const rendererEntry = 'dist/assets/index-Uvban4n3.js'
export const rendererStyles = 'dist/assets/index-BQBYsHaR.css'
// Electron 45.4.1 App::IsPackaged is basename-based: the staged official PE must be
// named Burmalda.exe, otherwise an installed build runs in unpackaged mode. Its icon
// resources are then replaced by a deterministic, icon-only PE transform of the pinned
// official executable (bytes outside .rsrc stay identical).
export const appExecutable = 'Burmalda.exe'
export const legacyExecutable = 'electron.exe'
export const officialElectronExeSha256 = 'a547b53fbee4dd4adca1a88e215270d06f7cb1e7d333ee402fb3dd677392a87a'
export const packagedExeSha256 = 'e667cf4d4838bea4c5a923a5fd24a7f3f0780d9a53aa5bdcb74f7e153d5b3ce8'
export const iconSvg = 'resources/burmalda-icon.svg'
export const iconSvgSha256 = '897444aeee24c43856e184302f5115ab7f2089e3e96485ccc32ea47345bd68f1'
export const iconIco = 'resources/burmalda.ico'
export const iconIcoSha256 = 'def3b694ec487cb2e41d8b7f3a96bfadefc35e0dd9e9a93f6cf2360a15dc13fa'
const baseline = new Map([
  ['dist/assets/livekit-client.e2ee.worker-sT2wOSDR.js', 'e75847b9feabd5cd7bfd597513563543ba7883a749111dadd8dc17817c741419'],
  ['dist/fonts/LICENSE-OFL.txt', '0dcaa8f7965a4c6da4ffb396a9fad82b1485a7afa9f4038d0ac6c70fc13230f6'],
  ['dist/fonts/Lato-Medium.ttf', 'be8bbf7105500e8fc1f9429307fb396905a0e6cff63fe1eb751bb319d0f1b0db'],
  ['dist/fonts/Lato-Regular.ttf', '6f6940be0835c3ddec9199e5fc42be4cbc61ebcfd58c623fdf719366253f1780'],
  ['dist/fonts/Lato-Semibold.ttf', '2dc5d31e2cf1e29f3430eb2dfa1ba9911e08ee401b61dd12f40e0acb047a17a3'],
  ['dist/index.html', '6c30c802bc6618c868270aa8efe7fcf3de2c73630b1f021612c4ae579bb6cac2'],
  ['dist/share-pcm-worklet.js', '22fec5d1160b3ac028032a78007c222ee8f05ceb6bfeaa3592df2c6710988724'],
  ['electron/api-policy.cjs', 'd2d6e5ed8814935ef1aa20f7cb89ff421a40dd94ce1b18dcd66ee9cead8da394'],
  ['electron/main.cjs', 'f671a34a3747849357d3f7d14bc0f493abf3542e7dd83c5097557881c2537d1d'],
  ['electron/permissions.cjs', '55b453b13b98230a092cb11c5ef585d6204fa98ca703d8f848e439a102796660'],
  ['electron/preload.cjs', 'f1fa7a417a8905d07f1874f2789a115dea7c411a6825548874289c0ee9f7db61'],
  ['electron/session-vault.cjs', '3d80293be9e60903e1df10632d2ee423c942b610de0f14cd0591690b13806ce9'],
  ['electron/share-audio.cjs', '530224a7ac07002b6ff8ec3efd76e21866bfe92676281039b966085ce780744e'],
  ['electron/share-policy.cjs', 'b700c067e5d081124727ac57ef75d3f5bb379dae97d08492dd19d5b3d0b9fd87'],
  ['electron/share-runtime.cjs', 'a80fd722ba53f8341ac1fd3ae5bf8375fc3cafda936664cb0566b4ea67c44bd7'],
  ['electron/stream-binding.cjs', '56e559ceb2b78126259cbe942967cc2dcf8f289100d2d09a44f978b528faef99'],
])
const changes = new Map([
  [rendererEntry, 'f5514efbe194ad67936a34d7a6c25626caf3c6a48bbe444e6843af105bf7deeb'],
  [rendererStyles, '2f11fe988e6212c9f9b400834b07f1d75f6bbe577618a1e3814aa47cc958a27f'],
  ['dist/index.html', '5788eb86026d0ec25c96ea751e26a585fb8314a655767c76013e2af107834081'],
  ['dist/share-pcm-worklet.js', '603be736940d5abeda5d28f7c3a8ee54e0d3413581ffc8694d40dbef07e0c52f'],
])
export const windowsAssetHash = entry => changes.get(entry) ?? baseline.get(entry)
export const windowsBaselineHash = entry => baseline.get(entry)
export const audioResource = 'resources/burmalda-audio.exe'
export const audioSha256 = 'b77768eab8fd4097fefe24ba7fbc350e5670b3d5b0c5097e2228831d887e275f'
