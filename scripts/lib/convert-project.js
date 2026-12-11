'use strict';
/**
 * convert-project.js — KiCad project → eprj3 project conversion flow.
 *
 * Extracted from convert-kicad.js so the same code can run under Node (real
 * fs/path) and in the browser build (virtual fs supplied by the host). The
 * caller supplies a `log` callback; the module never touches process.argv or
 * process.exit.
 */

const fs = require('fs');
const path = require('path');
const { parse: parseSex, findChildValue, collectProperties, extractFpTexts } = require('./kicad');
const { Project, uuid, readRecords, writeRecords } = require('./eprj3');
const { convertSchematic, readSheetNodes, readLegacySymbolInstances } = require('./schematic-convert');
const { convertPcb } = require('./pcb-convert');
const { getWarnCount, warn } = require('./convert-util');

// KiCad escapes '/' in net names as {slash}; unconnected-(...) placeholders mean
// the pad has no net (EasyEDA models those with '').
function normPcbNet(name) {
  if (!name) return '';
  if (/^unconnected-\(/.test(name)) return '';
  return name.replace(/\{slash\}/g, '/');
}

// The schematic netlist is what EasyEDA derives nets from, and a board pad only
// matches it through its net *name*. KiCad's board already stores the nets the
// schematic produced (Net-(J1-CLK), +3.3V, GND, ...), keyed per pad
// (Reference + pad number), so index them here and hand the map to the
// schematic converter: it names its wire networks with exactly these names.
function readPcbNetByPin(src, pcbFiles) {
  const out = new Map();
  // pcbFiles (absolute paths) scopes the scan to one project unit; omitted, the
  // historical behaviour applies (every .kicad_pcb directly in src).
  const files = Array.isArray(pcbFiles)
    ? pcbFiles
    : fs.readdirSync(src).filter(f => isPcbName(f)).map(f => path.join(src, f));
  for (const abs of files) {
    let root;
    try { root = parseSex(fs.readFileSync(abs, 'utf8')); } catch (e) { continue; }
    const netTable = {};
    for (const node of root.slice(1)) {
      if (Array.isArray(node) && node[0].v === 'net' && node[1] && /^\d+$/.test(node[1].v || '')) {
        const name = normPcbNet(node[2] && node[2].v);
        if (name) netTable[node[1].v] = name;
      }
    }
    for (const node of root.slice(1)) {
      if (!Array.isArray(node) || node[0].v !== 'footprint') continue;
      // KiCad >= 8 stores the reference as (property "Reference" ...), while
      // KiCad 6/7 uses (fp_text reference ...). extractFpTexts covers both (it
      // falls back to collectProperties), so a KiCad 6/7 board is not silently
      // left with an empty Reference->net map.
      const ref = extractFpTexts(node).Reference || collectProperties(node).Reference || '';
      if (!ref) continue;
      for (const it of node.slice(1)) {
        if (!Array.isArray(it) || it[0].v !== 'pad') continue;
        const num = it[1] && it[1].v;
        let name = '';
        for (const sub of it.slice(1)) {
          if (!Array.isArray(sub) || sub[0].v !== 'net') continue;
          const a = sub[1] && sub[1].v, b = sub[2] && sub[2].v;
          if (b != null) name = b;
          else if (a != null) name = /^\d+$/.test(a) ? (netTable[a] || '') : a;
        }
        name = normPcbNet(name);
        if (!num || !name) continue;
        const key = ref + '|' + num;
        if (!out.has(key)) out.set(key, name);
        else if (out.get(key) !== name) warn(`pcb: pad ${key} has conflicting nets ("${out.get(key)}" vs "${name}"), keeping the first`);
      }
    }
  }
  return out;
}

// ---- KiCad project-unit discovery ----
// A single source directory can hold several independent KiCad projects (a
// parent folder with one subfolder per board, or a flat folder with several
// <prefix>.kicad_sch / .kicad_pcb pairs). Each project unit becomes its own
// EasyEDA board; a lone project keeps the historical single "Board1".

function isSchName(n) { return /\.kicad_sch$/i.test(n); }
function isPcbName(n) { return /\.kicad_pcb$/i.test(n); }

function stemOf(abs, ext) {
  let b = path.basename(abs);
  if (b.toLowerCase().endsWith(ext.toLowerCase())) b = b.slice(0, -ext.length);
  return b;
}

// readdir with a withFileTypes-independent result ({name, isDir}) so the same
// discovery works on Node fs and the browser's VirtualFs.
function listDirEntries(dir) {
  let entries = null;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { entries = null; }
  if (!Array.isArray(entries) || (entries.length && typeof entries[0] === 'string')) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return []; }
    return names.map(name => {
      let isDir = false;
      try {
        const st = fs.statSync(path.join(dir, name));
        isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : !!(st && st.isDirectory);
      } catch (e) { /* unreadable entry: treat as file */ }
      return { name, isDir };
    });
  }
  return entries.map(e => {
    let isDir = typeof e.isDirectory === 'function' ? e.isDirectory() : false;
    // readdirSync({withFileTypes}) reports a symlink-to-directory as a symlink,
    // not a directory; stat it so a project folder behind a symlink is found.
    if (!isDir && typeof e.isSymbolicLink === 'function' && e.isSymbolicLink()) {
      try {
        const st = fs.statSync(path.join(dir, e.name));
        isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : !!(st && st.isDirectory);
      } catch (err) { /* dangling link: treat as file */ }
    }
    return { name: e.name, isDir };
  });
}

