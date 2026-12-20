// Deterministic, icon-only PE resource transform for the pinned official Electron
// executable. Replaces only RT_ICON (3) and RT_GROUP_ICON (14) resources inside the
// existing .rsrc section; every header byte, every other section and every other
// resource leaf stays byte-identical. The section does not grow, so no RVA, section
// table or SizeOfImage changes are required.
//
// Fails closed on unexpected named resources, missing/duplicate PE sections or an
// icon payload that would not fit in the existing .rsrc raw section.

export const ICON_RESOURCE_TYPE = 3
export const GROUP_ICON_RESOURCE_TYPE = 14
export const ICON_GROUP_ID = 1
export const ICON_LANGUAGE_ID = 1033

import { createHash } from 'node:crypto'

const align = (value, boundary) => (value + boundary - 1) & ~(boundary - 1)
const sha256 = data => createHash('sha256').update(data).digest('hex')

function parsePe(buffer, strict = true) {
  if (!Buffer.isBuffer(buffer)) throw new Error('PE input must be a Buffer')
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) throw new Error('not an MZ executable')
  const peOffset = buffer.readUInt32LE(0x3c)
  if (buffer.toString('latin1', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('missing PE signature')
  const machine = buffer.readUInt16LE(peOffset + 4)
  const sectionCount = buffer.readUInt16LE(peOffset + 6)
  const optionalSize = buffer.readUInt16LE(peOffset + 20)
  const optional = peOffset + 24
  const magic = buffer.readUInt16LE(optional)
  if (machine !== 0x8664 || magic !== 0x20b) throw new Error('expected an amd64 PE32+ executable')
  const fileChecksumOffset = optional + 64
  const dataDirectoryCount = buffer.readUInt32LE(optional + 108)
  const dataDirectories = optional + 112
  if (dataDirectoryCount < 3) throw new Error('PE has no resource data directory')
  const resourceRva = buffer.readUInt32LE(dataDirectories + 2 * 8)
  const resourceSize = buffer.readUInt32LE(dataDirectories + 2 * 8 + 4)
  const sections = []
  const sectionTable = optional + optionalSize
  for (let i = 0; i < sectionCount; i++) {
    const entry = sectionTable + i * 40
    const name = buffer.toString('latin1', entry, entry + 8).replace(/\0+$/, '')
    sections.push({
      name,
      entry,
      virtualSize: buffer.readUInt32LE(entry + 8),
      virtualAddress: buffer.readUInt32LE(entry + 12),
      rawSize: buffer.readUInt32LE(entry + 16),
      rawOffset: buffer.readUInt32LE(entry + 20),
      characteristics: buffer.readUInt32LE(entry + 36),
    })
  }
  const rsrcMatches = sections.filter(section => section.virtualAddress === resourceRva)
  if (rsrcMatches.length !== 1) throw new Error('resource directory does not map to exactly one section')
  const rsrc = rsrcMatches[0]
  if (rsrc.name !== '.rsrc') throw new Error(`unexpected resource section name: ${rsrc.name}`)
  if (resourceSize > rsrc.virtualSize || rsrc.virtualSize > rsrc.rawSize) {
    throw new Error('unexpected resource section dimensions')
  }
  if (rsrc.rawOffset + rsrc.rawSize > buffer.length) throw new Error('truncated resource section')
  if (strict) {
    // The pinned official Electron PE has no certificate table or checksum. Assert both
    // explicitly so the transform never silently invalidates an unexpected signature.
    if (dataDirectoryCount >= 5) {
      const securityRva = buffer.readUInt32LE(dataDirectories + 4 * 8)
      const securitySize = buffer.readUInt32LE(dataDirectories + 4 * 8 + 4)
      if (securityRva !== 0 || securitySize !== 0) {
        throw new Error('unexpected Authenticode certificate table in pinned Electron input')
      }
    }
    if (buffer.readUInt32LE(fileChecksumOffset) !== 0) {
      throw new Error('unexpected non-zero PE checksum in pinned Electron input')
    }
  }
  return { peOffset, optional, sectionTable, sections, rsrc, resourceSize }
}

function parseResources(buffer, pe) {
  const base = pe.rsrc.rawOffset
  const sectionSize = pe.rsrc.rawSize
  const readDirectory = (offset, depth) => {
    if (depth > 8) throw new Error('resource tree is too deep')
    if (offset + 16 > sectionSize) throw new Error('resource directory outside section')
    const named = buffer.readUInt16LE(base + offset + 12)
    const ids = buffer.readUInt16LE(base + offset + 14)
    const count = named + ids
    if (offset + 16 + count * 8 > sectionSize) throw new Error('resource directory entries outside section')
    if (named !== 0) throw new Error('unexpected named PE resources in pinned Electron input')
    const entries = new Map()
    for (let i = 0; i < count; i++) {
      const entry = base + offset + 16 + i * 8
      const nameOrId = buffer.readUInt32LE(entry)
      const data = buffer.readUInt32LE(entry + 4)
      if (nameOrId & 0x80000000) throw new Error('unexpected named PE resource key')
      if (entries.has(nameOrId)) throw new Error(`duplicate PE resource key: ${nameOrId}`)
      if (data & 0x80000000) {
        entries.set(nameOrId, { kind: 'directory', node: readDirectory(data & 0x7fffffff, depth + 1) })
      } else {
        if (data + 16 > sectionSize) throw new Error('resource data entry outside section')
        const dataOffset = base + data
        const rva = buffer.readUInt32LE(dataOffset)
        const size = buffer.readUInt32LE(dataOffset + 4)
        const codePage = buffer.readUInt32LE(dataOffset + 8)
        const reserved = buffer.readUInt32LE(dataOffset + 12)
        const rawOffset = pe.rsrc.rawOffset + (rva - pe.rsrc.virtualAddress)
        if (rva < pe.rsrc.virtualAddress || rawOffset + size > base + sectionSize) {
          throw new Error('resource payload outside .rsrc section')
        }
        entries.set(nameOrId, {
          kind: 'leaf',
          leaf: { data: Buffer.from(buffer.subarray(rawOffset, rawOffset + size)), codePage, reserved },
        })
      }
    }
    return { kind: 'directory', entries }
  }
  return readDirectory(0, 0)
}

function getResource(tree, path) {
  let node = tree
  for (let i = 0; i < path.length; i++) {
    if (!node || node.kind !== 'directory') return null
    const entry = node.entries.get(path[i])
    if (!entry) return null
    if (i === path.length - 1) return entry.kind === 'leaf' ? entry.leaf : null
    if (entry.kind !== 'directory') return null
    node = entry.node
  }
  return null
}

export function parseIco(ico) {
  if (!Buffer.isBuffer(ico) || ico.length < 6) throw new Error('ICO input too small')
  if (ico.readUInt16LE(0) !== 0 || ico.readUInt16LE(2) !== 1) throw new Error('not a Windows ICO file')
  const count = ico.readUInt16LE(4)
  if (count < 1 || count > 64) throw new Error('unexpected ICO image count')
  const images = []
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16
    if (entry + 16 > ico.length) throw new Error('truncated ICO directory')
    const width = ico[entry] === 0 ? 256 : ico[entry]
    const height = ico[entry + 1] === 0 ? 256 : ico[entry + 1]
    if (width !== height) throw new Error('non-square ICO entry')
    const colorCount = ico[entry + 2]
    const reserved = ico[entry + 3]
    const planes = ico.readUInt16LE(entry + 4)
    const bitCount = ico.readUInt16LE(entry + 6)
    const bytes = ico.readUInt32LE(entry + 8)
    const offset = ico.readUInt32LE(entry + 12)
    if (reserved !== 0 || colorCount !== 0 || planes !== 1 || bitCount !== 32) {
      throw new Error('unexpected ICO directory entry flags')
    }
    if (offset < 6 + count * 16 || offset + bytes > ico.length) throw new Error('ICO image outside file')
    images.push({ width, height, bitCount, data: Buffer.from(ico.subarray(offset, offset + bytes)) })
  }
  return images
}

