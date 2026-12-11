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

// Build { designator -> {uuid, name} } from a converted PCB document (COMPONENT
// records carry the footprint/device uuid in attrs.DeviceName).
function fpUuidByDesignator(pcbFile) {
  const out = new Map();
  let recs;
  try { recs = readRecords(pcbFile); } catch (e) { return out; }
  // The footprint DOC uuid lives in each component's ATTR (key "Footprint");
  // the display name lives in attrs.DeviceName.name.
  const attrByParent = new Map();
  for (const r of recs) {
    if (r.type === 'ATTR' && r.body && r.body.parentId) {
      let m = attrByParent.get(r.body.parentId);
      if (!m) { m = {}; attrByParent.set(r.body.parentId, m); }
      if (r.body.key != null) m[r.body.key] = r.body.value;
    }
  }
  for (const r of recs) {
    if (r.type !== 'COMPONENT' || !r.body) continue;
    const a = r.body.attrs || {};
    const desig = a['Unique ID'] || a['Designator'] || '';
    if (!desig) continue;
    let dev = {};
    try { dev = JSON.parse(a.DeviceName) || {}; } catch (e) { dev = {}; }
    const fpAttr = (attrByParent.get(r.id) || {})['Footprint'] || '';
    const uuid = fpAttr || dev.uuid || '';
    if (uuid) out.set(desig, { uuid, name: dev.name || '' });
  }
  return out;
}

// Copy PCB footprint uuids into the schematic components' FootprintName attr (by
// designator). Without this the schematic components have an empty footprint
// reference, the client cannot build the schematic netlist (it comes out empty),
// and "import changes" would treat every PCB component as removed.
function backfillSchematicFootprints(schFile, fpMap) {
  if (!fpMap.size) return 0;
  let recs;
  try { recs = readRecords(schFile); } catch (e) { return 0; }
  const attrByParent = new Map();
  for (const r of recs) {
    if (r.type === 'ATTR' && r.body && r.body.parentId) {
      let m = attrByParent.get(r.body.parentId);
      if (!m) { m = {}; attrByParent.set(r.body.parentId, m); }
      if (r.body.key != null) m[r.body.key] = r.body.value;
    }
  }
  let n = 0;
  const seen = new Set();
  for (const r of recs) {
    if (r.type !== 'COMPONENT' || !r.body || !r.body.attrs) continue;
    const desig = (attrByParent.get(r.id) || {})['Designator'];
    if (!desig) continue;
    const fp = fpMap.get(desig);
    if (!fp) continue;
    let cur = {};
    try { cur = JSON.parse(r.body.attrs.FootprintName) || {}; } catch (e) { cur = {}; }
    cur.uuid = fp.uuid;
    if (!cur.name && fp.name) cur.name = fp.name;
    if (cur.source == null) cur.source = '';
    r.body.attrs.FootprintName = JSON.stringify(cur);
    seen.add(r.id);
    n++;
  }
  // Also fill the component's "Footprint" ATTR (the footprint DOC uuid) so the
  // client resolves the schematic netlist against the paired PCB footprint.
  for (const r of recs) {
    if (r.type === 'ATTR' && r.body && r.body.key === 'Footprint' && seen.has(r.body.parentId)) {
      const desig = (attrByParent.get(r.body.parentId) || {})['Designator'];
      const fp = fpMap.get(desig);
      if (fp && fp.uuid) r.body.value = fp.uuid;
    }
  }
  if (n) writeRecords(schFile, recs);
  return n;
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

  // Post-pass: per board, copy each PCB component's footprint uuid into the
  // matching schematic components (by designator). This makes the schematic
  // netlist resolvable and identical to the PCB netlist, so the client links the
  // two and "import changes" no longer wipes the PCB components.
  const profile = project.profile.profile;
  for (const pcb of Object.values(profile.pcbs)) {
    const fpMap = fpUuidByDesignator(project.pcbFile(pcb));
    if (!fpMap.size) continue;
    for (const sch of Object.values(profile.schematics)) {
      if (sch.board !== pcb.board) continue;
      for (const sheet of Object.values(profile.sheets)) {
        if (sheet.schematic_uuid !== sch.uuid) continue;
        let f;
        try { f = project.sheetFile(sheet); } catch (e) { continue; }
        const n = backfillSchematicFootprints(f, fpMap);
        if (n) log(`  link: ${sch.name}/${sheet.title} <- ${pcb.title} footprints (${n})`);
      }
    }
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