// Roots: schematic files no other schematic references through a (sheet ...)
// node. A hierarchical child or a reused CBB page is therefore never a root.
function findRoots(schAbs) {
  const present = new Set(schAbs);
  const referenced = new Set();
  for (const abs of schAbs) {
    let nodes = [];
    try { nodes = readSheetNodes(abs, present); } catch (e) { nodes = []; }
    for (const n of nodes) if (n.target) referenced.add(n.target);
  }
  return schAbs.filter(abs => !referenced.has(abs));
}

// All schematic files of one root: the root plus every child sheet it
// (transitively) references from the same directory tree.
function collectUnitSchFiles(rootAbs, allSchAbs) {
  const present = new Set(allSchAbs);
  const out = [];
  const seen = new Set();
  const queue = [rootAbs];
  while (queue.length) {
    const abs = queue.shift();
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
    let nodes = [];
    try { nodes = readSheetNodes(abs, present); } catch (e) { nodes = []; }
    for (const n of nodes) if (n.target && !seen.has(n.target)) queue.push(n.target);
  }
  return out;
}

// Basename-prefix pairing: exact match wins, else the pair sharing the longest
// common prefix stem. -1 means "not pairable".
function prefixPairScore(schStem, pcbStem) {
  const a = String(schStem || '').toLowerCase();
  const b = String(pcbStem || '').toLowerCase();
  if (!a || !b) return -1;
  if (a === b) return 1e6 + a.length;
  // A prefix match only counts when the remainder starts at a word boundary;
  // otherwise "bus" would pair with "business" and "c" with "controller".
  const isSep = c => c === '_' || c === '-' || c === '.' || c === ' ';
  const boundary = (shortStem, longStem) => {
    if (!longStem.startsWith(shortStem) || shortStem.length === 0) return false;
    return isSep(longStem.charAt(shortStem.length)) || isSep(shortStem.charAt(shortStem.length - 1));
  };
  if (boundary(a, b) || boundary(b, a)) return Math.min(a.length, b.length);
  return -1;
}

function discoverUnits(src) {
  const entries = listDirEntries(src);
  const topSch = entries.filter(e => !e.isDir && isSchName(e.name))
    .map(e => path.resolve(src, e.name)).sort((a, b) => a.localeCompare(b));
  const topPcb = entries.filter(e => !e.isDir && isPcbName(e.name))
    .map(e => path.resolve(src, e.name)).sort((a, b) => a.localeCompare(b));

  // No top-level schematic AND no top-level pcb: one level of subfolders may
  // each hold a project. (When a top-level pcb exists it is a real single-board
  // project and must not be dropped, so it stays in the single-unit flow.)
  if (!topSch.length && !topPcb.length) {
    const subDirs = entries.filter(e => e.isDir).map(e => path.resolve(src, e.name))
      .filter(d => listDirEntries(d).some(e => !e.isDir && (isSchName(e.name) || isPcbName(e.name))))
      .sort((a, b) => a.localeCompare(b));
    if (!subDirs.length) {
      // empty directory: keep the historical single-unit flow
      return [{ dir: src, schFiles: topSch, pcbFiles: topPcb, rootSch: null }];
    }
    const units = [];
    for (const dir of subDirs) {
      const sub = listDirEntries(dir);
      const schFiles = sub.filter(e => !e.isDir && isSchName(e.name))
        .map(e => path.resolve(dir, e.name)).sort((a, b) => a.localeCompare(b));
      const pcbFiles = sub.filter(e => !e.isDir && isPcbName(e.name))
        .map(e => path.resolve(dir, e.name)).sort((a, b) => a.localeCompare(b));
      const roots = findRoots(schFiles);
      units.push({ dir, schFiles, pcbFiles, rootSch: roots[0] || null });
    }
    return units;
  }

  // Top-level schematics: several independent roots (each paired with its own
  // PCB) become separate project units. Hierarchical children are excluded from
  // roots, so a normal multi-sheet project still stays one unit.
  const roots = findRoots(topSch);
  if (roots.length >= 2 && topPcb.length >= 2) {
    const assigned = new Map(roots.map(r => [r, []]));
    const leftovers = [];
    for (const pcbAbs of topPcb) {
      const ps = stemOf(pcbAbs, '.kicad_pcb');
      let best = null, bestScore = -1, tied = false;
      for (const rootAbs of roots) {
        const score = prefixPairScore(stemOf(rootAbs, '.kicad_sch'), ps);
        if (score > bestScore) { bestScore = score; best = rootAbs; tied = false; }
        else if (score === bestScore && score >= 0) tied = true; // equal-best => ambiguous
      }
      if (best && bestScore >= 0 && !tied) assigned.get(best).push(pcbAbs);
      else leftovers.push(pcbAbs);
    }
    if (roots.every(r => assigned.get(r).length > 0)) {
      const units = roots.map(rootAbs => ({
        dir: src,
        schFiles: collectUnitSchFiles(rootAbs, topSch),
        pcbFiles: assigned.get(rootAbs),
        rootSch: rootAbs
      }));
      // A PCB that pairs with no project root becomes its own pcb-only board
      // rather than being merged into an unrelated project's board (which would
      // mix its pads into that board's net-name map).
      for (const p of leftovers) {
        warn(`pcb: "${path.basename(p)}" matches no project root; converting it as its own board`);
        units.push({ dir: src, schFiles: [], pcbFiles: [p], rootSch: null });
      }
      return units;
    }
    // Ambiguous pairing: fall back to one board (historical behaviour).
    warn(`multiple root schematics in ${src} could not be paired with PCBs by basename; keeping one board`);
  }

  return [{ dir: src, schFiles: topSch, pcbFiles: topPcb, rootSch: roots.length === 1 ? roots[0] : null }];
}