function buildGroupIconData(images) {
  const data = Buffer.alloc(6 + images.length * 14)
  data.writeUInt16LE(0, 0)
  data.writeUInt16LE(1, 2)
  data.writeUInt16LE(images.length, 4)
  for (let i = 0; i < images.length; i++) {
    const entry = 6 + i * 14
    const image = images[i]
    data[entry] = image.width === 256 ? 0 : image.width
    data[entry + 1] = image.height === 256 ? 0 : image.height
    data[entry + 2] = 0
    data[entry + 3] = 0
    data.writeUInt16LE(1, entry + 4)
    data.writeUInt16LE(32, entry + 6)
    data.writeUInt32LE(image.data.length, entry + 8)
    data.writeUInt16LE(i + 1, entry + 12)
  }
  return data
}

function serializeResources(tree, pe) {
  const directories = []
  const dataEntries = []
  const assignDirectories = node => {
    const record = { node, offset: 0, entryOffsets: [] }
    directories.push(record)
    node.directoryRecord = record
    const keys = [...node.entries.keys()].sort((a, b) => a - b)
    node.sortedKeys = keys
    for (const key of keys) {
      const entry = node.entries.get(key)
      if (entry.kind === 'directory') assignDirectories(entry.node)
      else entry.leaf.dataEntryOffset = 0
    }
  }
  assignDirectories(tree)
  let cursor = 0
  for (const record of directories) {
    record.offset = cursor
    cursor += 16 + record.node.sortedKeys.length * 8
    cursor = align(cursor, 4)
  }
  for (const record of directories) {
    for (const key of record.node.sortedKeys) {
      const entry = record.node.entries.get(key)
      if (entry.kind === 'leaf') {
        record.entryOffsets.push({ key, dataEntryOffset: cursor })
        entry.leaf.dataEntryOffset = cursor
        dataEntries.push(entry.leaf)
        cursor += 16
      } else {
        record.entryOffsets.push({ key, directoryOffset: entry.node.directoryRecord.offset })
      }
    }
  }
  cursor = align(cursor, 4)
  const dataOffsets = new Map()
  for (const leaf of dataEntries) {
    cursor = align(cursor, 4)
    dataOffsets.set(leaf, cursor)
    leaf.newDataOffset = cursor
    cursor += leaf.data.length
  }
  if (cursor > pe.rsrc.rawSize || cursor > pe.rsrc.virtualSize) {
    throw new Error(`new resource tree (${cursor} bytes) does not fit in existing .rsrc section`)
  }
  const out = Buffer.alloc(pe.rsrc.rawSize)
  for (const record of directories) {
    const base = record.offset
    out.writeUInt32LE(0, base)
    out.writeUInt32LE(0, base + 4)
    out.writeUInt16LE(0, base + 8)
    out.writeUInt16LE(0, base + 10)
    out.writeUInt16LE(0, base + 12)
    out.writeUInt16LE(record.node.sortedKeys.length, base + 14)
    record.entryOffsets.forEach((item, index) => {
      const entryOffset = base + 16 + index * 8
      out.writeUInt32LE(item.key, entryOffset)
      if (item.dataEntryOffset !== undefined) {
        out.writeUInt32LE(item.dataEntryOffset, entryOffset + 4)
      } else {
        out.writeUInt32LE((0x80000000 | item.directoryOffset) >>> 0, entryOffset + 4)
      }
    })
  }
  for (const leaf of dataEntries) {
    out.writeUInt32LE(pe.rsrc.virtualAddress + leaf.newDataOffset, leaf.dataEntryOffset)
    out.writeUInt32LE(leaf.data.length, leaf.dataEntryOffset + 4)
    out.writeUInt32LE(leaf.codePage, leaf.dataEntryOffset + 8)
    out.writeUInt32LE(leaf.reserved, leaf.dataEntryOffset + 12)
    leaf.data.copy(out, leaf.newDataOffset)
  }
  return out
}