// Convert one KiCad project unit into schematics + PCBs under `boardUuid`
// (null → historical single-board behaviour).
async function convertUnit(project, unit, ctx) {
  const { projectName, pourFineness, log, boardUuid, pcbCounter, schematics, pcbResults, failures, usedNames } = ctx;
  const src = unit.dir;
  const schAbs = unit.schFiles.slice();
  const present = new Set(schAbs);

  // ---- schematics: KiCad hierarchy → EasyEDA hierarchy ----
  // KiCad: one root .kicad_sch; (sheet ...) nodes reference child files.
  // EasyEDA: no root page concept. Hierarchy is a block symbol (SYMBOL
  // docType 17) placed on the parent page, linked by *name* to a child
  // schematic. So each KiCad sheet file becomes its own schematic under the
  // same board, and every sheet rectangle becomes a block symbol.
  const sheetNodesByFile = new Map();
  const referenced = new Set();
  const sheetRefCount = new Map(); // target file -> number of sheet placements
  for (const abs of schAbs) {
    const nodes = readSheetNodes(abs, present);
    sheetNodesByFile.set(abs, nodes);
    for (const n of nodes) {
      if (!n.target) continue;
      referenced.add(n.target);
      sheetRefCount.set(n.target, (sheetRefCount.get(n.target) || 0) + 1);
    }
  }
  // Roots: files no other sheet points at. Prefer the project-name file.
  let roots = schAbs.filter(abs => !referenced.has(abs));
  const preferred = schAbs.find(abs => stemOf(abs, '.kicad_sch') === projectName);
  if (preferred && roots.includes(preferred)) roots = [preferred, ...roots.filter(r => r !== preferred)];
  if (!roots.length) roots = schAbs.slice();

  // One EasyEDA schematic per unique KiCad sheet *file*. A file placed by
  // several sheets becomes a single CBB (reuse module) schematic; every sheet
  // node on the parent page places its own block symbol, so EasyEDA
  // instantiates the page per placement (REF$CBB1, REF$CBB2, ...) and expands
  // those instances in the netlist.
  const sanitize = s => (s || 'Sheet').replace(/[^\w.-]+/g, '_');
  const uniqueName = base => {
    let n = sanitize(base), i = 2;
    while (usedNames.has(n)) n = sanitize(base) + '_' + i++;
    usedNames.add(n);
    return n;
  };
  const rootUuidOf = abs => {
    try { return findChildValue(parseSex(fs.readFileSync(abs, 'utf8')), 'uuid') || ''; } catch (e) { return ''; }
  };
  const legacyRefs = new Map();
  for (const abs of schAbs) {
    for (const [k, v] of readLegacySymbolInstances(abs)) legacyRefs.set(k, v);
  }
  const pages = [];
  const pageByFile = new Map();
  const nameCache = new Map();
  const queue = [];
  const pageNameOf = abs => {
    if (!nameCache.has(abs)) nameCache.set(abs, uniqueName(stemOf(abs, '.kicad_sch')));
    return nameCache.get(abs);
  };
  const seed = (abs, instancePath, legacyPath, isChild) => {
    if (pageByFile.has(abs)) return; // the first instance defines the shared page
    const page = { abs, schName: pageNameOf(abs), instancePath, legacyPath, isChild, children: [] };
    pageByFile.set(abs, page);
    pages.push(page);
    const nodes = sheetNodesByFile.get(abs) || [];
    for (const n of nodes) {
      page.children.push({ node: n, schName: n.target ? pageNameOf(n.target) : null });
      if (n.target) queue.push({
        abs: n.target,
        instancePath: instancePath + '/' + (n.uuid || ''),
        legacyPath: legacyPath + (n.uuid || '') + '/',
        isChild: true
      });
    }
  };
  for (const abs of roots) seed(abs, '/' + (rootUuidOf(abs) || uuid(8)), '/', false);
  while (queue.length) {
    const item = queue.shift();
    seed(item.abs, item.instancePath, item.legacyPath, item.isChild);
  }
  // Files not reachable from any root still get converted (standalone sheets).
  for (const abs of schAbs) {
    if (pageByFile.has(abs)) continue;
    seed(abs, '/' + (rootUuidOf(abs) || uuid(8)), '/', false);
    while (queue.length) {
      const item = queue.shift();
      seed(item.abs, item.instancePath, item.legacyPath, item.isChild);
    }
  }

  const pageCount = pages.length;
  // Board nets are named per pad (Reference + pad number); the schematic side
  // uses them so both sides agree on the net names the client links by.
  const pcbNetByPin = readPcbNetByPin(src, unit.pcbFiles);
  for (const page of pages) {
    const abs = page.abs;
    const schName = page.schName;
    const sch = project.ensureSchematic(schName, boardUuid || undefined);
    const sheet = project.ensureSheet(sch, schName);
    const file = project.sheetFile(sheet);
    convertSchematic(abs, file, sch, sheet, {
      projectName, pageCount, project, instancePath: page.instancePath,
      legacyPath: page.legacyPath, legacyRefs, sheetNodes: page.children,
      pcbNetByPin,
      // Reused CBB child pages share one converted page while their instances
      // have different references, so board net names cannot be applied there.
      childInstances: page.isChild ? (sheetRefCount.get(abs) || 0) : 0
    });
    // A CBB child must not keep a schematic-config .ecfg: when the .ecfg's
    // first document is the SCH config the client stops expanding the CBB in
    // the netlist. The block symbol lives in the parent page and in
    // profile.blockSymbols; the client rebuilds the child config on open.
    if (page.isChild) {
      const ecfg = path.join(project.rootDir, 'sch', schName, `${schName}.ecfg`);
      fs.writeFileSync(ecfg, '');
    }
    project.save();
    schematics.push({ file: path.basename(abs), schematic: schName, output: file, board: sch.board });
    log(`  sch: ${path.basename(abs)} -> ${file}`);
  }

  // Walk PCBs of this unit
  for (const pcbAbs of unit.pcbFiles) {
    const pcbFile = path.basename(pcbAbs);
    const pcb = project.ensurePcb(`PCB${pcbCounter.n++}`, boardUuid || undefined);
    const file = project.pcbFile(pcb);
    try {
      convertPcb(pcbAbs, file, pcb, { pourFineness });
      project.save();
      pcbResults.push({ file: pcbFile, output: file, failed: false, board: pcb.board });
      log(`  pcb: ${pcbFile} -> ${file}`);
    } catch (e) {
      // Keep one bad board from aborting the whole batch: drop its index entry
      // and partial file, report it, and continue with the remaining boards.
      delete project.profile.profile.pcbs[pcb.uuid];
      project.save();
      try { fs.unlinkSync(file); } catch (_) { /* nothing was written */ }
      failures.push({ file: pcbFile, message: e.message });
      pcbResults.push({ file: pcbFile, output: null, failed: true, message: e.message, board: pcb.board });
      log(`  pcb: ${pcbFile} FAILED: ${e.message}`);
    }
  }
}

function parseJsonObj(val) {
  if (typeof val !== 'string' || !val) return null;
  try {
    const o = JSON.parse(val);
    return o && typeof o === 'object' ? o : null;
  } catch (e) { return null; }
}

function splitDocSegments(recs) {
  const docs = [];
  let cur = null;
  for (const r of recs) {
    if (r.type === 'DOCHEAD') {
      cur = { head: r, records: [r] };
      docs.push(cur);
    } else if (cur) {
      cur.records.push(r);
    }
  }
  return docs;
}

function docMeta(doc) {
  return doc && doc.records.find(r => r.type === 'META') || null;
}

function indexAttrsByParent(doc) {
  const out = new Map();
  for (const r of doc.records) {
    if (r.type === 'ATTR' && r.body && r.body.parentId && r.body.key != null) {
      let m = out.get(r.body.parentId);
      if (!m) { m = {}; out.set(r.body.parentId, m); }
      m[r.body.key] = r;
    }
  }
  return out;
}

function cloneDoc(doc) {
  const records = JSON.parse(JSON.stringify(doc.records));
  return { head: records[0], records };
}

function designatorPrefix(desig) {
  const m = /^([A-Za-z_]+)/.exec(String(desig || ''));
  return (m ? m[1] : 'U') + '?';
}

// Special symbol docTypes that never pair with a PCB footprint:
// 17=block symbol (CBB), 18=netflag/power, 19=netport, 20=frame, 21=non-elec.
const NON_PAIRABLE_SYMBOL_DOCTYPES = new Set([17, 18, 19, 20, 21]);