export function embedWindowsIcon(originalExe, ico) {
  if (!Buffer.isBuffer(originalExe) || !Buffer.isBuffer(ico)) throw new Error('embedWindowsIcon expects buffers')
  const pe = parsePe(originalExe)
  const images = parseIco(ico)
  const tree = parseResources(originalExe, pe)
  const removed = []
  for (const type of [ICON_RESOURCE_TYPE, GROUP_ICON_RESOURCE_TYPE]) {
    const entry = tree.entries.get(type)
    if (!entry) continue
    if (entry.kind !== 'directory') throw new Error(`unexpected non-directory resource type ${type}`)
    removed.push(...collectLeafPaths(entry.node, [type]))
    tree.entries.delete(type)
  }
  const iconNode = { kind: 'directory', entries: new Map() }
  images.forEach((image, index) => {
    iconNode.entries.set(index + 1, {
      kind: 'directory',
      node: {
        kind: 'directory',
        entries: new Map([[ICON_LANGUAGE_ID, {
          kind: 'leaf',
          leaf: { data: image.data, codePage: 0, reserved: 0 },
        }]]),
      },
    })
  })
  tree.entries.set(ICON_RESOURCE_TYPE, { kind: 'directory', node: iconNode })
  tree.entries.set(GROUP_ICON_RESOURCE_TYPE, {
    kind: 'directory',
    node: {
      kind: 'directory',
      entries: new Map([[ICON_GROUP_ID, {
        kind: 'directory',
        node: {
          kind: 'directory',
          entries: new Map([[ICON_LANGUAGE_ID, {
            kind: 'leaf',
            leaf: { data: buildGroupIconData(images), codePage: 0, reserved: 0 },
          }]]),
        },
      }]]),
    },
  })
  const sectionBytes = serializeResources(tree, pe)
  const out = Buffer.from(originalExe)
  out.fill(0, pe.rsrc.rawOffset, pe.rsrc.rawOffset + pe.rsrc.rawSize)
  sectionBytes.copy(out, pe.rsrc.rawOffset)
  return { buffer: out, pe, images, removed }
}