// Build the unified DEVICE document (DOCHEAD + META) linking a schematic SYMBOL
// and a PCB FOOTPRINT. Both .esch2 and .epcb2 embed an identical copy so the
// client resolves the exact same Device uuid + Symbol/Footprint bindings on
// both sides (preventing "U1 替换为 -" on Import Changes).
function buildUnifiedDeviceDoc(devUuid, info) {
  const now = info.now || Date.now();
  const devAttrs = {
    'Convert to PCB': 'yes',
    'Add into BOM': 'yes',
    Designator: designatorPrefix(info.designator),
    Symbol: info.symUuid,
    Footprint: info.fpUuid,
    Description: '',
    SymbolName: JSON.stringify({ name: info.symName, uuid: info.symUuid, source: '' }),
    FootprintName: JSON.stringify({ name: info.fpName, uuid: info.fpUuid, source: '' }),
    Footprints: '[]'
  };
  if (info.value) devAttrs.Value = info.value;
  const head = {
    head: { type: 'DOCHEAD' },
    body: {
      docType: 'DEVICE',
      client: info.client || '6b69636164326570',
      uuid: devUuid,
      updateTime: now,
      version: String(now),
      editVersion: '4.1.36',
      user: {}
    },
    type: 'DOCHEAD'
  };
  const meta = {
    head: { type: 'META', ticket: 1, id: 'META' },
    body: {
      title: info.devTitle,
      description: '',
      tags: [],
      source: '',
      images: [],
      attributes: devAttrs
    },
    ticket: 1,
    id: 'META',
    type: 'META'
  };
  return { head, records: [head, meta] };
}

function rebuildDocDevices(docs, unifiedByUuid, replacedMap, finalDoc) {
  // Collect DEVICE uuids still referenced by ANY component in the final doc
  // (frames, power flags, netports, unpaired components, and paired components).
  const attrByParent = indexAttrsByParent(finalDoc);
  const usedDevUuids = new Set();
  for (const r of finalDoc.records) {
    if (r.type !== 'COMPONENT' || !r.body) continue;
    const attrs = attrByParent.get(r.id) || {};
    if (attrs.Device && attrs.Device.body && attrs.Device.body.value) {
      usedDevUuids.add(attrs.Device.body.value);
    }
    const dn = parseJsonObj(r.body.attrs && r.body.attrs.DeviceName);
    if (dn && dn.uuid) usedDevUuids.add(dn.uuid);
  }

  const emitted = new Set();
  const out = [];
  const lastIdx = docs.length - 1;
  for (let i = 0; i < lastIdx; i++) {
    const d = docs[i];
    if (d.head.body.docType !== 'DEVICE') {
      out.push(d);
      continue;
    }
    const du = d.head.body.uuid;
    if (unifiedByUuid.has(du)) {
      if (!emitted.has(du)) {
        out.push(cloneDoc(unifiedByUuid.get(du)));
        emitted.add(du);
      }
    } else if (usedDevUuids.has(du)) {
      out.push(d);
    }
    // Insert unified docs that replaced this old DEVICE doc right at its slot
    // so relative ordering (e.g. first PCB component's DEVICE doc first) stays stable.
    const repls = replacedMap.get(du);
    if (repls) {
      for (const u of repls) {
        if (!emitted.has(u) && unifiedByUuid.has(u)) {
          out.push(cloneDoc(unifiedByUuid.get(u)));
          emitted.add(u);
        }
      }
    }
  }
  for (const [u, doc] of unifiedByUuid) {
    if (!emitted.has(u)) {
      out.push(cloneDoc(doc));
      emitted.add(u);
    }
  }
  out.push(docs[lastIdx]);
  return out;
}

// Per-board post-pass: pair schematic components with PCB components by
// designator, assign one unified DEVICE uuid per (schSymUuid, pcbFpUuid) pair,
// update both sides' COMPONENT Device/Footprint bindings, and embed the
// complete DEVICE doc (with both Symbol & Footprint attributes) into both
// .esch2 and .epcb2.
function unifyBoardDevices(project, pcb, log) {
  const pcbFile = project.pcbFile(pcb);
  let pcbRecs;
  try { pcbRecs = readRecords(pcbFile); } catch (e) { return 0; }
  const pcbDocs = splitDocSegments(pcbRecs);
  if (!pcbDocs.length || pcbDocs[pcbDocs.length - 1].head.body.docType !== 'PCB') return 0;
  const pcbDoc = pcbDocs[pcbDocs.length - 1];

  const fpTitleByUuid = new Map();
  for (const d of pcbDocs) {
    if (d.head.body.docType === 'FOOTPRINT') {
      const m = docMeta(d);
      fpTitleByUuid.set(d.head.body.uuid, (m && m.body && m.body.title) || '');
    }
  }
  const pcbAttrByParent = indexAttrsByParent(pcbDoc);
  const pcbByDesig = new Map();
  for (const r of pcbDoc.records) {
    if (r.type !== 'COMPONENT' || !r.body) continue;
    const attrs = pcbAttrByParent.get(r.id) || {};
    const bodyAttrs = r.body.attrs || {};
    const desig = (attrs.Designator && attrs.Designator.body.value) || bodyAttrs['Unique ID'] || '';
    if (!desig) continue;
    const dn = parseJsonObj(bodyAttrs.DeviceName) || {};
    const fpUuid = (attrs.Footprint && attrs.Footprint.body.value) || '';
    const devUuid = (attrs.Device && attrs.Device.body.value) || dn.uuid || '';
    if (!fpUuid) continue;
    const fpName = fpTitleByUuid.get(fpUuid) || dn.name || '';
    let list = pcbByDesig.get(desig);
    if (!list) { list = []; pcbByDesig.set(desig, list); }
    list.push({ comp: r, attrs, desig, fpUuid, oldDevUuid: devUuid, fpName });
  }
  if (!pcbByDesig.size) return 0;

  // Gather all schematic sheets on the same board.
  const profile = project.profile.profile;
  const sheetStates = [];
  for (const sch of Object.values(profile.schematics)) {
    if (sch.board !== pcb.board) continue;
    for (const sheet of Object.values(profile.sheets)) {
      if (sheet.schematic_uuid !== sch.uuid) continue;
      let file;
      try { file = project.sheetFile(sheet); } catch (e) { continue; }
      let recs;
      try { recs = readRecords(file); } catch (e) { continue; }
      const docs = splitDocSegments(recs);
      if (!docs.length || docs[docs.length - 1].head.body.docType !== 'SCH_PAGE') continue;
      const pageDoc = docs[docs.length - 1];
      const symByUuid = new Map();
      const devByUuid = new Map();
      for (const d of docs) {
        const dt = d.head.body.docType;
        if (dt === 'SYMBOL') {
          const m = docMeta(d);
          symByUuid.set(d.head.body.uuid, {
            uuid: d.head.body.uuid,
            title: (m && m.body && m.body.title) || '',
            docType: m && m.body ? m.body.docType : null
          });
        } else if (dt === 'DEVICE') {
          devByUuid.set(d.head.body.uuid, d);
        }
      }
      const attrByParent = indexAttrsByParent(pageDoc);
      const regularComps = [];
      for (const r of pageDoc.records) {
        if (r.type !== 'COMPONENT' || !r.body) continue;
        if (r.body.zIndex === null) continue; // drawing sheet frame
        const bodyAttrs = r.body.attrs || {};
        if (bodyAttrs.DeviceName === null) continue; // power flag / PWR_FLAG
        const attrs = attrByParent.get(r.id) || {};
        const desig = attrs.Designator && attrs.Designator.body.value;
        const symUuid = attrs.Symbol && attrs.Symbol.body.value;
        const devUuid = attrs.Device && attrs.Device.body.value;
        if (!desig || !symUuid || !devUuid) continue;
        const symInfo = symByUuid.get(symUuid);
        if (symInfo && NON_PAIRABLE_SYMBOL_DOCTYPES.has(symInfo.docType)) continue;
        regularComps.push({ comp: r, attrs, desig, symUuid, oldDevUuid: devUuid, symInfo });
      }
      sheetStates.push({
        sch, sheet, file, docs, pageDoc, symByUuid, devByUuid, regularComps,
        unifiedByUuid: new Map(),
        replacedDevMap: new Map(),
        changed: 0
      });
    }
  }
  if (!sheetStates.length) return 0;

  // Identify paired vs unpaired components first so we never clobber a DEVICE
  // uuid that is still referenced by an unpaired SCH-only or PCB-only component.
  const pairedDesigs = new Set();
  const unpairedSchDesigs = new Set();
  const unpairedSchDevUuids = new Set();
  for (const st of sheetStates) {
    for (const c of st.regularComps) {
      if (pcbByDesig.has(c.desig)) {
        pairedDesigs.add(c.desig);
      } else {
        unpairedSchDesigs.add(c.desig);
        unpairedSchDevUuids.add(c.oldDevUuid);
      }
    }
  }
  const unpairedPcbDesigs = new Set();
  const unpairedPcbDevUuids = new Set();
  for (const [desig, list] of pcbByDesig) {
    if (!pairedDesigs.has(desig)) {
      unpairedPcbDesigs.add(desig);
      for (const p of list) if (p.oldDevUuid) unpairedPcbDevUuids.add(p.oldDevUuid);
    }
  }

  // Allocate one unified DEVICE per (schSymUuid, pcbFpUuid) pair.
  const pairMap = new Map(); // `${symUuid}\0${fpUuid}` -> { devUuid, devTitle, fpName, doc }
  const claimedDevUuids = new Set();
  const pcbAssignedByDesig = new Map(); // desig -> { file, symUuid }
  const pcbUnifiedByUuid = new Map();
  const pcbReplacedDevMap = new Map();
  const now = Date.now();
  let pcbChanged = 0;

  const addReplaced = (map, oldUuid, newUuid) => {
    if (!oldUuid || oldUuid === newUuid) return;
    let arr = map.get(oldUuid);
    if (!arr) { arr = []; map.set(oldUuid, arr); }
    if (!arr.includes(newUuid)) arr.push(newUuid);
  };

  for (const st of sheetStates) {
    for (const sc of st.regularComps) {
      const pcbEntries = pcbByDesig.get(sc.desig);
      if (!pcbEntries || !pcbEntries.length) continue;
      const primaryPcb = pcbEntries[0];

      // Guard: if the same designator spans two different schematic files with
      // different symbol docs, keep the first sheet's PCB binding and only
      // backfill the footprint reference on the secondary sheet.
      const prevAssign = pcbAssignedByDesig.get(sc.desig);
      if (prevAssign && (prevAssign.file !== st.file || prevAssign.symUuid !== sc.symUuid)) {
        warn(`link: component ${sc.desig} spans multiple schematic sheets; keeping PCB device from the first sheet`);
        const curFp = parseJsonObj(sc.comp.body.attrs && sc.comp.body.attrs.FootprintName) || {};
        const fpName = curFp.name || primaryPcb.fpName || '';
        sc.comp.body.attrs.FootprintName = JSON.stringify({ uuid: primaryPcb.fpUuid, name: fpName, source: curFp.source || '' });
        if (sc.attrs.Footprint) sc.attrs.Footprint.body.value = primaryPcb.fpUuid;
        st.changed++;
        continue;
      }

      const pairKey = sc.symUuid + '\u0000' + primaryPcb.fpUuid;
      let entry = pairMap.get(pairKey);
      if (!entry) {
        const schDevDoc = st.devByUuid.get(sc.oldDevUuid);
        const schDevMeta = docMeta(schDevDoc);
        const schDevAttrs = (schDevMeta && schDevMeta.body && schDevMeta.body.attributes) || {};
        const curSchDevName = parseJsonObj(sc.comp.body.attrs && sc.comp.body.attrs.DeviceName) || {};
        const curSchFpName = parseJsonObj(sc.comp.body.attrs && sc.comp.body.attrs.FootprintName) || {};
        const devMetaFpName = parseJsonObj(schDevAttrs.FootprintName) || {};
        const devMetaSymName = parseJsonObj(schDevAttrs.SymbolName) || {};

        let unifiedDevUuid = '';
        if (sc.oldDevUuid && !claimedDevUuids.has(sc.oldDevUuid)
          && !unpairedSchDevUuids.has(sc.oldDevUuid) && !unpairedPcbDevUuids.has(sc.oldDevUuid)) {
          unifiedDevUuid = sc.oldDevUuid;
        } else if (primaryPcb.oldDevUuid && !claimedDevUuids.has(primaryPcb.oldDevUuid)
          && !unpairedSchDevUuids.has(primaryPcb.oldDevUuid) && !unpairedPcbDevUuids.has(primaryPcb.oldDevUuid)) {
          unifiedDevUuid = primaryPcb.oldDevUuid;
        } else {
          unifiedDevUuid = uuid(16);
        }
        claimedDevUuids.add(unifiedDevUuid);

        const devTitle = (schDevMeta && schDevMeta.body && schDevMeta.body.title)
          || curSchDevName.name || primaryPcb.fpName || sc.desig;
        const symName = devMetaSymName.name || (sc.symInfo && sc.symInfo.title) || devTitle;
        const fpName = curSchFpName.name || devMetaFpName.name || primaryPcb.fpName || '';
        const compValue = (sc.attrs.Name && sc.attrs.Name.body.value) || '';
        const client = (schDevDoc && schDevDoc.head && schDevDoc.head.body && schDevDoc.head.body.client) || '6b69636164326570';

        const doc = buildUnifiedDeviceDoc(unifiedDevUuid, {
          now, client, designator: sc.desig,
          devTitle, symUuid: sc.symUuid, symName,
          fpUuid: primaryPcb.fpUuid, fpName, value: compValue
        });
        entry = { devUuid: unifiedDevUuid, devTitle, fpName, fpUuid: primaryPcb.fpUuid, doc };
        pairMap.set(pairKey, entry);
      }

      // Update schematic COMPONENT & ATTRs
      const curFp = parseJsonObj(sc.comp.body.attrs && sc.comp.body.attrs.FootprintName) || {};
      const fpNameForComp = curFp.name || entry.fpName;
      sc.comp.body.attrs.DeviceName = JSON.stringify({ uuid: entry.devUuid, name: entry.devTitle, source: '' });
      sc.comp.body.attrs.FootprintName = JSON.stringify({ uuid: entry.fpUuid, name: fpNameForComp, source: curFp.source || '' });
      if (sc.attrs.Device) sc.attrs.Device.body.value = entry.devUuid;
      if (sc.attrs.Footprint) sc.attrs.Footprint.body.value = entry.fpUuid;
      st.unifiedByUuid.set(entry.devUuid, entry.doc);
      addReplaced(st.replacedDevMap, sc.oldDevUuid, entry.devUuid);
      st.changed++;

      // Update matching PCB COMPONENT(s) & ATTRs
      if (!prevAssign) {
        pcbAssignedByDesig.set(sc.desig, { file: st.file, symUuid: sc.symUuid });
        for (const pe of pcbEntries) {
          pe.comp.body.attrs.DeviceName = JSON.stringify({ uuid: entry.devUuid, name: entry.devTitle, source: '' });
          if (pe.attrs.Device) pe.attrs.Device.body.value = entry.devUuid;
          pcbUnifiedByUuid.set(entry.devUuid, entry.doc);
          addReplaced(pcbReplacedDevMap, pe.oldDevUuid, entry.devUuid);
          pcbChanged++;
        }
      }
    }

    if (st.changed) {
      const rebuilt = rebuildDocDevices(st.docs, st.unifiedByUuid, st.replacedDevMap, st.pageDoc);
      writeRecords(st.file, rebuilt.flatMap(d => d.records));
      log(`  link: ${st.sch.name}/${st.sheet.title} <-> ${pcb.title} devices (${st.changed})`);
    }
  }

  if (pcbChanged) {
    const rebuiltPcb = rebuildDocDevices(pcbDocs, pcbUnifiedByUuid, pcbReplacedDevMap, pcbDoc);
    writeRecords(pcbFile, rebuiltPcb.flatMap(d => d.records));
  }

  if (unpairedSchDesigs.size) {
    const sample = [...unpairedSchDesigs].slice(0, 10).join(', ') + (unpairedSchDesigs.size > 10 ? ', ...' : '');
    warn(`link: ${pcb.title} has ${unpairedSchDesigs.size} schematic-only component(s) left unchanged: ${sample}`);
  }
  if (unpairedPcbDesigs.size) {
    const sample = [...unpairedPcbDesigs].slice(0, 10).join(', ') + (unpairedPcbDesigs.size > 10 ? ', ...' : '');
    warn(`link: ${pcb.title} has ${unpairedPcbDesigs.size} PCB-only component(s) left unchanged: ${sample}`);
  }

  return pcbChanged;
}