function collectLeafPaths(node, path) {
  const out = []
  for (const [key, entry] of [...node.entries.entries()].sort((a, b) => a[0] - b[0])) {
    if (entry.kind === 'directory') out.push(...collectLeafPaths(entry.node, [...path, key]))
    else out.push([...path, key])
  }
  return out
}

export function verifyWindowsIconTransform(originalExe, transformedExe, ico) {
  if (!Buffer.isBuffer(originalExe) || !Buffer.isBuffer(transformedExe) || !Buffer.isBuffer(ico)) {
    throw new Error('verifyWindowsIconTransform expects buffers')
  }
  const pe = parsePe(originalExe)
  const transformedPe = parsePe(transformedExe)
  if (originalExe.length !== transformedExe.length) throw new Error('transformed executable length changed')
  const regionStart = pe.rsrc.rawOffset
  const regionEnd = pe.rsrc.rawOffset + pe.rsrc.rawSize
  if (!originalExe.subarray(0, regionStart).equals(transformedExe.subarray(0, regionStart))) {
    throw new Error('bytes before .rsrc changed')
  }
  if (!originalExe.subarray(regionEnd).equals(transformedExe.subarray(regionEnd))) {
    throw new Error('bytes after .rsrc changed')
  }
  if (pe.sectionTable !== transformedPe.sectionTable || pe.rsrc.rawOffset !== transformedPe.rsrc.rawOffset ||
      pe.rsrc.rawSize !== transformedPe.rsrc.rawSize || pe.rsrc.virtualSize !== transformedPe.rsrc.virtualSize ||
      pe.rsrc.virtualAddress !== transformedPe.rsrc.virtualAddress) {
    throw new Error('PE headers or section table changed')
  }
  const before = parseResources(originalExe, pe)
  const after = parseResources(transformedExe, transformedPe)
  const beforeTypes = [...before.entries.keys()].sort((a, b) => a - b)
  const afterTypes = [...after.entries.keys()].sort((a, b) => a - b)
  if (JSON.stringify(beforeTypes) !== JSON.stringify(afterTypes)) throw new Error('resource type set changed')
  for (const type of beforeTypes) {
    if (type === ICON_RESOURCE_TYPE || type === GROUP_ICON_RESOURCE_TYPE) continue
    const beforeLeaves = collectLeaves(before.entries.get(type).node, [type])
    const afterLeaves = collectLeaves(after.entries.get(type).node, [type])
    if (JSON.stringify(beforeLeaves) !== JSON.stringify(afterLeaves)) {
      throw new Error(`non-icon resource type ${type} changed`)
    }
  }
  const images = parseIco(ico)
  const iconLeaves = collectLeaves(after.entries.get(ICON_RESOURCE_TYPE).node, [ICON_RESOURCE_TYPE])
  if (iconLeaves.length !== images.length) throw new Error('RT_ICON count mismatch')
  images.forEach((image, index) => {
    const path = [ICON_RESOURCE_TYPE, index + 1, ICON_LANGUAGE_ID]
    const leaf = getResource(after, path)
    if (!leaf || !leaf.data.equals(image.data) || leaf.codePage !== 0 || leaf.reserved !== 0) {
      throw new Error(`RT_ICON ${index + 1} does not match ICO entry`)
    }
  })
  const groupLeaf = getResource(after, [GROUP_ICON_RESOURCE_TYPE, ICON_GROUP_ID, ICON_LANGUAGE_ID])
  if (!groupLeaf || !groupLeaf.data.equals(buildGroupIconData(images))) {
    throw new Error('RT_GROUP_ICON does not match ICO entries')
  }
  const group = groupLeaf.data
  for (let i = 0; i < images.length; i++) {
    const entry = 6 + i * 14
    const image = images[i]
    if ((group[entry] === 0 ? 256 : group[entry]) !== image.width ||
        (group[entry + 1] === 0 ? 256 : group[entry + 1]) !== image.height ||
        group.readUInt16LE(entry + 4) !== 1 || group.readUInt16LE(entry + 6) !== 32 ||
        group.readUInt32LE(entry + 8) !== image.data.length ||
        group.readUInt16LE(entry + 12) !== i + 1) {
      throw new Error('RT_GROUP_ICON entry metadata mismatch')
    }
  }
  return { pe, images, removed: [] }
}

function collectLeaves(node, path) {
  const out = []
  for (const [key, entry] of [...node.entries.entries()].sort((a, b) => a[0] - b[0])) {
    if (entry.kind === 'directory') out.push(...collectLeaves(entry.node, [...path, key]))
    else out.push(JSON.stringify({
      path: [...path, key],
      sha256: sha256(entry.leaf.data),
      codePage: entry.leaf.codePage,
      reserved: entry.leaf.reserved,
    }))
  }
  return out
}

export function verifyExecutableIcon(exe, ico) {
  if (!Buffer.isBuffer(exe) || !Buffer.isBuffer(ico)) throw new Error('verifyExecutableIcon expects buffers')
  const pe = parsePe(exe, false)
  const tree = parseResources(exe, pe)
  const images = parseIco(ico)
  const iconType = tree.entries.get(ICON_RESOURCE_TYPE)
  const groupType = tree.entries.get(GROUP_ICON_RESOURCE_TYPE)
  if (!iconType || !groupType) throw new Error('executable has no icon resources')
  const iconLeaves = collectLeavesRaw(iconType.node, [ICON_RESOURCE_TYPE])
  const groupLeaves = collectLeavesRaw(groupType.node, [GROUP_ICON_RESOURCE_TYPE])
  const expectedBySha = new Map(images.map(image => [sha256(image.data), image]))
  const matched = new Set()
  const groups = []
  for (const group of groupLeaves) {
    const data = group.leaf.data
    if (data.length < 6) throw new Error('truncated group icon resource')
    const count = data.readUInt16LE(4)
    if (data.length !== 6 + count * 14) throw new Error('malformed group icon resource')
    const entries = []
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 14
      const width = data[off] === 0 ? 256 : data[off]
      const height = data[off + 1] === 0 ? 256 : data[off + 1]
      const bitCount = data.readUInt16LE(off + 6)
      const bytes = data.readUInt32LE(off + 8)
      const id = data.readUInt16LE(off + 12)
      const iconLeaf = iconLeaves.find(leaf => leaf.path[1] === id && leaf.leaf.data.length === bytes)
      if (!iconLeaf) throw new Error(`group icon ${group.path.join('/')} references missing RT_ICON ${id}`)
      const digest = sha256(iconLeaf.leaf.data)
      const expected = expectedBySha.get(digest)
      if (!expected || expected.width !== width || expected.height !== height || expected.bitCount !== bitCount) {
        throw new Error(`group icon ${group.path.join('/')} entry ${id} does not match the pinned ICO`)
      }
      matched.add(digest)
      entries.push({ width, height, bitCount, bytes, id, sha256: digest })
    }
    groups.push({ path: group.path, entries })
  }
  if (matched.size !== images.length) {
    throw new Error(`embedded icon set differs from ICO (${matched.size}/${images.length} matched)`)
  }
  return { ok: true, groups, images: images.length }
}

function collectLeavesRaw(node, path) {
  const out = []
  for (const [key, entry] of [...node.entries.entries()].sort((a, b) => a[0] - b[0])) {
    if (entry.kind === 'directory') out.push(...collectLeavesRaw(entry.node, [...path, key]))
    else out.push({ path: [...path, key], leaf: entry.leaf })
  }
  return out
}

export function listIconSurfaces(exe) {
  const pe = parsePe(exe, false)
  const tree = parseResources(exe, pe)
  const icons = tree.entries.get(ICON_RESOURCE_TYPE)
  const group = getResource(tree, [GROUP_ICON_RESOURCE_TYPE, ICON_GROUP_ID, ICON_LANGUAGE_ID])
  const iconLeaves = icons ? collectLeaves(icons.node, [ICON_RESOURCE_TYPE]) : []
  if (!group) return { ok: false, reason: 'no-group-icon', iconCount: iconLeaves.length }
  const count = group.data.readUInt16LE(4)
  const entries = []
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 14
    const bytes = group.data.readUInt32LE(off + 8)
    const id = group.data.readUInt16LE(off + 12)
    const leaf = getResource(tree, [ICON_RESOURCE_TYPE, id, ICON_LANGUAGE_ID])
    entries.push({
      width: group.data[off] === 0 ? 256 : group.data[off],
      height: group.data[off + 1] === 0 ? 256 : group.data[off + 1],
      bitCount: group.data.readUInt16LE(off + 6),
      bytes,
      id,
      sha256: leaf ? sha256(leaf.data) : null,
    })
  }
  return { ok: true, iconCount: iconLeaves.length, count, entries }
}