async function convertProject(srcArg, dstArg, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const src = path.resolve(srcArg);
  const dst = path.resolve(dstArg);
  if (!fs.existsSync(src)) throw new Error(`Source not found: ${src}`);
  const projectName = opts.projectName || path.basename(src);
  const pourFineness = opts.pourFineness === undefined ? 8 : Number(opts.pourFineness);
  if (!Number.isInteger(pourFineness) || pourFineness < 1 || pourFineness > 8) {
    throw new Error('pourFineness must be an integer between 1 and 8');
  }
  const project = await Project.create(dst, projectName);
  log(`Created eprj3 project at ${dst}`);

  // One board per KiCad project unit. A single unit keeps the historical
  // "Board1" (created lazily by ensureSchematic / boards[0] by ensurePcb).
  const units = discoverUnits(src);
  const multi = units.length > 1;
  if (multi) log(`Detected ${units.length} KiCad project units`);

  const schematics = [];
  const pcbResults = [];
  const failures = [];
  const pcbCounter = { n: 1 };
  // Schematic names must be unique across the whole project (ensureSchematic is
  // keyed by name), so the name allocator is shared across units.
  const usedNames = new Set();

  for (const unit of units) {
    let boardUuid = null;
    if (multi) {
      // Board title = the project's root schematic basename; a title collision
      // (two subfolders with the same root file name) gets a numeric suffix so
      // their boards stay distinct.
      let title = unit.rootSch
        ? stemOf(unit.rootSch, '.kicad_sch')
        : (unit.pcbFiles.length ? stemOf(unit.pcbFiles[0], '.kicad_pcb') : path.basename(unit.dir));
      const base = title;
      let k = 2;
      while (Object.values(project.profile.profile.boards).some(b => b.title === title)) title = base + '_' + k++;
      const board = project.ensureBoard(title);
      boardUuid = board.uuid;
      log(`  board: ${board.title} (${board.uuid})`);
    }
    await convertUnit(project, unit, {
      projectName, pourFineness, log, boardUuid, pcbCounter, schematics, pcbResults, failures, usedNames
    });
  }

  // Post-pass: per board, unify Device documents between schematic sheets and
  // PCB by designator so both sides share the same Device uuid and both
  // .esch2/.epcb2 embed the complete DEVICE doc (Symbol + Footprint bindings).
  const profile = project.profile.profile;
  for (const pcb of Object.values(profile.pcbs)) {
    unifyBoardDevices(project, pcb, log);
  }
  project.save();

  return {
    src, dst, projectName,
    schematics, pcbs: pcbResults, failures,
    warnings: getWarnCount(),
    boards: Object.values(project.profile.profile.boards).map(b => ({ uuid: b.uuid, title: b.title }))
  };
}

module.exports = { convertProject };
