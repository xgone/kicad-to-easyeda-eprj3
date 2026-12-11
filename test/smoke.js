#!/usr/bin/env node
'use strict';
/**
 * smoke.js — End-to-end regression test for the KiCad → eprj3 converter.
 *
 * Runs the real scripts against a throwaway directory in the OS temp dir and
 * asserts the invariants that have historically regressed:
 *   - KiCad symbol parser handles nested unit symbols (pins/shapes merged)
 *   - converter maps layer names to the right layer ids (B.Cu → 2)
 *   - PCB doc defines the official 60-layer stack with layerId fields
 *   - uuid linkage: page/pcb/ecfg DOCHEAD uuids equal the index profile uuids
 *   - schematic embeds SYMBOL + DEVICE docs; COMPONENT partId/DeviceName link to them
 *   - pcb embeds FOOTPRINT + DEVICE docs, COMPONENT placements, PAD_NET/NET records
 *   - Edge.Cuts becomes a POLY BOARD_OUTLINE on layer 11
 *   - track segments become LINE records, track arcs become ARC records
 *   - schematic primitives: bus/bus_entry/junction/no_connect/labels/text/shapes
 *   - pcb primitives: via/track-arc/gr_arc/gr_circle/gr_poly/gr_text/zone/dimension
 *   - library dir → elibz2: device2.json + <name>.elibu with linked uuids
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const { readRecords } = require(path.join(SCRIPTS, 'lib', 'eprj3'));
const { kicadToEprj3, kicadToSchUnit, flipYSch } = require(path.join(SCRIPTS, 'lib', 'kicad-to-eprj3'));

let failures = 0;
let checks = 0;
function assert(cond, name, detail = '') {
  checks++;
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`); }
}

function run(args, expectCode = 0) {
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', cwd: ROOT });
  if (expectCode !== null && r.status !== expectCode) {
    assert(false, `node ${path.basename(args[0])} ${args.slice(1, 3).join(' ')}`,
      `exit ${r.status} (expected ${expectCode})\n${(r.stdout || '') + (r.stderr || '')}`.trim());
  }
  return r;
}

const kicadSymSample = `(kicad_symbol_lib (version 20220914) (generator kicad_symbol_editor)
  (symbol "MY_RES" (pin_numbers hide) (pin_names (offset 0) hide) (in_bom yes) (on_board yes)
    (property "Reference" "R" (at 2.032 0 90) (effects (font (size 1.27 1.27))))
    (property "Value" "MY_RES" (at 0 0 90) (effects (font (size 1.27 1.27))))
    (property "Footprint" "MY_FP:R_0805" (at 0 0 0) (effects (font (size 1.27 1.27))))
    (symbol "MY_RES_0_1"
      (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none)))
      (polyline (pts (xy -1.016 3.81) (xy 1.016 3.81)) (stroke (width 0) (type default)) (fill (type none)))
      (arc (start -1.016 2.54) (mid 0 3.048) (end 1.016 2.54) (stroke (width 0.1524) (type default)) (fill (type none)))
    )
    (symbol "MY_RES_1_1"
      (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
      (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
    )
  )
)`;

const kicadSchSample = `(kicad_sch (version 20230121) (generator eeschema)
  (lib_symbols
    (symbol "Device:R" (pin_numbers hide)
      (property "Reference" "R" (at 2 0 90) (effects (font (size 1.27 1.27))))
      (symbol "Device:R_0_1"
        (rectangle (start -1 -2.5) (end 1 2.5) (stroke (width 0.25) (type default)) (fill (type none)))
        (polyline (pts (xy -1 2.54) (xy 1 2.54)) (stroke (width 0) (type default)) (fill (type none)))
        (arc (start -1 2.54) (mid 0 3.048) (end 1 2.54) (stroke (width 0.1524) (type default)) (fill (type none)))
      )
      (symbol "Device:R_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
  )
  (wire (pts (xy 10 10) (xy 20 10)))
  (wire (pts (xy 30 46.19) (xy 35 46.19) (xy 35 53.81) (xy 30 53.81)))
  (bus (pts (xy 10 20) (xy 20 20)))
  (bus_entry (at 10 20) (size 2.54 2.54) (stroke (width 0) (type default)))
  (junction (at 15 10) (diameter 0) (color 0 0 0 0))
  (no_connect (at 25 10) (uuid x))
  (label "NET1" (at 10 10 0) (effects (font (size 1.27 1.27))))
  (global_label "GLOB" (at 20 30 0) (effects (font (size 1.27 1.27))))
  (text "hello" (at 40 40 0) (effects (font (size 2 2))))
  (rectangle (start 50 10) (end 60 20) (stroke (width 0.25) (type solid)) (fill none))
  (circle (center 65 15) (radius 2) (stroke (width 0.25) (type solid)) (fill none))
  (arc (start 70 10) (mid 72.5 12.5) (end 75 10) (stroke (width 0.25) (type solid)) (fill none))
  (symbol (lib_id "Device:R") (at 30 50 0) (unit 1)
    (property "Reference" "R1" (at 30 48 90) (effects (font (size 1.524 1.524) (bold yes)) (justify left bottom)))
    (property "Value" "10k" (at 30 52 0) (effects (font (size 1.27 1.27)) (justify right) (hide yes)))
    (property "Footprint" "Package:R_0805" (at 30 50 0) (effects (font (size 1.27 1.27))))
  )
)`;

const kicadPcbSample = `(kicad_pcb (version 20221018) (generator pcbnew)
  (net 0 "")
  (net 1 "GND")
  (net 2 "VCC")
  (segment (start 0 0) (end 10 0) (width 0.25) (layer "B.Cu") (net 1))
  (arc (start 10 0) (mid 12.5 2.5) (end 15 0) (width 0.25) (layer "B.Cu") (net 1))
  (via (at 15 0) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))
  (gr_rect (start 0 0) (end 40 30) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))
  (gr_circle (center 20 25) (end 22 25) (stroke (width 0.15) (type solid)) (fill none) (layer "F.SilkS"))
  (gr_arc (start 30 25) (mid 32.5 22.5) (end 35 25) (stroke (width 0.15) (type solid)) (fill none) (layer "F.SilkS"))
  (gr_poly (pts (xy 0 25) (xy 5 25) (xy 5 30)) (stroke (width 0.15) (type solid)) (fill none) (layer "F.SilkS"))
  (gr_curve (pts (xy 10 20) (xy 15 30) (xy 25 10) (xy 30 20)) (stroke (width 0.15) (type solid)) (fill none) (layer "F.SilkS"))
  (gr_text "board" (at 10 35 0) (layer "F.SilkS") (effects (font (size 1.2 1.2) (thickness 0.2))))
  (dimension (type aligned) (layer "Cmts.User") (pts (xy 0 0) (xy 40 0)) (height 5)
    (gr_text "40 mm" (at 20 -2 0)) (style (thickness 0.2)))
  (zone (net 2) (net_name "VCC") (layer "F.Cu") (name "zone1") (min_thickness 0.2)
    (polygon (pts (xy 0 0) (xy 40 0) (xy 40 30) (xy 0 30)))
    (filled_polygon (layer "F.Cu") (pts (xy 0.5 0.5) (xy 39.5 0.5) (xy 39.5 29.5) (xy 0.5 29.5))))
  (zone (net "GND") (layer "F.Cu") (name "zone2") (min_thickness 0.2)
    (polygon (pts (xy 0 0) (xy 20 0) (xy 20 15) (xy 0 15))))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 90)
    (property "Reference" "R1" (at 5 4 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -0.75 0 90) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "GND"))
    (pad "2" smd custom (at 0.75 0 90) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "GND")
      (options (clearance outline) (anchor circle))
      (primitives
        (gr_poly (pts (xy -0.4 -0.4) (xy 0.4 -0.4) (xy 0.4 0.4) (xy -0.4 0.4)) (width 0) (fill yes))))
    (fp_line (start -1.5 -0.8) (end 1.5 -0.8) (stroke (width 0.1) (type solid)) (layer "F.SilkS"))
    (fp_arc (start -1 -1) (mid 0 0) (end 1 -1) (stroke (width 0.15) (type solid)) (layer "F.SilkS"))
  )
  (footprint "C_BACK" (layer "B.Cu") (at 20 10 0)
    (property "Reference" "C9" (at 20 9 0) (layer "B.SilkS"))
    (pad "14" smd rect (at -2.25 4.1625 0) (size 0.3 1.475) (layers "B.Cu" "B.Paste" "B.Mask") (net 1 "GND"))
    (pad "47" smd rect (at -2.25 -4.1625 0) (size 0.3 1.475) (layers "B.Cu" "B.Paste" "B.Mask") (net 2 "VCC"))
    (fp_line (start -1 0) (end 1 0) (stroke (width 0.1) (type solid)) (layer "B.SilkS"))
  )
)`;

const kicadFpSample = `(footprint "R_0805" (layer "F.Cu")
  (at 0 0)
  (attr smd)
  (fp_text reference "REF**" (at 0 -1.43 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
  (fp_line (start -1 -0.6) (end 1 -0.6) (stroke (width 0.1) (type solid)) (layer "F.SilkS"))
  (fp_arc (start -1 -1) (mid 0 0) (end 1 -1) (stroke (width 0.15) (type solid)) (layer "F.SilkS"))
  (pad "1" smd rect (at -0.9 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "2" smd rect (at 0.9 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask"))
)`;

function docSegments(records) {
  // Split a record list into doc segments at DOCHEAD boundaries
  const docs = [];
  let cur = null;
  for (const r of records) {
    if (r.type === 'DOCHEAD') { cur = { head: r, records: [] }; docs.push(cur); }
    else if (cur) cur.records.push(r);
  }
  return docs;
}

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kicad2eprj3-smoke-'));

  try {
    fs.writeFileSync(path.join(tmp, 'sample.kicad_sym'), kicadSymSample);
    fs.writeFileSync(path.join(tmp, 'sample.kicad_sch'), kicadSchSample);
    fs.writeFileSync(path.join(tmp, 'sample.kicad_pcb'), kicadPcbSample);

    // ---- project conversion (batch: walks every .kicad_sch / .kicad_pcb) ----
    const dst = path.join(tmp, 'conv');
    run([SCRIPTS + '/convert-kicad.js', 'convert', tmp, dst, '--project-name', 'conv']);
    assert(fs.existsSync(path.join(dst, 'conv.eprj3')), 'convert-kicad creates the project index');

    const index = JSON.parse(fs.readFileSync(path.join(dst, 'conv.eprj3'), 'utf8'));
    const boards = Object.values(index.profile.boards);
    const schEntry = Object.values(index.profile.schematics)[0];
    const sheetEntry = Object.values(index.profile.sheets)[0];
    const pcbEntry = Object.values(index.profile.pcbs)[0];
    assert(boards.length === 1 && boards[0].uuid.length === 16, 'one board with a 16-hex uuid');
    assert(index.owner_uuid.length === 32, 'owner uuid is 32 hex (official length)');

    // ---- schematic side ----
    assert(fs.existsSync(path.join(dst, 'sch', 'sample', 'sample.ecfg')), 'convert-kicad writes the schematic .ecfg');
    assert(fs.existsSync(path.join(dst, 'sch', 'sample', 'sample.evar')), 'convert-kicad writes the schematic .evar');
    const ecfg = readRecords(path.join(dst, 'sch', 'sample', 'sample.ecfg'));
    const ecfgHead = ecfg.find(r => r.type === 'DOCHEAD');
    assert(ecfgHead && ecfgHead.body.docType === 'SCH' && ecfgHead.body.uuid === schEntry.uuid,
      '.ecfg is a SCH doc whose uuid equals the index schematic uuid');

    const convSch = readRecords(path.join(dst, 'sch', 'sample', 'sample.esch2'));
    const schDocs = docSegments(convSch);
    const pageDoc = schDocs[schDocs.length - 1];
    const symDocs = schDocs.filter(d => d.head.body.docType === 'SYMBOL');
    const devDocs = schDocs.filter(d => d.head.body.docType === 'DEVICE');
    assert(pageDoc && pageDoc.head.body.docType === 'SCH_PAGE', 'last .esch2 segment is a SCH_PAGE doc');
    assert(pageDoc.head.body.uuid === sheetEntry.uuid, 'page DOCHEAD uuid equals the index sheet uuid');
    const pageMeta = pageDoc.records.find(r => r.type === 'META');
    assert(pageMeta && pageMeta.body.title === 'sample' && pageMeta.body.schematic === schEntry.uuid && pageMeta.body.zIndex === 1,
      'page META links title/schematic/zIndex per the official format');
    // frame docs (docType 20) + one SYMBOL/DEVICE pair per used lib_id
    const symMeta = d => { const m = d.records.find(r => r.type === 'META'); return m ? m.body.docType : null; };
    const partDocs = schDocs.filter(d => d.head.body.docType === 'SYMBOL' && symMeta(d) === 2);
    const devDocsAll = schDocs.filter(d => d.head.body.docType === 'DEVICE');
    const frameDoc = schDocs.find(d => d.head.body.docType === 'SYMBOL' && symMeta(d) === 20);
    assert(frameDoc && partDocs.length === 1 && devDocsAll.length === 3,
      '.esch2 embeds the A4 frame + one symbol/device pair + the global-label netflag device');
    const symDoc = partDocs[0];
    const symPart = symDoc.records.find(r => r.type === 'PART');
    const comp = pageDoc.records.find(r => r.type === 'COMPONENT' && r.body.partId === symPart.head.id);
    assert(comp && symPart && comp.body.partId === symPart.head.id, 'COMPONENT.partId references the embedded PART id');
    const devName = comp && JSON.parse(comp.body.attrs.DeviceName);
    const devHead = devDocsAll[0] && devDocsAll[0].head;
    assert(devName && devHead && devDocsAll.some(d => d.head.body.uuid === devName.uuid),
      'COMPONENT DeviceName uuid references the embedded DEVICE doc');
    const compDev = devDocsAll.find(d => d.head.body.uuid === devName.uuid);
    const compDevMeta = compDev && compDev.records.find(r => r.type === 'META');
    const compDevFp = compDevMeta && compDevMeta.body.attributes && compDevMeta.body.attributes.FootprintName;
    const devFp = compDevFp ? JSON.parse(compDevFp) : null;
    assert(!!devFp && devFp.name === 'Package:R_0805' && /^[0-9a-f]{16}$/.test(devFp.uuid),
      'DEVICE META.attributes.FootprintName carries the symbol footprint name and paired PCB footprint uuid',
      JSON.stringify(compDevFp));
    assert(typeof comp.body.zIndex === 'number', 'COMPONENT carries a numeric zIndex (official exports)');
    const compFp = comp.body.attrs.FootprintName ? JSON.parse(comp.body.attrs.FootprintName) : null;
    assert(!!compFp && compFp.name === 'Package:R_0805' && compFp.uuid === devFp.uuid && compFp.source === '',
      'COMPONENT.attrs.FootprintName carries the KiCad footprint name and paired footprint uuid in JSON string form',
      JSON.stringify(comp.body.attrs.FootprintName));
    const symAttr = pageDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Symbol' && r.body.parentId === comp.head.id);
    const devAttr = pageDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Device' && r.body.parentId === comp.head.id);
    assert(symAttr && symAttr.body.value === symDoc.head.body.uuid, 'COMPONENT Symbol ATTR references the SYMBOL doc uuid');
    assert(devAttr && devAttr.body.value === devName.uuid, 'COMPONENT Device ATTR references the DEVICE doc uuid');
    assert(!(comp.body.id), 'COMPONENT body carries no duplicate id field');
    assert(convSch.some(r => r.type === 'ATTR' && r.body.key === 'Designator' && r.body.value === 'R1')
        && convSch.some(r => r.type === 'ATTR' && r.body.key === 'Name' && r.body.value === '10k'),
      'convert-kicad emits Designator/Name ATTRs linked to the component');
    const frameComp = pageDoc.records.find(r => r.type === 'COMPONENT' && r.body.zIndex === null);
    const pageAttrs = pageDoc.records.filter(r => r.type === 'ATTR');
    const wireGroupIds = new Set(pageDoc.records.filter(r => r.type === 'WIRE' || r.type === 'BUS').map(r => r.head.id));
    const compIds = new Set(pageDoc.records.filter(r => r.type === 'COMPONENT').map(r => r.head.id));
    assert(pageAttrs.every(r => compIds.has(r.body.parentId)
        || (r.body.key === 'NET' && wireGroupIds.has(r.body.parentId))),
      'page ATTRs belong to a COMPONENT (or a NET attr to its WIRE/BUS group)');
    const netAttr = pageDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'NET');
    assert(!!netAttr && netAttr.body.value === 'NET1'
      && pageDoc.records.some(r => (r.type === 'WIRE' || r.type === 'BUS') && r.head.id === netAttr.body.parentId),
      'local labels become a NET attr attached to the wire group (official form)');
    const wireRec = pageDoc.records.find(r => r.type === 'WIRE');
    assert(pageDoc.records.some(r => r.type === 'LINE' && r.body.lineGroup)
      && wireRec && pageDoc.records.some(r => r.type === 'LINE' && r.body.lineGroup === wireRec.head.id),
      'WIRE head.id equals the LINE children lineGroup (official grouping)');
    assert(pageDoc.records.some(r => r.type === 'LINE' && r.body.startY < 0), 'page items map into the frame area (y <= 0)');
    // symbol geometry: sch units, Y negated (KiCad lib Y-up → eprj3 records Y-down), identity pin rotation
    const pinDown = symDoc.records.filter(r => r.type === 'PIN');
    const pinAtTop = pinDown.find(p => Math.abs(p.body.y + kicadToSchUnit(3.81)) < 0.01);
    assert(!!pinAtTop && pinAtTop.body.rotation === 270 && Math.abs(pinAtTop.body.length - kicadToSchUnit(1.27)) < 0.01
      && pinAtTop.body.display === true,
      'PIN flips y into the Y-down record space, keeps rotation, carries display:true',
      JSON.stringify(pinDown.map(p => ({ y: p.body.y, rot: p.body.rotation }))));
    const pinTypeAttr = symDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Pin Type');
    assert(!!pinTypeAttr && pinTypeAttr.body.value === 'Undefined' && pinTypeAttr.body.x === null,
      'Pin Type ATTR carries the electric type with null position (official shape)');
    const symArc = symDoc.records.find(r => r.type === 'ARC');
    assert(!!symArc && Math.abs(symArc.body.referX) < 0.01
      && Math.abs(symArc.body.referY + kicadToSchUnit(3.048)) < 0.01,
      'symbol arc refer is the KiCad mid point, not the circumcenter',
      symArc && JSON.stringify({ referX: symArc.body.referX, referY: symArc.body.referY }));
    const symZeroStroke = symDoc.records.find(r => r.type === 'POLY' && r.body.strokeWidth === null);
    assert(!!symZeroStroke, 'KiCad stroke width 0 maps to the client default (null strokeWidth)');
    const compAttr = pageDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Designator' && r.body.parentId === comp.head.id);
    assert(compAttr && Math.abs(compAttr.body.y - (kicadToSchUnit(48) - 825)) < 0.01
      && Math.abs(compAttr.body.x - kicadToSchUnit(30)) < 0.01,
      'Designator ATTR sits at the KiCad property position on the shifted page frame');
    const nameAttr = pageDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Name' && r.body.parentId === comp.head.id);
    assert(nameAttr && Math.abs(nameAttr.body.y - (kicadToSchUnit(52) - 825)) < 0.01,
      'Name ATTR sits at the KiCad Value property position');
    assert(!!compAttr && compAttr.body.rotation === 90 && Math.abs(compAttr.body.fontSize - 9.6) < 0.01
      && compAttr.body.align === 'LEFT_BOTTOM' && compAttr.body.valueVisible === true
      && compAttr.body.fontWeight === true,
      'Designator ATTR keeps KiCad text angle/justify/bold and scales 1.524mm to 9.6 units',
      JSON.stringify(compAttr && compAttr.body));
    assert(!!nameAttr && nameAttr.body.valueVisible === false && nameAttr.body.align === 'RIGHT_MIDDLE'
      && nameAttr.body.fontSize === null,
      'Name ATTR mirrors KiCad visibility/justification; default 50mil maps to the EDA default',
      JSON.stringify(nameAttr && nameAttr.body));

    // ---- pcb side ----
    const convPcb = readRecords(path.join(dst, 'pcb', 'PCB1.epcb2'));
    const pcbDocs = docSegments(convPcb);
    const pcbDoc = pcbDocs[pcbDocs.length - 1];
    assert(pcbDoc.head.body.docType === 'PCB' && pcbDoc.head.body.uuid === pcbEntry.uuid,
      'PCB DOCHEAD uuid equals the index pcb uuid');
    const pcbMeta = pcbDoc.records.find(r => r.type === 'META');
    assert(pcbMeta && pcbMeta.body.title === 'PCB1' && pcbMeta.body.board === boards[0].uuid && pcbMeta.body.parent === '',
      'PCB META links title/board/parent per the official format');
    const layers = pcbDoc.records.filter(r => r.type === 'LAYER');
    assert(layers.length === 60, 'PCB doc defines the official 60-layer stack', `layers=${layers.length}`);
    assert(layers.every(r => r.body.layerId !== undefined), 'LAYER payloads carry layerId');
    const outline = pcbDoc.records.find(r => r.type === 'POLY' && r.body.polyType === 'BOARD_OUTLINE');
    assert(outline && outline.body.layerId === 11, 'Edge.Cuts becomes a BOARD_OUTLINE POLY on layer 11');
    const track = pcbDoc.records.find(r => r.type === 'LINE');
    assert(track && track.body.layerId === 2 && track.body.netName === 'GND', 'B.Cu segments become LINE tracks on layerId 2 with net name');
    assert(track && Math.abs(track.body.width - kicadToEprj3(0.25)) < 0.01, 'track keeps the KiCad wire width');
    assert(!pcbDoc.records.some(r => r.type === 'FILL'), 'tracks are not emitted as FILL fill regions');

    const fpDocs = pcbDocs.filter(d => d.head.body.docType === 'FOOTPRINT');
    const pcbDevDocs = pcbDocs.filter(d => d.head.body.docType === 'DEVICE');
    assert(fpDocs.length === 2 && pcbDevDocs.length === 2, '.epcb2 embeds FOOTPRINT and DEVICE docs');
    assert(convPcb.some(r => r.type === 'PAD' && r.body.num === '1'), 'footprint doc contains pads');
    const fpDoc = fpDocs[0];
    assert(!!fpDoc && !fpDoc.records.some(r => r.type === 'ARC'),
      'FOOTPRINT doc emits no standalone ARC record (client drops components after it, issue #4)');
    const fpArcPoly = fpDoc && fpDoc.records.find(r => r.type === 'POLY' && Array.isArray(r.body.path) && r.body.path.includes('ARC'));
    assert(!!fpArcPoly && fpArcPoly.body.path[2] === 'ARC' && fpArcPoly.body.layerId === 3
      && Math.abs(fpArcPoly.body.path[3]) > 0 && Math.abs(fpArcPoly.body.path[3]) < 360,
      'fp_arc becomes a POLY with an ARC path and a valid sweep angle', fpArcPoly && JSON.stringify(fpArcPoly.body.path));

    // A footprint on B.Cu is stored top-canonical (layers swapped + local Y
    // mirrored); the client mirrors it back when placing the bottom COMPONENT.
    // Without this every bottom SMD pad lands on F.Cu and asymmetric pad
    // positions are permuted (pad 14 ↔ 47), producing airwires.
    const backFpDoc = fpDocs.find(d => {
      const m = d.records.find(r => r.type === 'META');
      return m && m.body.title === 'C_BACK';
    });
    const backPads = backFpDoc ? backFpDoc.records.filter(r => r.type === 'PAD') : [];
    const bp14 = backPads.find(p => p.body.num === '14');
    const bp47 = backPads.find(p => p.body.num === '47');
    assert(backPads.length === 2 && backPads.every(p => p.body.layerId === 1),
      'bottom footprint pads are stored on the top layer (client mirrors them)',
      JSON.stringify(backPads.map(p => p.body.layerId)));
    assert(bp14 && Math.abs(bp14.body.centerY - kicadToEprj3(4.1625)) < 0.01
      && bp47 && Math.abs(bp47.body.centerY + kicadToEprj3(4.1625)) < 0.01,
      'bottom footprint pad geometry is mirrored across the local Y axis',
      JSON.stringify({ y14: bp14 && bp14.body.centerY, y47: bp47 && bp47.body.centerY }));
    const backSilk = backFpDoc && backFpDoc.records.find(r => r.type === 'POLY' && r.body.layerId !== 13);
    assert(!!backSilk && backSilk.body.layerId === 3,
      'bottom footprint silkscreen is stored on the top silk layer');
    const backComp = pcbDoc.records.find(r => r.type === 'COMPONENT' && r.body.layerId === 2);
    assert(!!backComp, 'bottom footprint placement references the bottom copper layer');
    const pcbComp = pcbDoc.records.find(r => r.type === 'COMPONENT');
    assert(pcbComp && pcbComp.body.layerId === 1, 'PCB COMPONENT placements reference a copper layer');
    assert(pcbComp && pcbComp.body.angle === 90,
      'a footprint rotated 90° keeps a 90° component angle (both formats are CCW on screen)',
      pcbComp && pcbComp.body.angle);
    const fpPad = fpDoc && fpDoc.records.find(r => r.type === 'PAD' && r.body.num === '1');
    assert(!!fpPad && fpPad.body.padAngle === 0,
      'pad angle is stored relative to the footprint (no double rotation)',
      fpPad && JSON.stringify({ padAngle: fpPad.body.padAngle }));
    const fpCustomFill = fpDoc && fpDoc.records.find(r => r.type === 'FILL' && r.body.layerId === 1);
    assert(!!fpCustomFill && fpCustomFill.body.fillStyle === 'SOLID' && Array.isArray(fpCustomFill.body.path),
      'custom pad fill becomes a FILL on F.Cu');
    const fpCustomPad = fpDoc && fpDoc.records.find(r => r.type === 'PAD' && r.body.num === '2');
    assert(!!fpCustomPad && fpCustomPad.body.defaultPad.padType === 'ELLIPSE',
      'custom pad keeps a circular anchor PAD');
    const pcbDevName = pcbComp && JSON.parse(pcbComp.body.attrs.DeviceName);
    assert(pcbDevName && pcbDevName.uuid === pcbDevDocs[0].head.body.uuid, 'PCB COMPONENT DeviceName references the DEVICE doc');
    // Unified DEVICE doc linkage between schematic and PCB (same board, paired R1)
    const pcbDevAttr = pcbDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Device' && r.body.parentId === pcbComp.head.id);
    const pcbFpAttr = pcbDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Footprint' && r.body.parentId === pcbComp.head.id);
    const schFpAttr = pageDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Footprint' && r.body.parentId === comp.head.id);
    const pcbR1Dev = pcbDevDocs.find(d => d.head.body.uuid === pcbDevAttr.body.value);
    const pcbR1DevMeta = pcbR1Dev && pcbR1Dev.records.find(r => r.type === 'META');
    assert(!!devAttr && !!pcbDevAttr && devAttr.body.value === pcbDevAttr.body.value
      && devName.uuid === pcbDevName.uuid && devAttr.body.value === pcbDevName.uuid,
      'paired component shares one unified Device uuid on schematic and PCB',
      JSON.stringify({ schDev: devAttr && devAttr.body.value, pcbDev: pcbDevAttr && pcbDevAttr.body.value }));
    assert(!!compDevMeta && !!pcbR1DevMeta
      && JSON.stringify(compDevMeta.body) === JSON.stringify(pcbR1DevMeta.body)
      && compDevMeta.body.attributes.Symbol === symDoc.head.body.uuid
      && compDevMeta.body.attributes.Footprint === fpDoc.head.body.uuid
      && schFpAttr && schFpAttr.body.value === fpDoc.head.body.uuid
      && pcbFpAttr && pcbFpAttr.body.value === fpDoc.head.body.uuid,
      'unified DEVICE doc exists identically in .esch2 and .epcb2 with Symbol and Footprint uuids',
      JSON.stringify(compDevMeta && compDevMeta.body.attributes));
    const padNet = pcbDoc.records.find(r => r.type === 'PAD_NET');
    assert(padNet && padNet.head.id.includes(pcbComp.head.id) && padNet.head.id.includes('"1"') && padNet.body.padNet === 'GND',
      'PAD_NET links component pad to its net');
    assert(pcbDoc.records.some(r => r.type === 'NET' && r.head.id === JSON.stringify(['NET','GND'])), 'NET index record exists for used nets');
    const desig = pcbDoc.records.find(r => r.type === 'ATTR' && r.body.key === 'Designator');
    assert(desig && desig.body.value === 'R1' && desig.body.parentId === pcbComp.head.id, 'PCB Designator ATTR linked to COMPONENT');
    // The schematic netlist is what the client derives nets from and a pad only
    // matches through its net name, so every net referenced by a pad whose
    // component exists in the schematic must exist as a schematic NET. PCB-only
    // footprints (like C9 here, whose pad 47 is on VCC) are excluded.
    const schDesigs = new Set(pageDoc.records.filter(r => r.type === 'ATTR' && r.body.key === 'Designator').map(r => r.body.value));
    const pcbDesigByComp = new Map(pcbDoc.records.filter(r => r.type === 'ATTR' && r.body.key === 'Designator').map(r => [r.body.parentId, r.body.value]));
    const padNetNames = new Set(pcbDoc.records.filter(r => {
      if (r.type !== 'PAD_NET' || !r.body.padNet) return false;
      const cid = JSON.parse(r.head.id)[1];
      return schDesigs.has(pcbDesigByComp.get(cid));
    }).map(r => r.body.padNet));
    const schNetNames = new Set(pageDoc.records.filter(r => r.type === 'ATTR' && r.body.key === 'NET').map(r => r.body.value));
    assert(padNetNames.size > 0 && [...padNetNames].every(n => schNetNames.has(n)),
      'every PCB pad net name of a schematic component exists as a schematic NET (PCB-only excluded)',
      `pads=${[...padNetNames].join(',')} sch=${[...schNetNames].join(',')}`);

    // ---- schematic primitives (new coverage) ----
    const busEntry = pageDoc.records.find(r => r.type === 'BUSENTRY');
    assert(!!busEntry && busEntry.body.rotation % 90 === 0, 'bus_entry becomes a BUSENTRY with 90° rotation');
    assert(pageDoc.records.some(r => r.type === 'BUS'), 'bus becomes a BUS record');
    // Junction dots are not emitted: the wires are split there and grouped.
    assert(!pageDoc.records.some(r => r.type === 'CIRCLE' && r.body.fillStyle === 'SOLID'),
      'junction dots are not converted to CIRCLE records');
    assert(pageDoc.records.some(r => r.type === 'CIRCLE' && r.body.fillStyle !== 'SOLID'),
      'schematic circle shapes are still converted');
    const ncLines = pageDoc.records.filter(r => r.type === 'LINE' && r.body.strokeWidth === 1);
    assert(ncLines.length === 2 && ncLines[0].body.lineGroup && ncLines[0].body.lineGroup === ncLines[1].body.lineGroup,
      'no_connect becomes two LINE records sharing a group id');
    assert(pageDoc.records.some(r => r.type === 'ATTR' && r.body.key === 'Global Net Name' && r.body.value === 'GLOB'),
      'global_label becomes a global net flag (Global Net Name)');
    const txt = pageDoc.records.find(r => r.type === 'TEXT' && r.body.value === 'hello');
    assert(txt && Math.abs(txt.body.x - kicadToSchUnit(40)) < 0.01 && txt.body.y < 0 && txt.body.fontSize === 7.87,
      'text becomes a TEXT record in flipped 0.254 mm units (2 mm font = 7.87 units)');
    const pageRect = pageDoc.records.find(r => r.type === 'RECT' && Math.abs(r.body.dotX1 - kicadToSchUnit(50)) < 0.01);
    assert(!!pageRect, 'page rectangle becomes a RECT');
    const pageCircle = pageDoc.records.find(r => r.type === 'CIRCLE' && Math.abs(r.body.radius - kicadToSchUnit(2)) < 0.01);
    assert(!!pageCircle, 'page circle becomes a CIRCLE');
    const pageArc = pageDoc.records.find(r => r.type === 'ARC');
    assert(!!pageArc && Math.abs(pageArc.body.referX - kicadToSchUnit(72.5)) < 0.01
      && Math.abs(pageArc.body.referY - (kicadToSchUnit(12.5) - 825)) < 0.01,
      'page arc refer is the KiCad mid point (not the circumcenter)',
      pageArc && JSON.stringify({ referX: pageArc.body.referX, referY: pageArc.body.referY }));
    // Drawing sheet / title block: graphics are POLY (not WIRE), and the table
    // is anchored to the inner A4 border instead of hanging outside it.
    const framePolys = pageDoc.records.filter(r => r.type === 'POLY' && Array.isArray(r.body.points));
    assert(framePolys.length > 10, 'drawing sheet frame/table is emitted as POLY records', `polys=${framePolys.length}`);
    // Exact WIRE count: sample NET1 wire + global-label GLOB stub + R1's wire.
    // The drawing-sheet frame itself is POLY, not WIRE.
    assert(pageDoc.records.filter(r => r.type === 'WIRE').length === 3,
      'drawing sheet lines are POLY, not WIRE (exact 3 WIRE groups: NET1 wire + GLOB stub + R1 wire)',
      `wires=${pageDoc.records.filter(r => r.type === 'WIRE').length}`);
    const framePt = (x, y) => framePolys.some(r => r.body.points.some(p => Math.abs(p.x - x) < 0.01 && Math.abs(p.y - y) < 0.01));
    assert(framePt(kicadToSchUnit(297 - 12), flipYSch(210 - 12, 825)),
      'title block bottom-right sits on the inner A4 border');
    assert(!framePt(kicadToSchUnit(295), flipYSch(208, 825)),
      'title block is not drawn outside the frame');

    // ---- pcb primitives (new coverage) ----
    const via = pcbDoc.records.find(r => r.type === 'VIA');
    assert(via && Math.abs(via.body.viaDiameter - kicadToEprj3(0.8)) < 0.01 && Math.abs(via.body.holeDiameter - kicadToEprj3(0.4)) < 0.01,
      'via becomes a VIA with via/hole diameters');
    const arcTrack = pcbDoc.records.find(r => r.type === 'ARC' && r.body.layerId === 2);
    assert(!!arcTrack && arcTrack.body.netName === 'GND' && typeof arcTrack.body.angle === 'number',
      'track arc becomes an ARC record with a sweep angle');
    const grArc = pcbDoc.records.find(r => r.type === 'ARC' && r.body.layerId === 3);
    assert(!!grArc, 'gr_arc becomes an ARC on the silkscreen layer');
    const grCircle = pcbDoc.records.find(r => r.type === 'POLY' && Array.isArray(r.body.path[0]) && r.body.path[0][0] === 'CIRCLE');
    assert(!!grCircle && grCircle.body.layerId === 3, 'gr_circle becomes a POLY with a CIRCLE path');
    const grPoly = pcbDoc.records.find(r => r.type === 'POLY' && r.body.polyType === 'NORMAL' && !Array.isArray(r.body.path[0]));
    assert(!!grPoly && grPoly.body.layerId === 3, 'gr_poly becomes a closed NORMAL POLY');
    const grCurve = pcbDoc.records.find(r => r.type === 'POLY'
      && Math.abs(r.body.path[0] - kicadToEprj3(10)) < 0.01
      && Math.abs(r.body.path[1] + kicadToEprj3(20)) < 0.01);
    assert(!!grCurve && grCurve.body.layerId === 3 && grCurve.body.path[2] === 'L'
      && grCurve.body.path.filter(v => typeof v === 'string').every(v => v === 'L'),
      'gr_curve is flattened to an L-only POLY (no C token)', grCurve && JSON.stringify(grCurve.body.path).slice(0, 120));
    assert(!!grCurve && (grCurve.body.path.length - 1) / 2 >= 12,
      'gr_curve keeps enough samples for a smooth curve');
    assert(!pcbDoc.records.some(r => r.type === 'POLY' && Array.isArray(r.body.path) && r.body.path.includes('C')),
      'no POLY path uses the client-rejected C token');
    const str = pcbDoc.records.find(r => r.type === 'STRING' && r.body.text === 'board');
    assert(!!str && str.body.layerId === 3, 'gr_text becomes a STRING record');
    const dim = pcbDoc.records.find(r => r.type === 'DIMENSION');
    assert(dim && dim.body.dimensionType === 'LENGTH-CONSTRAINT' && dim.body.controlDot.length === 8, 'dimension becomes a LENGTH-CONSTRAINT DIMENSION');
    const pours = pcbDoc.records.filter(r => r.type === 'POUR');
    const pour = pours.find(r => r.body.name === 'zone1');
    const pour2 = pours.find(r => r.body.name === 'zone2');
    const poured = pcbDoc.records.find(r => r.type === 'POURED');
    assert(pour && pour.body.netName === 'VCC' && pour.body.layerId === 1 && pour.body.pourType.fineness === 8,
      'zone becomes a POUR on F.Cu with its net (default fineness 8)');
    assert(pour2 && pour2.body.netName === 'GND', 'zone (net "GND") keeps the name-string net');
    assert(poured && pour && poured.head.id === JSON.stringify(['POURED', pour.head.id]) && poured.body.pourFill.length >= 1,
      'filled_polygon becomes a POURED linked to the POUR');
    assert(pcbDoc.records.some(r => r.type === 'NET' && r.head.id === JSON.stringify(['NET','VCC'])), 'NET index record exists for zone net');

    // Multi-layer boards: the static layer table ships inner copper disabled;
    // the converter must enable every inner layer the KiCad stack declares,
    // otherwise their tracks/pours are dropped and pads show ratlines.
    const innerSch = `(kicad_pcb (version 20221018) (generator pcbnew)
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" power)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "GND")
  (segment (start 10 10) (end 20 10) (width 0.25) (layer "In1.Cu") (net 1))
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
)`;
    const innerDir = path.join(tmp, 'inner-pcb');
    fs.mkdirSync(innerDir, { recursive: true });
    fs.writeFileSync(path.join(innerDir, 'inner.kicad_pcb'), innerSch);
    const innerOut = path.join(tmp, 'inner-pcb-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', innerDir, innerOut, '--project-name', 'inner']);
    const innerDocs = docSegments(readRecords(path.join(innerOut, 'pcb', 'PCB1.epcb2')));
    const innerPcb = innerDocs[innerDocs.length - 1];
    const innerLayer = innerPcb.records.find(r => r.type === 'LAYER' && r.body.layerId === 15);
    const unusedInner = innerPcb.records.find(r => r.type === 'LAYER' && r.body.layerId === 16);
    const innerTrack = innerPcb.records.find(r => r.type === 'LINE' && r.body.layerId === 15);
    assert(!!innerLayer && innerLayer.body.use === true && innerLayer.body.show === true,
      'inner copper layers declared by the board are enabled (no dropped tracks)',
      JSON.stringify(innerLayer && innerLayer.body));
    assert(!!unusedInner && unusedInner.body.use === false,
      'inner layers not in the board stack stay disabled');
    assert(!!innerTrack && innerTrack.body.netName === 'GND',
      'In1.Cu track keeps layerId 15 and its net name');

    // ---- KiCad library dir → elibz2 package ----
    const libDir = path.join(tmp, 'libsrc');
    fs.mkdirSync(path.join(libDir, 'MY_FP.pretty'), { recursive: true });
    fs.writeFileSync(path.join(libDir, 'MY_LIB.kicad_sym'), kicadSymSample);
    fs.writeFileSync(path.join(libDir, 'MY_FP.pretty', 'R_0805.kicad_mod'), kicadFpSample);
    const elibzPath = path.join(tmp, 'MYLIB.elibz2');
    run([SCRIPTS + '/convert-kicad-lib.js', 'convert', libDir, elibzPath, '--name', 'MYLIB']);

    const { readZip } = require(path.join(SCRIPTS, 'lib', 'zip'));
    const zipEntries = readZip(fs.readFileSync(elibzPath));
    assert(zipEntries.some(e => e.name === 'device2.json'), 'elibz2 contains device2.json');
    const elibuEntry = zipEntries.find(e => e.name === 'MYLIB.elibu');
    assert(!!elibuEntry, 'elibz2 contains <name>.elibu');

    const device2 = JSON.parse(zipEntries.find(e => e.name === 'device2.json').data.toString('utf8'));
    const symUuids = Object.keys(device2.symbols);
    const fpUuids = Object.keys(device2.footprints);
    assert(symUuids.length === 1 && fpUuids.length === 1, 'device2 indexes one symbol and one footprint');
    assert(device2.symbols[symUuids[0]].docType === 2 && device2.footprints[fpUuids[0]].docType === 4,
      'index docTypes: symbol 2 / footprint 4');
    const devUuids = Object.keys(device2.devices);
    const dev = device2.devices[devUuids[0]];
    assert(dev && dev.attributes.Symbol === symUuids[0] && dev.attributes.Footprint === fpUuids[0],
      'device attributes link the symbol + footprint (via the KiCad Footprint property)');
    assert(dev && dev.attributes.Designator === 'R?', 'device Designator derives from the Reference property');

    const elibuFile = path.join(tmp, 'MYLIB.elibu');
    fs.writeFileSync(elibuFile, elibuEntry.data);
    const elibu = readRecords(elibuFile);
    const elibuDocs = docSegments(elibu);
    // each library doc is written as two segments (DOCHEAD+META, DOCHEAD+records);
    // merge segments that share the same doc uuid
    const elibuByUuid = {};
    for (const d of elibuDocs) {
      const u = d.head.body.uuid;
      if (!elibuByUuid[u]) elibuByUuid[u] = { head: d.head, records: [] };
      elibuByUuid[u].records.push(...d.records);
    }
    const libSymDoc = elibuByUuid[symUuids[0]];
    const libFpDoc = elibuByUuid[fpUuids[0]];
    assert(!!libSymDoc && libSymDoc.head.body.uuid === symUuids[0], 'elibu SYMBOL doc uuid matches the device2 index');
    assert(libSymDoc && libSymDoc.records.some(r => r.type === 'PIN'), 'library symbol doc contains PIN records');
    assert(libSymDoc && libSymDoc.records.some(r => r.type === 'META' && r.body.docType === 2), 'symbol META carries docType 2');
    assert(!!libFpDoc && libFpDoc.head.body.uuid === fpUuids[0], 'elibu FOOTPRINT doc uuid matches the device2 index');
    assert(libFpDoc && libFpDoc.records.filter(r => r.type === 'LAYER').length === 19, 'footprint doc defines the 19-layer table');
    assert(libFpDoc && libFpDoc.records.some(r => r.type === 'PAD' && r.body.num === '1'), 'footprint doc contains pads');
    assert(libFpDoc && !libFpDoc.records.some(r => r.type === 'PART'), 'library footprint docs carry no PART record');
    assert(libFpDoc && !libFpDoc.records.some(r => r.type === 'ARC'),
      'library FOOTPRINT docs emit no standalone ARC record (issue #4)');
    const libFpArc = libFpDoc && libFpDoc.records.find(r => r.type === 'POLY' && Array.isArray(r.body.path) && r.body.path.includes('ARC'));
    assert(!!libFpArc && libFpArc.body.path[2] === 'ARC' && Math.abs(libFpArc.body.path[3]) < 360,
      'library fp_arc becomes a POLY with an ARC path');

    // ---- PCB outline shapes (regressions: circular / polygonal boards) ----
    const roundrect = [
      '(gr_line (start 0 25) (end 0 5) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      '(gr_arc (start 0 5) (mid 1.4645 1.4645) (end 5 0) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      '(gr_line (start 5 0) (end 35 0) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      '(gr_arc (start 35 0) (mid 38.5355 1.4645) (end 40 5) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      '(gr_line (start 40 5) (end 40 25) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      '(gr_arc (start 40 25) (mid 38.5355 28.5355) (end 35 30) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      '(gr_line (start 35 30) (end 5 30) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      '(gr_arc (start 5 30) (mid 1.4645 28.5355) (end 0 25) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))'
    ].join('\n  ');
    const outlineCases = {
      rect: '(gr_rect (start 0 0) (end 40 30) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      poly: '(gr_poly (pts (xy 0 0) (xy 30 0) (xy 40 20) (xy 15 30) (xy 0 20)) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      circle: '(gr_circle (center 20 20) (end 35 20) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))',
      roundrect
    };
    for (const [name, shape] of Object.entries(outlineCases)) {
      const dir = path.join(tmp, 'outline-' + name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'board.kicad_pcb'),
        `(kicad_pcb (version 20221018) (generator pcbnew)\n  (net 0 "")\n  ${shape}\n)\n`);
      const out = path.join(tmp, 'outline-out-' + name);
      run([SCRIPTS + '/convert-kicad.js', 'convert', dir, out, '--project-name', 'board']);
      const outDocs = docSegments(readRecords(path.join(out, 'pcb', 'PCB1.epcb2')));
      const outDoc = outDocs[outDocs.length - 1];
      const outlines2 = outDoc.records.filter(r => r.type === 'POLY' && r.body.polyType === 'BOARD_OUTLINE');
      assert(outlines2.length === 1, `${name} board outline converts to one BOARD_OUTLINE`, `count=${outlines2.length}`);
      const p = outlines2[0] && outlines2[0].body.path;
      if (name === 'rect') {
        assert(Array.isArray(p) && p[0] === 'R', 'rect board outline uses the R descriptor');
      } else if (name === 'circle') {
        assert(Array.isArray(p) && Array.isArray(p[0]) && p[0][0] === 'CIRCLE',
          'circle board outline uses a nested CIRCLE path');
      } else {
        const tokens = Array.isArray(p) ? p.filter(v => typeof v === 'string') : [];
        const pts = Array.isArray(p) ? (p.length - 1) / 2 : 0;
        assert(Array.isArray(p) && p[2] === 'L' && tokens.every(t => t === 'L'),
          `${name} board outline is an L-only path`);
        assert(pts >= (name === 'roundrect' ? 40 : 4), `${name} board outline has enough points`, `points=${pts}`);
        if (name === 'roundrect') {
          const pp = [];
          for (let i = 0; i < p.length; i++) {
            if (typeof p[i] === 'number' && typeof p[i + 1] === 'number') { pp.push([p[i], p[i + 1]]); i++; }
          }
          const xs = pp.map(q => q[0]), ys = pp.map(q => q[1]);
          assert(Math.abs(Math.min(...xs)) < 0.1 && Math.abs(Math.max(...xs) - kicadToEprj3(40)) < 0.1
            && Math.abs(Math.min(...ys) + kicadToEprj3(30)) < 0.1 && Math.abs(Math.max(...ys)) < 0.1,
            'roundrect board outline keeps the 40x30 mm bbox');
          assert(Math.abs(pp[0][0] - pp[pp.length - 1][0]) < 0.01 && Math.abs(pp[0][1] - pp[pp.length - 1][1]) < 0.01,
            'roundrect board outline closes on itself');
        }
      }
    }

    // ---- hierarchical sheets → block symbols (EDA links by schematic name) ----
    const rootSch = `(kicad_sch (version 20230121) (generator eeschema)
  (paper "A4")
  (sheet (at 50 50) (size 30 20)
    (stroke (width 0) (type solid)) (fill (color 0 0 0 0))
    (property "Sheetname" "childSheet" (at 50 49 0))
    (property "Sheetfile" "child.kicad_sch" (at 50 71 0))
    (pin "A" input (at 50 55 180))
    (pin "B" output (at 50 60 180))
  )
)`;
    const childSch = `(kicad_sch (version 20230121) (generator eeschema)
  (paper "A4")
  (hierarchical_label "A" (shape input) (at 30 30 180) (effects (font (size 1.27 1.27))))
)`;
    const hierDir = path.join(tmp, 'hier');
    fs.mkdirSync(hierDir, { recursive: true });
    fs.writeFileSync(path.join(hierDir, 'rootCase.kicad_sch'), rootSch);
    fs.writeFileSync(path.join(hierDir, 'child.kicad_sch'), childSch);
    const hierOut = path.join(tmp, 'hier-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', hierDir, hierOut, '--project-name', 'rootCase']);
    const hierIndex = JSON.parse(fs.readFileSync(path.join(hierOut, 'rootCase.eprj3'), 'utf8'));
    const hierSchs = Object.values(hierIndex.profile.schematics);
    const rootEntry = hierSchs.find(s => s.name === 'rootCase');
    const childEntry = hierSchs.find(s => s.name === 'child');
    assert(rootEntry && childEntry, 'KiCad root + child sheets become separate EasyEDA schematics');
    assert(rootEntry && childEntry && rootEntry.board && rootEntry.board === childEntry.board,
      'both schematics hang under the same board');
    const blockEntries = Object.values(hierIndex.profile.blockSymbols || {});
    assert(blockEntries.length === 1 && blockEntries[0].title === 'child' && blockEntries[0].docType === 17,
      'the hierarchical rectangle registers a docType-17 block symbol named after the child schematic',
      JSON.stringify(blockEntries));
    const rootEsch = readRecords(path.join(hierOut, 'sch', 'rootCase', 'rootCase.esch2'));
    const rootDocs = docSegments(rootEsch);
    const rootPage = rootDocs[rootDocs.length - 1];
    const blockDoc = rootDocs.find(d => d.head.body.docType === 'SYMBOL'
      && (d.records.find(r => r.type === 'META') || {}).body?.docType === 17);
    assert(!!blockDoc && blockDoc.head.body.uuid === blockEntries[0].uuid,
      'the root page embeds the block symbol document');
    const blockPins = blockDoc ? blockDoc.records.filter(r => r.type === 'PIN') : [];
    assert(blockPins.length === 2, 'block symbol carries one pin per KiCad sheet pin', `pins=${blockPins.length}`);
    const pinNames = blockDoc ? blockDoc.records.filter(r => r.type === 'ATTR' && r.body.key === 'Pin Name').map(r => r.body.value) : [];
    assert(pinNames.includes('A') && pinNames.includes('B'), 'block symbol pins keep the sheet pin names', pinNames.join(','));
    const blockRect = blockDoc && blockDoc.records.find(r => r.type === 'RECT');
    assert(!!blockRect && Math.abs(Math.abs(blockRect.body.dotX2 - blockRect.body.dotX1) - kicadToSchUnit(30)) < 0.01,
      'block symbol rectangle matches the KiCad sheet size');
    const blockComp = rootPage.records.find(r => r.type === 'COMPONENT'
      && rootPage.records.some(a => a.type === 'ATTR' && a.body.parentId === r.head.id
        && a.body.key === 'Symbol' && a.body.value === blockEntries[0].uuid));
    assert(!!blockComp, 'the block symbol is placed as a COMPONENT on the parent page');
    const blockPart = blockDoc && blockDoc.records.find(r => r.type === 'PART');
    assert(!!blockComp && /^[0-9a-f]{16}$/.test(blockComp.body.partId)
      && !!blockPart && blockPart.head.id === blockComp.body.partId,
      'block symbol PART id is a full 16-hex id shared by doc and component',
      blockComp && blockComp.body.partId);
    const blockAttrs = rootPage.records.filter(r => r.type === 'ATTR' && blockComp && r.body.parentId === blockComp.head.id);
    const attrVal = k => (blockAttrs.find(a => a.body.key === k) || {}).body?.value;
    assert(attrVal('Symbol') === blockEntries[0].uuid && attrVal('Name') === 'child',
      'block symbol COMPONENT links Symbol/Name to the block document');
    assert(attrVal('Sheetname') === 'childSheet' && attrVal('Sheetfile') === 'child.kicad_sch',
      'block symbol keeps the KiCad Sheetname/Sheetfile metadata');
    // A sheet file placed twice must be instantiated twice: each instance has
    // its own designators (instances/path) and its own block symbol.
    const reuseRoot = `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (uuid "root-uuid")
  (sheet (at 50 50) (size 30 20)
    (uuid "sheet-a")
    (property "Sheetname" "A" (at 50 49 0))
    (property "Sheetfile" "reused.kicad_sch" (at 50 71 0)))
  (sheet (at 100 50) (size 30 20)
    (uuid "sheet-b")
    (property "Sheetname" "B" (at 100 49 0))
    (property "Sheetfile" "reused.kicad_sch" (at 100 71 0)))
)`;
    const reuseChild = `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (uuid "child-uuid")
  (lib_symbols
    (symbol "rlib:R" (property "Reference" "R")
      (symbol "R_1_1"
        (pin passive line (at -2 0 0) (length 1) (name "~") (number "1"))
        (pin passive line (at 2 0 0) (length 1) (name "~") (number "2")))))
  (symbol (lib_id "rlib:R") (at 20 20 0) (unit 1)
    (property "Reference" "R?") (property "Value" "1k")
    (instances (project "reuse"
      (path "/root-uuid/sheet-a" (reference "R1") (unit 1))
      (path "/root-uuid/sheet-b" (reference "R2") (unit 1)))))
)`;
    const reuseDir = path.join(tmp, 'reuse');
    fs.mkdirSync(reuseDir, { recursive: true });
    fs.writeFileSync(path.join(reuseDir, 'reuseRoot.kicad_sch'), reuseRoot);
    fs.writeFileSync(path.join(reuseDir, 'reused.kicad_sch'), reuseChild);
    const reuseOut = path.join(tmp, 'reuse-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', reuseDir, reuseOut, '--project-name', 'reuseRoot']);
    const reuseNames = Object.values(JSON.parse(fs.readFileSync(path.join(reuseOut, 'reuseRoot.eprj3'), 'utf8'))
      .profile.schematics).map(s => s.name);
    assert(reuseNames.includes('reused') && !reuseNames.includes('reused_2'),
      'a reused sheet file stays one CBB schematic (instances expand in EDA)', reuseNames.join(','));
    const desigOf = name => docSegments(readRecords(path.join(reuseOut, 'sch', name, name + '.esch2')))
      .pop().records.filter(r => r.type === 'ATTR' && r.body.key === 'Designator').map(r => r.body.value);
    assert(desigOf('reused').join(',') === 'R1',
      'the shared CBB page carries the first instance designator (EDA suffixes $CBBn)',
      desigOf('reused').join(','));
    const reuseRootPage = docSegments(readRecords(path.join(reuseOut, 'sch', 'reuseRoot', 'reuseRoot.esch2'))).pop();
    const cbbComps = reuseRootPage.records.filter(r => r.type === 'COMPONENT'
      && reuseRootPage.records.some(a => a.type === 'ATTR' && a.body.parentId === r.head.id
        && a.body.key === 'Designator' && /^CBB\d+$/.test(String(a.body.value))));
    const cbbAttrsOf = id => reuseRootPage.records.filter(r => r.type === 'ATTR' && r.body.parentId === id);
    const cbbSymOf = id => (cbbAttrsOf(id).find(a => a.body.key === 'Symbol') || {}).body?.value;
    assert(cbbComps.length === 2 && cbbSymOf(cbbComps[0].head.id) === cbbSymOf(cbbComps[1].head.id),
      'both sheet placements reference the same CBB block symbol', String(cbbComps.length));
    const reuseEcfg = path.join(reuseOut, 'sch', 'reused', 'reused.ecfg');
    assert(fs.existsSync(reuseEcfg) && fs.readFileSync(reuseEcfg, 'utf8').trim() === '',
      'a CBB child .ecfg is left empty for the client to rebuild');
    // KiCad <=6 stores designators in a root-level (symbol_instances) table.
    const legacySch = `(kicad_sch (version 20220404) (generator eeschema)
  (uuid "legacy-root")
  (lib_symbols
    (symbol "l:R" (property "Reference" "R")
      (symbol "R_1_1"
        (pin passive line (at -2 0 0) (length 1) (name "~") (number "1"))
        (pin passive line (at 2 0 180) (length 1) (name "~") (number "2")))))
  (symbol (lib_id "l:R") (at 20 20 0) (unit 1)
    (property "Reference" "R?") (property "Value" "10k")
    (uuid "sym-uuid"))
  (symbol_instances
    (path "/sym-uuid" (reference "R7") (unit 1) (value "10k") (footprint "")))
)`;
    const legacyDir = path.join(tmp, 'legacy-inst');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'legacy.kicad_sch'), legacySch);
    const legacyOut = path.join(tmp, 'legacy-inst-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', legacyDir, legacyOut, '--project-name', 'legacy']);
    const legacyPage = docSegments(readRecords(path.join(legacyOut, 'sch', 'legacy', 'legacy.esch2'))).pop();
    const legacyDsg = legacyPage.records.filter(r => r.type === 'ATTR' && r.body.key === 'Designator')
      .map(r => r.body.value);
    assert(legacyDsg.join(',') === 'R7',
      'legacy (symbol_instances) reference is used as the designator', legacyDsg.join(','));
    const childEsch = readRecords(path.join(hierOut, 'sch', 'child', 'child.esch2'));
    const childDocs = docSegments(childEsch);
    const childPage = childDocs[childDocs.length - 1];
    const netportDoc = childDocs.find(d => d.head.body.docType === 'SYMBOL'
      && (d.records.find(r => r.type === 'META') || {}).body?.docType === 19);
    assert(!!netportDoc && /^Netport-/.test(netportDoc.records.find(r => r.type === 'META').body.title),
      'hierarchical_label becomes a built-in net port symbol');
    const netportComp = childPage.records.find(r => r.type === 'COMPONENT'
      && childPage.records.some(a => a.type === 'ATTR' && a.body.parentId === r.head.id
        && a.body.key === 'Symbol' && a.body.value === netportDoc.head.body.uuid));
    const netportAttrs = netportComp ? childPage.records.filter(r => r.type === 'ATTR' && r.body.parentId === netportComp.head.id) : [];
    const nattr = k => (netportAttrs.find(a => a.body.key === k) || {}).body?.value;
    assert(!!netportComp && nattr('Symbol') === netportDoc.head.body.uuid && nattr('Name') === 'A',
      'net port component links Symbol/Name to the child net');
    // Multi-unit symbols must share one SYMBOL document with one PART per unit;
    // separate documents per unit made the netlist drop the device.
    const multiSch = `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols
    (symbol "mlib:U4" (property "Reference" "U")
      (symbol "U4_1_1" (pin input line (at -2 0 0) (length 1) (name "A") (number "1")))
      (symbol "U4_1_2" (pin input line (at -2 0 0) (length 1) (name "A") (number "1")))
      (symbol "U4_2_1" (pin output line (at 2 0 0) (length 1) (name "Y") (number "2")))
    )
  )
  (symbol (lib_id "mlib:U4") (at 20 20 0) (unit 1) (property "Reference" "U1") (property "Value" "74LS125"))
  (symbol (lib_id "mlib:U4") (at 40 20 0) (unit 2) (property "Reference" "U1") (property "Value" "74LS125"))
)`;
    const multiDir = path.join(tmp, 'multi');
    fs.mkdirSync(multiDir, { recursive: true });
    fs.writeFileSync(path.join(multiDir, 'multi.kicad_sch'), multiSch);
    const multiOut = path.join(tmp, 'multi-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', multiDir, multiOut, '--project-name', 'multi']);
    const multiDocs = docSegments(readRecords(path.join(multiOut, 'sch', 'multi', 'multi.esch2')));
    const symDocMeta = d => (d.records.find(r => r.type === 'META') || {}).body || {};
    const multiSymDocs = multiDocs.filter(d => d.head.body.docType === 'SYMBOL' && symDocMeta(d).docType === 2);
    const multiParts = multiSymDocs[0] ? multiSymDocs[0].records.filter(r => r.type === 'PART') : [];
    assert(multiSymDocs.length === 1 && multiParts.length === 2,
      'multi-unit symbol produces one SYMBOL doc with a PART per used unit',
      `docs=${multiSymDocs.length} parts=${multiParts.length}`);
    const multiPage = multiDocs[multiDocs.length - 1];
    const multiCompPartIds = multiPage.records.filter(r => r.type === 'COMPONENT').map(r => r.body.partId);
    assert(multiCompPartIds.includes('mlib:U4.1') && multiCompPartIds.includes('mlib:U4.2'),
      'each unit component points at its own PART id', multiCompPartIds.join(','));
    const multiDevices = multiDocs.filter(d => d.head.body.docType === 'DEVICE' && symDocMeta(d).title === 'mlib:U4');
    assert(multiDevices.length === 1, 'units share one DEVICE document', `devices=${multiDevices.length}`);
    const stylePins = multiSymDocs[0] ? multiSymDocs[0].records.filter(r => r.type === 'PIN').length : 0;
    assert(stylePins === 2, 'De Morgan style-2 pins are not duplicated into the doc', `pins=${stylePins}`);

    // KiCad 10 suffixes embedded symbols (BASE_1) while instances keep the base
    // lib_id; without a base-name fallback the symbol loses all pins.
    const suffixSch = `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols
    (symbol "DIODE_1" (property "Reference" "D") (property "Value" "DIODE")
      (symbol "DIODE_1_1_1"
        (pin passive line (at -2 0 0) (length 1) (name "K") (number "1"))
        (pin passive line (at 2 0 180) (length 1) (name "A") (number "2")))
    )
  )
  (symbol (lib_id "Sim:DIODE") (at 20 20 0) (unit 1)
    (property "Reference" "D1") (property "Value" "STPSC5H12D"))
)`;
    const suffixDir = path.join(tmp, 'suffix-sym');
    fs.mkdirSync(suffixDir, { recursive: true });
    fs.writeFileSync(path.join(suffixDir, 'suffix.kicad_sch'), suffixSch);
    const suffixOut = path.join(tmp, 'suffix-sym-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', suffixDir, suffixOut, '--project-name', 'suffix']);
    const suffixDocs = docSegments(readRecords(path.join(suffixOut, 'sch', 'suffix', 'suffix.esch2')));
    const suffixPins = suffixDocs.reduce((n, d) => n + d.records.filter(r => r.type === 'PIN').length, 0);
    assert(suffixPins === 2,
      'instances resolve embedded symbols disambiguated as BASE_<n>', `pins=${suffixPins}`);

    // Wires that share an endpoint (or meet at a KiCad junction) form ONE
    // EasyEDA WIRE group: separate groups would read as isolated nets.
    const wireSch = `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (wire (pts (xy 10 10) (xy 20 10)))
  (wire (pts (xy 20 10) (xy 20 20)))
  (wire (pts (xy 15 10) (xy 15 20)))
  (junction (at 15 10))
)`;
    const wireDir = path.join(tmp, 'wires');
    fs.mkdirSync(wireDir, { recursive: true });
    fs.writeFileSync(path.join(wireDir, 'wires.kicad_sch'), wireSch);
    const wireOut = path.join(tmp, 'wires-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', wireDir, wireOut, '--project-name', 'wires']);
    const wirePage = docSegments(readRecords(path.join(wireOut, 'sch', 'wires', 'wires.esch2'))).pop();
    const wireGroups = wirePage.records.filter(r => r.type === 'WIRE');
    const wireLines = wirePage.records.filter(r => r.type === 'LINE' && r.body.lineGroup);
    assert(wireGroups.length === 1,
      'connected wires are emitted as one WIRE group (shared endpoints + junction)',
      `groups=${wireGroups.length}`);
    assert(wireLines.length === 4 && wireLines.every(l => l.body.lineGroup === wireGroups[0].head.id),
      'junction splits the through wire and all segments share the WIRE group id',
      `lines=${wireLines.length}`);

    // Embedded docs must not collide across pages (CLI refuses to open then).
    const frameUuids = [rootEsch, childEsch].map(rs => {
      const ds = docSegments(rs);
      const f = ds.find(d => d.head.body.docType === 'SYMBOL'
        && (d.records.find(r => r.type === 'META') || {}).body?.docType === 20);
      return f && f.head.body.uuid;
    });
    assert(frameUuids[0] && frameUuids[1] && frameUuids[0] !== frameUuids[1],
      'each page embeds its own frame document uuid (no duplicate documents across pages)');


    // KiCad marks power symbols with a bare (power) node; the lib_id does NOT
    // have to start with "power:" (project-local symbols such as
    // custom_pads_schlib:GND). They must become EasyEDA power flags
    // (MAGIC_PART_ID, docType 18, DeviceName null), not regular devices.
    const powerSch = `(kicad_sch (version 20230121) (generator eeschema)
  (lib_symbols
    (symbol "custom_pads_schlib:GND" (power) (pin_names (offset 0))
      (property "Reference" "#PWR" (at 0 -6.35 0))
      (property "Value" "GND" (at 0 -3.81 0))
      (property "Footprint" "" (at 0 0 0))
      (symbol "GND_0_1"
        (polyline (pts (xy 0 0) (xy 0 -1.27)) (stroke (width 0) (type default)) (fill (type none)))
      )
      (symbol "GND_1_1"
        (pin power_in line (at 0 0 270) (length 0) (name "GND") (number "1"))
      )
    )
    (symbol "power:PWR_FLAG" (power) (pin_numbers hide)
      (property "Reference" "#FLG" (at 0 6.35 0))
      (property "Value" "PWR_FLAG" (at 0 3.81 0))
      (symbol "PWR_FLAG_0_1"
        (polyline (pts (xy 0 0) (xy 0 1.27)) (stroke (width 0) (type default)) (fill (type none)))
      )
      (symbol "PWR_FLAG_1_1"
        (pin power_out line (at 0 0 90) (length 0) (name "~") (number "1"))
      )
    )
  )
  (symbol (lib_id "custom_pads_schlib:GND") (at 50 60 0) (unit 1)
    (property "Reference" "#PWR01" (at 50 66 0))
    (property "Value" "GND" (at 50 63 0))
    (property "Footprint" "" (at 50 60 0))
  )
  (symbol (lib_id "power:PWR_FLAG") (at 50 60 0) (unit 1)
    (property "Reference" "#FLG01" (at 50 55 0))
    (property "Value" "PWR_FLAG" (at 50 57 0))
    (property "Footprint" "" (at 50 60 0))
  )
)`;
    const powerDir = path.join(tmp, 'power-sym');
    fs.mkdirSync(powerDir, { recursive: true });
    fs.writeFileSync(path.join(powerDir, 'power.kicad_sch'), powerSch);
    const powerOut = path.join(tmp, 'power-sym-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', powerDir, powerOut, '--project-name', 'power']);
    const { parse: parseSex, nodeSymbol } = require(path.join(SCRIPTS, 'lib', 'kicad'));
    const powerLib = parseSex(powerSch).slice(1).find(n => Array.isArray(n) && n[0].v === 'lib_symbols');
    const gndSymNode = powerLib.slice(1).find(n => Array.isArray(n) && n[0].v === 'symbol');
    assert(nodeSymbol(gndSymNode).isPower === true,
      'KiCad parser flags (power) symbols even without the power: lib_id prefix');
    const powerEsch = readRecords(path.join(powerOut, 'sch', 'power', 'power.esch2'));
    const powerDocs = docSegments(powerEsch);
    const powerPage = powerDocs[powerDocs.length - 1];
    const powerSymDoc = powerDocs.find(d => d.head.body.docType === 'SYMBOL'
      && (d.records.find(r => r.type === 'META') || {}).body?.docType === 18);
    const powerPart = powerSymDoc && powerSymDoc.records.find(r => r.type === 'PART');
    assert(!!powerSymDoc && !!powerPart && powerPart.head.id === 'pid8a0e77bacb214e',
      'project-library power symbol embeds a docType-18 SYMBOL doc with the built-in power partId',
      JSON.stringify(powerPart && powerPart.head.id));
    const powerPin = powerSymDoc && powerSymDoc.records.find(r => r.type === 'PIN');
    assert(!!powerPin && powerPin.body.length === 0,
      'power symbols keep KiCad pin length 0 (no synthetic pin line through the GND glyph)',
      JSON.stringify(powerPin && powerPin.body.length));
    const powerComp = powerPage.records.find(r => r.type === 'COMPONENT' && r.body.partId === 'pid8a0e77bacb214e');
    assert(!!powerComp && powerComp.body.attrs.DeviceName === null
      && powerComp.body.attrs.FootprintName === null,
      'power symbol COMPONENT uses the power-flag attrs (DeviceName/FootprintName null)');
    const gnet = powerPage.records.find(r => r.type === 'ATTR' && r.body.key === 'Global Net Name'
      && powerComp && r.body.parentId === powerComp.head.id);
    assert(!!gnet && gnet.body.value === 'GND',
      'power symbol carries the Global Net Name ATTR',
      gnet && gnet.body.value);
    const powerComps = powerPage.records.filter(r => r.type === 'COMPONENT' && r.body.partId === 'pid8a0e77bacb214e'
      && r.body.zIndex !== null);
    assert(powerComps.length === 2,
      'PWR_FLAG keeps its KiCad glyph as a second marker component',
      `comps=${powerComps.length}`);
    // PWR_FLAG is ERC-only: it must become a non-electrical symbol (docType 21,
    // no PIN) and must not carry a net name that would merge flagged nets.
    const flagDoc = powerDocs.find(d => d.head && d.head.body
      && (d.records.find(r => r.type === 'META') || {}).body?.docType === 21);
    assert(!!flagDoc && (flagDoc.records.find(r => r.type === 'META') || {}).body.title === 'PWR_FLAG',
      'PWR_FLAG becomes a docType-21 non-electrical SYMBOL doc');
    assert(!!flagDoc && flagDoc.records.some(r => r.type === 'POLY')
      && !flagDoc.records.some(r => r.type === 'PIN'),
      'the non-electrical PWR_FLAG keeps the lib glyph and has no PIN');
    const flagUuid = flagDoc && flagDoc.head.body.uuid;
    const flagComp = powerComps.find(c => powerPage.records.some(a => a.type === 'ATTR'
      && a.body.parentId === c.head.id && a.body.key === 'Symbol' && a.body.value === flagUuid));
    const flagAttrs = flagComp
      ? powerPage.records.filter(a => a.type === 'ATTR' && a.body.parentId === flagComp.head.id) : [];
    assert(!!flagComp && flagAttrs.some(a => a.body.key === 'Name' && a.body.value === 'PWR_FLAG')
      && !flagAttrs.some(a => a.body.key === 'Global Net Name'),
      'PWR_FLAG component shows its value but has no net name (cannot short nets)');

    // Old project libraries often lost the (power) marker; a '#' reference
    // still marks a power symbol (hidden power pin = global net).
    const hashPowerSch = `(kicad_sch (version 20230121) (generator eeschema)
  (lib_symbols
    (symbol "oldlib:VPP"
      (property "Reference" "#PWR")
      (property "Value" "VPP")
      (property "Footprint" "")
      (symbol "VPP_1_1"
        (pin power_in line (at 0 0 90) (length 0) (name "VPP") (number "1"))))
  )
  (symbol (lib_id "oldlib:VPP") (at 30 30 0) (unit 1)
    (property "Reference" "#PWR05")
    (property "Value" "VPP")
    (property "Footprint" ""))
)`;
    const hashDir = path.join(tmp, 'hash-power');
    fs.mkdirSync(hashDir, { recursive: true });
    fs.writeFileSync(path.join(hashDir, 'hashpower.kicad_sch'), hashPowerSch);
    const hashOut = path.join(tmp, 'hash-power-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', hashDir, hashOut, '--project-name', 'hashpower']);
    const hashDocs = docSegments(readRecords(path.join(hashOut, 'sch', 'hashpower', 'hashpower.esch2')));
    const hashPage = hashDocs[hashDocs.length - 1];
    const hashPowerComp = hashPage.records.find(r => r.type === 'COMPONENT'
      && r.body.partId === 'pid8a0e77bacb214e' && r.body.zIndex !== null);
    const hashAttrs = hashPowerComp
      ? hashPage.records.filter(r => r.type === 'ATTR' && r.body.parentId === hashPowerComp.head.id) : [];
    assert(!!hashPowerComp && hashAttrs.some(a => a.body.key === 'Global Net Name' && a.body.value === 'VPP'),
      'a # reference without (power) still converts to a power flag (VPP)');

    // Invisible power pins (74HC04 pins 7/14) are global net connections in
    // KiCad; EasyEDA needs an explicit net flag at the pin.
    const hidSch = `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols
    (symbol "h:INV" (property "Reference" "U")
      (symbol "INV_1_1"
        (pin input line (at -5.08 0 0) (length 2.54) (name "A") (number "1"))
        (pin output line (at 5.08 0 180) (length 2.54) (name "Y") (number "2"))
        (pin power_in line (at 0 5.08 270) (length 0) hide (name "VCC") (number "14"))
        (pin power_in line (at 0 -5.08 90) (length 0) hide (name "GND") (number "7"))
      )
    )
  )
  (symbol (lib_id "h:INV") (at 40 40 0) (unit 1)
    (property "Reference" "U1") (property "Value" "74HC04"))
)`;
    const hidDir = path.join(tmp, 'hidden-pin');
    fs.mkdirSync(hidDir, { recursive: true });
    fs.writeFileSync(path.join(hidDir, 'hid.kicad_sch'), hidSch);
    const hidOut = path.join(tmp, 'hidden-pin-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', hidDir, hidOut, '--project-name', 'hid']);
    const hidPage = docSegments(readRecords(path.join(hidOut, 'sch', 'hid', 'hid.esch2'))).pop();
    const hidNames = hidPage.records.filter(r => r.type === 'ATTR' && r.body.key === 'Global Net Name').map(r => r.body.value);
    assert(hidNames.includes('VCC') && hidNames.includes('GND'),
      'hidden power_in pins get VCC/GND net flags', hidNames.join(','));
    // KiCad 10 writes pins hidden as "(hide yes)" instead of a bare "hide".
    const k10Sym = parseSex(`(symbol "H10" (symbol "H10_1_1"
      (pin passive line (at 0 0 0) (length 1) (name "A") (number "1"))
      (pin power_in line (at 0 0 0) (length 0) (hide yes) (name "GND") (number "2"))
      (pin output line (at 0 0 0) (length 1) (hide no) (name "Y") (number "3"))))`);
    const k10 = nodeSymbol(k10Sym, 1);
    assert(k10.pins.filter(p => p.hide).map(p => p.number).join(',') === '2',
      'KiCad 10 "(hide yes)" marks a pin hidden and "(hide no)" does not');
    // A hidden power pin that is wired does NOT get an implicit global net in
    // KiCad (the wire label wins); placing a net flag there split the net.
    const wiredSch = `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols
    (symbol "h:INV2" (property "Reference" "U")
      (symbol "INV2_1_1"
        (pin input line (at -5.08 0 0) (length 2.54) (name "A") (number "1"))
        (pin power_in line (at 0 5.08 270) (length 0) (hide yes) (name "VCC") (number "14"))
      )
    )
  )
  (wire (pts (xy 20 24.92) (xy 40 24.92)))
  (label "MYVCC" (at 20 24.92 0))
  (symbol (lib_id "h:INV2") (at 20 30 0) (unit 1)
    (property "Reference" "U1") (property "Value" "74HC04"))
)`;
    const wiredDir = path.join(tmp, 'wired-pin');
    fs.mkdirSync(wiredDir, { recursive: true });
    fs.writeFileSync(path.join(wiredDir, 'wired.kicad_sch'), wiredSch);
    const wiredOut = path.join(tmp, 'wired-pin-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', wiredDir, wiredOut, '--project-name', 'wired']);
    const wiredPage = docSegments(readRecords(path.join(wiredOut, 'sch', 'wired', 'wired.esch2'))).pop();
    const wiredFlags = wiredPage.records.filter(r => r.type === 'ATTR' && r.body.key === 'Global Net Name')
      .map(r => r.body.value);
    assert(!wiredFlags.includes('VCC'),
      'a wired hidden power pin keeps the wire net (no VCC net flag)', wiredFlags.join(','));
    assert(wiredPage.records.some(r => r.type === 'ATTR' && r.body.key === 'NET' && r.body.value === 'MYVCC'),
      'the label on that wire still names the net');
    // KiCad connects pins that touch; EasyEDA does not. A stub wire must be
    // emitted at the shared point (74LS125 output onto a resistor).
    const touchSch = `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols
    (symbol "t:R" (property "Reference" "R")
      (symbol "R_0_1"
        (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
        (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2")))))
  (symbol (lib_id "t:R") (at 20 20 0) (unit 1)
    (property "Reference" "R1") (property "Value" "10k"))
  (symbol (lib_id "t:R") (at 25.08 20 0) (unit 1)
    (property "Reference" "R2") (property "Value" "10k"))
)`;
    const touchDir = path.join(tmp, 'touch-pins');
    fs.mkdirSync(touchDir, { recursive: true });
    fs.writeFileSync(path.join(touchDir, 'touch.kicad_sch'), touchSch);
    const touchOut = path.join(tmp, 'touch-pins-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', touchDir, touchOut, '--project-name', 'touch']);
    const touchPage = docSegments(readRecords(path.join(touchOut, 'sch', 'touch', 'touch.esch2'))).pop();
    const touchX = 22.54 / 0.254, touchY = 20 / 0.254 - 825;
    const stub = touchPage.records.find(r => r.type === 'LINE'
      && Math.abs(r.body.startX - touchX) < 0.001 && Math.abs(r.body.startY - touchY) < 0.001
      && Math.abs(r.body.endY - (touchY + 5)) < 0.001);
    assert(!!stub, 'coincident component pins get a connecting stub wire', JSON.stringify(stub && stub.body));

    // ---- multiple KiCad projects in one source dir → one board each ----
    // A single directory (flat, or a parent of project folders) can hold several
    // independent KiCad projects. Each must get its own board with its own
    // schematic + pcb; putting them all on Board1 breaks DRC/netlist matching.
    const unitSch = ref => `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols (symbol "t:R" (property "Reference" "R")
    (symbol "R_0_1"
      (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
      (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2")))))
  (symbol (lib_id "t:R") (at 20 20 0) (unit 1)
    (property "Reference" "${ref}") (property "Value" "10k")))`;
    const unitPcb = ref => `(kicad_pcb (version 20221018) (generator pcbnew)
  (net 0 "") (net 1 "GND")
  (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 0)
    (property "Reference" "${ref}" (at 5 4 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "GND"))
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "GND"))))`;
    const lastDocRecs = records => { const docs = docSegments(records); return docs.length ? docs[docs.length - 1].records : []; };
    const lastDocMeta = records => lastDocRecs(records).find(r => r.type === 'META') || null;
    function assertUnitBoards(outDir, idxName, titles, desigByTitle) {
      const idx = JSON.parse(fs.readFileSync(path.join(outDir, idxName + '.eprj3'), 'utf8'));
      const bs = Object.values(idx.profile.boards);
      const schs = Object.values(idx.profile.schematics);
      const pcbs = Object.values(idx.profile.pcbs);
      assert(bs.length === titles.length, `${idxName}: ${titles.length} boards (one per project unit)`, `got=${bs.map(b => b.title).join(',')}`);
      assert(JSON.stringify(bs.map(b => b.title).sort()) === JSON.stringify([...titles].sort()),
        `${idxName}: board titles are the project basenames`, bs.map(b => b.title).join(','));
      for (const b of bs) {
        const bSch = schs.filter(s => s.board === b.uuid);
        const bPcb = pcbs.filter(p => p.board === b.uuid);
        assert(bSch.length === 1 && bPcb.length === 1,
          `${idxName}/${b.title}: exactly one schematic + one pcb on the board`, `sch=${bSch.length} pcb=${bPcb.length}`);
        if (bSch.length !== 1 || bPcb.length !== 1) continue;
        const ecfg = lastDocMeta(readRecords(path.join(outDir, 'sch', bSch[0].name, bSch[0].name + '.ecfg')));
        const pcbDoc = lastDocMeta(readRecords(path.join(outDir, 'pcb', bPcb[0].title + '.epcb2')));
        assert(!!ecfg && ecfg.body.board === b.uuid, `${idxName}/${b.title}: ecfg META.board points to the board`);
        assert(!!pcbDoc && pcbDoc.body.board === b.uuid, `${idxName}/${b.title}: epcb2 META.board points to the board`);
        const desig = lastDocRecs(readRecords(path.join(outDir, 'pcb', bPcb[0].title + '.epcb2')))
          .filter(r => r.type === 'ATTR' && r.body.key === 'Designator').map(r => r.body.value);
        const others = Object.entries(desigByTitle).filter(([t]) => t !== b.title).map(([, v]) => v);
        assert(desig.includes(desigByTitle[b.title]) && !desig.some(d => others.includes(d)),
          `${idxName}/${b.title}: its pcb belongs to the same project (${desigByTitle[b.title]})`, desig.join(','));
      }
    }
    // Single project keeps the historical Board1 title (top-level conversion above).
    assert(boards.length === 1 && boards[0].title === 'Board1',
      'single-project conversion keeps the historical Board1 board title', JSON.stringify(boards.map(b => b.title)));

    // Flat directory: alpha.* + beta.* pairs.
    const flatDir = path.join(tmp, 'multi-flat');
    fs.mkdirSync(flatDir, { recursive: true });
    fs.writeFileSync(path.join(flatDir, 'alpha.kicad_sch'), unitSch('R1'));
    fs.writeFileSync(path.join(flatDir, 'alpha.kicad_pcb'), unitPcb('R1'));
    fs.writeFileSync(path.join(flatDir, 'beta.kicad_sch'), unitSch('R2'));
    fs.writeFileSync(path.join(flatDir, 'beta.kicad_pcb'), unitPcb('R2'));
    const flatOut = path.join(tmp, 'multi-flat-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', flatDir, flatOut, '--project-name', 'multi']);
    assertUnitBoards(flatOut, 'multi', ['alpha', 'beta'], { alpha: 'R1', beta: 'R2' });

    // Parent directory: one project per first-level subfolder.
    const parentDir = path.join(tmp, 'multi-parent');
    for (const [sub, name, ref] of [['projA', 'alpha', 'R1'], ['projB', 'beta', 'R2']]) {
      const d = path.join(parentDir, sub);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, name + '.kicad_sch'), unitSch(ref));
      fs.writeFileSync(path.join(d, name + '.kicad_pcb'), unitPcb(ref));
    }
    const parentOut = path.join(tmp, 'multi-parent-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', parentDir, parentOut, '--project-name', 'parent']);
    assertUnitBoards(parentOut, 'parent', ['alpha', 'beta'], { alpha: 'R1', beta: 'R2' });

    // ---- PCB net backfill regressions ----
    // 1) KiCad 6/7 (fp_text reference "R1") + unlabeled wire Net-(...) with {slash}
    const k6Dir = path.join(tmp, 'kicad6-netbackfill');
    fs.mkdirSync(k6Dir, { recursive: true });
    fs.writeFileSync(path.join(k6Dir, 'k6.kicad_sch'), `(kicad_sch (version 20211123) (generator eeschema) (paper "A4")
  (lib_symbols (symbol "t:R" (property "Reference" "R")
    (symbol "R_0_1"
      (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
      (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2")))))
  (wire (pts (xy 17.46 20) (xy 10 20)))
  (wire (pts (xy 22.54 20) (xy 30 20)))
  (symbol (lib_id "t:R") (at 20 20 0) (unit 1)
    (property "Reference" "R1") (property "Value" "10k")))`);
    fs.writeFileSync(path.join(k6Dir, 'k6.kicad_pcb'), `(kicad_pcb (version 20211014) (generator pcbnew)
  (net 0 "") (net 1 "Net-(R1-Pad1)") (net 2 "Net-(J1-I2C{slash}SDA)")
  (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 0)
    (fp_text reference "R1" (at 0 -1.5 0) (layer "F.SilkS"))
    (fp_text value "10k" (at 0 1.5 0) (layer "F.Fab"))
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "Net-(R1-Pad1)"))
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "Net-(J1-I2C{slash}SDA)"))))`);
    const k6Out = path.join(tmp, 'kicad6-netbackfill-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', k6Dir, k6Out, '--project-name', 'k6']);
    const k6SchNets = new Set(lastDocRecs(readRecords(path.join(k6Out, 'sch', 'k6', 'k6.esch2')))
      .filter(r => r.type === 'ATTR' && r.body.key === 'NET').map(r => r.body.value));
    assert(k6SchNets.has('Net-(R1-Pad1)') && k6SchNets.has('Net-(J1-I2C/SDA)'),
      'KiCad 6/7 fp_text reference backfills unlabeled Net-(...) wires with {slash} decoded',
      [...k6SchNets].join(','));

    // 2) Mid-span wire crossing a pin without junction: warn only, do NOT merge nets
    const midDir = path.join(tmp, 'midspan-nomerge');
    fs.mkdirSync(midDir, { recursive: true });
    fs.writeFileSync(path.join(midDir, 'mid.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols (symbol "t:R" (property "Reference" "R")
    (symbol "R_0_1"
      (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
      (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2")))))
  (wire (pts (xy 10 20) (xy 30 20)))
  (wire (pts (xy 20 20) (xy 20 30)))
  (symbol (lib_id "t:R") (at 7.46 20 0) (unit 1) (property "Reference" "R1") (property "Value" "1k"))
  (symbol (lib_id "t:R") (at 32.54 20 0) (unit 1) (property "Reference" "R2") (property "Value" "1k"))
  (symbol (lib_id "t:R") (at 22.54 20 0) (unit 1) (property "Reference" "R3") (property "Value" "1k")))`);
    fs.writeFileSync(path.join(midDir, 'mid.kicad_pcb'), `(kicad_pcb (version 20221018) (generator pcbnew)
  (net 0 "") (net 1 "VCC") (net 2 "SIG_X")
  (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 0) (property "Reference" "R1")
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "VCC")))
  (footprint "R_0603" (layer "F.Cu") (at 10 5 0) (property "Reference" "R2")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "VCC")))
  (footprint "R_0603" (layer "F.Cu") (at 15 5 0) (property "Reference" "R3")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "SIG_X"))))`);
    const midOut = path.join(tmp, 'midspan-nomerge-out');
    const midRun = run([SCRIPTS + '/convert-kicad.js', 'convert', midDir, midOut, '--project-name', 'mid']);
    const midSchNets = new Set(lastDocRecs(readRecords(path.join(midOut, 'sch', 'mid', 'mid.esch2')))
      .filter(r => r.type === 'ATTR' && r.body.key === 'NET').map(r => r.body.value));
    assert(midSchNets.has('VCC') && midSchNets.has('SIG_X'),
      'mid-span wire crossing a pin does not merge separate nets into one', [...midSchNets].join(','));
    assert(/mid-span/i.test((midRun.stdout || '') + (midRun.stderr || '')),
      'mid-span pin contact emits a warning', (midRun.stderr || '').slice(0, 200));

    // 3) Root-page local label rename syncs same-named local labels, while Global Net Name stays intact
    const renDir = path.join(tmp, 'rename-sync');
    fs.mkdirSync(renDir, { recursive: true });
    fs.writeFileSync(path.join(renDir, 'ren.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols
    (symbol "t:R" (property "Reference" "R")
      (symbol "R_0_1"
        (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
        (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2"))))
    (symbol "power:GND" (power) (property "Reference" "#PWR") (property "Value" "GND")
      (symbol "GND_1_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1")))))
  (wire (pts (xy 17.46 20) (xy 10 20)))
  (label "SDA" (at 10 20 0))
  (wire (pts (xy 40 20) (xy 50 20)))
  (label "SDA" (at 40 20 0))
  (wire (pts (xy 22.54 20) (xy 30 20)))
  (global_label "GLOB_X" (at 30 20 0))
  (symbol (lib_id "t:R") (at 20 20 0) (unit 1) (property "Reference" "R1") (property "Value" "10k")))`);
    fs.writeFileSync(path.join(renDir, 'ren.kicad_pcb'), `(kicad_pcb (version 20221018) (generator pcbnew)
  (net 0 "") (net 1 "/SDA") (net 2 "OTHER_NET")
  (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 0) (property "Reference" "R1")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "/SDA"))
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "OTHER_NET"))))`);
    const renOut = path.join(tmp, 'rename-sync-out');
    const renRun = run([SCRIPTS + '/convert-kicad.js', 'convert', renDir, renOut, '--project-name', 'ren']);
    const renRecs = lastDocRecs(readRecords(path.join(renOut, 'sch', 'ren', 'ren.esch2')));
    const renNets = renRecs.filter(r => r.type === 'ATTR' && r.body.key === 'NET').map(r => r.body.value);
    assert(renNets.filter(v => v === '/SDA').length === 2 && !renNets.includes('SDA'),
      'root-page local label rename syncs all same-named local-label wires on the page', renNets.join(','));
    assert(renNets.includes('GLOB_X') && !renNets.includes('OTHER_NET'),
      'wire bound to Global Net Name is not renamed to a conflicting board net', renNets.join(','));
    assert(/Global Net Name/i.test((renRun.stdout || '') + (renRun.stderr || '')),
      'Global Net Name conflict with board net emits a warning', (renRun.stderr || '').slice(0, 200));

    // 4) Isolated unwired pin does NOT synthesize a stub wire (warns only); coincident pins DO get net name
    const isoDir = path.join(tmp, 'isolated-pin');
    fs.mkdirSync(isoDir, { recursive: true });
    fs.writeFileSync(path.join(isoDir, 'iso.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols (symbol "t:R" (property "Reference" "R")
    (symbol "R_0_1"
      (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
      (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2")))))
  (symbol (lib_id "t:R") (at 20 20 0) (unit 1) (property "Reference" "R1") (property "Value" "10k"))
  (symbol (lib_id "t:R") (at 25.08 20 0) (unit 1) (property "Reference" "R2") (property "Value" "10k")))`);
    fs.writeFileSync(path.join(isoDir, 'iso.kicad_pcb'), `(kicad_pcb (version 20221018) (generator pcbnew)
  (net 0 "") (net 1 "LONE_NET") (net 2 "ABUT_NET")
  (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 0) (property "Reference" "R1")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "LONE_NET"))
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "ABUT_NET")))
  (footprint "R_0603" (layer "F.Cu") (at 10 5 0) (property "Reference" "R2")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "ABUT_NET"))))`);
    const isoOut = path.join(tmp, 'isolated-pin-out');
    const isoRun = run([SCRIPTS + '/convert-kicad.js', 'convert', isoDir, isoOut, '--project-name', 'iso']);
    const isoRecs = lastDocRecs(readRecords(path.join(isoOut, 'sch', 'iso', 'iso.esch2')));
    const isoWires = isoRecs.filter(r => r.type === 'WIRE');
    const isoNets = isoRecs.filter(r => r.type === 'ATTR' && r.body.key === 'NET').map(r => r.body.value);
    assert(isoWires.length === 1 && isoNets.includes('ABUT_NET') && !isoNets.includes('LONE_NET'),
      'coincident pins get board net on existing stub; isolated unwired pin gets no synthetic stub',
      `wires=${isoWires.length} nets=${isoNets.join(',')}`);
    assert(/unwired pin/i.test((isoRun.stdout || '') + (isoRun.stderr || '')),
      'isolated unwired pin with board net emits a warning', (isoRun.stderr || '').slice(0, 200));

    // 5) Reused child sheet (CBB multi-instance) skips PCB net backfill + warns
    const cbbDir = path.join(tmp, 'cbb-reuse');
    fs.mkdirSync(cbbDir, { recursive: true });
    fs.writeFileSync(path.join(cbbDir, 'top.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (uuid "root-u1")
  (sheet (at 20 20) (size 20 15) (uuid "s1")
    (property "Sheetname" "Ch1") (property "Sheetfile" "ch.kicad_sch")
    (pin "IN" input (at 20 25 180)))
  (sheet (at 60 20) (size 20 15) (uuid "s2")
    (property "Sheetname" "Ch2") (property "Sheetfile" "ch.kicad_sch")
    (pin "IN" input (at 60 25 180))))`);
    fs.writeFileSync(path.join(cbbDir, 'ch.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols (symbol "t:R" (property "Reference" "R")
    (symbol "R_0_1"
      (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
      (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2")))))
  (wire (pts (xy 17.46 20) (xy 10 20)))
  (hierarchical_label "IN" (shape input) (at 10 20 180))
  (wire (pts (xy 22.54 20) (xy 30 20)))
  (symbol (lib_id "t:R") (at 20 20 0) (unit 1) (property "Reference" "R1") (property "Value" "10k")
    (instances (project "cbb"
      (path "/root-u1/s1" (reference "R1") (unit 1))
      (path "/root-u1/s2" (reference "R2") (unit 1))))))`);
    fs.writeFileSync(path.join(cbbDir, 'top.kicad_pcb'), `(kicad_pcb (version 20221018) (generator pcbnew)
  (net 0 "") (net 1 "/Ch1/IN") (net 2 "Net-(R1-Pad2)")
  (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 0) (property "Reference" "R1")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "/Ch1/IN"))
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "Net-(R1-Pad2)"))))`);
    const cbbOut = path.join(tmp, 'cbb-reuse-out');
    const cbbRun = run([SCRIPTS + '/convert-kicad.js', 'convert', cbbDir, cbbOut, '--project-name', 'cbb']);
    const cbbChNets = lastDocRecs(readRecords(path.join(cbbOut, 'sch', 'ch', 'ch.esch2')))
      .filter(r => r.type === 'ATTR' && r.body.key === 'NET').map(r => r.body.value);
    assert(cbbChNets.includes('IN') && !cbbChNets.includes('/Ch1/IN') && !cbbChNets.includes('Net-(R1-Pad2)'),
      'reused child sheet (CBB multi-instance) skips PCB net backfill', cbbChNets.join(','));
    assert(/reused child sheet/i.test((cbbRun.stdout || '') + (cbbRun.stderr || '')),
      'reused child sheet emits a skip warning', (cbbRun.stderr || '').slice(0, 200));

    // 6) Single-instance child sheet preserves hierarchical_label while backfilling unlabeled internal wires
    const singleChildDir = path.join(tmp, 'single-child');
    fs.mkdirSync(singleChildDir, { recursive: true });
    fs.writeFileSync(path.join(singleChildDir, 'main.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (uuid "root-s1")
  (sheet (at 20 20) (size 20 15) (uuid "sub1")
    (property "Sheetname" "Sub") (property "Sheetfile" "sub.kicad_sch")
    (pin "SIG_IN" input (at 20 25 180))))`);
    fs.writeFileSync(path.join(singleChildDir, 'sub.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols (symbol "t:R" (property "Reference" "R")
    (symbol "R_0_1"
      (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
      (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2")))))
  (wire (pts (xy 17.46 20) (xy 10 20)))
  (hierarchical_label "SIG_IN" (shape input) (at 10 20 180))
  (wire (pts (xy 22.54 20) (xy 30 20)))
  (symbol (lib_id "t:R") (at 20 20 0) (unit 1) (property "Reference" "R10") (property "Value" "10k")))`);
    fs.writeFileSync(path.join(singleChildDir, 'main.kicad_pcb'), `(kicad_pcb (version 20221018) (generator pcbnew)
  (net 0 "") (net 1 "/Sub/SIG_IN") (net 2 "Net-(R10-Pad2)")
  (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 0) (property "Reference" "R10")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "/Sub/SIG_IN"))
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "Net-(R10-Pad2)"))))`);
    const singleChildOut = path.join(tmp, 'single-child-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', singleChildDir, singleChildOut, '--project-name', 'singlechild']);
    const scNets = lastDocRecs(readRecords(path.join(singleChildOut, 'sch', 'sub', 'sub.esch2')))
      .filter(r => r.type === 'ATTR' && r.body.key === 'NET').map(r => r.body.value);
    assert(scNets.includes('SIG_IN') && !scNets.includes('/Sub/SIG_IN') && scNets.includes('Net-(R10-Pad2)'),
      'single-instance child sheet keeps hierarchical_label and backfills unnamed wires', scNets.join(','));

    // 7) Multi-project flat directory with hierarchical child sheets (and case-insensitive extensions)
    const multiHierDir = path.join(tmp, 'multi-hier');
    fs.mkdirSync(multiHierDir, { recursive: true });
    fs.writeFileSync(path.join(multiHierDir, 'alpha.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (uuid "a-root")
  (sheet (at 20 20) (size 20 15) (uuid "a-sub")
    (property "Sheetname" "AlphaSub") (property "Sheetfile" "alpha_sub.kicad_sch")
    (pin "P1" input (at 20 25 180))))`);
    fs.writeFileSync(path.join(multiHierDir, 'alpha_sub.kicad_sch'), unitSch('R1'));
    fs.writeFileSync(path.join(multiHierDir, 'ALPHA.KICAD_PCB'), unitPcb('R1'));
    fs.writeFileSync(path.join(multiHierDir, 'beta.kicad_sch'), unitSch('R2'));
    fs.writeFileSync(path.join(multiHierDir, 'beta.kicad_pcb'), unitPcb('R2'));
    const multiHierOut = path.join(tmp, 'multi-hier-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', multiHierDir, multiHierOut, '--project-name', 'mhier']);
    const mhIdx = JSON.parse(fs.readFileSync(path.join(multiHierOut, 'mhier.eprj3'), 'utf8'));
    const mhBoards = Object.values(mhIdx.profile.boards);
    const mhSchs = Object.values(mhIdx.profile.schematics);
    const mhPcbs = Object.values(mhIdx.profile.pcbs);
    const mhAlpha = mhBoards.find(b => b.title === 'alpha');
    const mhBeta = mhBoards.find(b => b.title === 'beta');
    assert(mhBoards.length === 2 && !!mhAlpha && !!mhBeta,
      'multi-project flat dir with hierarchical child sheet creates 2 boards (not 3)',
      mhBoards.map(b => b.title).join(','));
    assert(mhSchs.filter(s => s.board === mhAlpha.uuid).length === 2
      && mhPcbs.filter(p => p.board === mhAlpha.uuid).length === 1
      && mhSchs.filter(s => s.board === mhBeta.uuid).length === 1
      && mhPcbs.filter(p => p.board === mhBeta.uuid).length === 1,
      'hierarchical child sheet stays on its root board (alpha=2 sch+1 pcb, beta=1 sch+1 pcb)');

    // 8) Prefix pairing ambiguity fallback + word-boundary check + leftover PCB standalone board
    const ambigDir = path.join(tmp, 'multi-ambig');
    fs.mkdirSync(ambigDir, { recursive: true });
    fs.writeFileSync(path.join(ambigDir, 'board_a.kicad_sch'), unitSch('R1'));
    fs.writeFileSync(path.join(ambigDir, 'board_b.kicad_sch'), unitSch('R2'));
    fs.writeFileSync(path.join(ambigDir, 'board.kicad_pcb'), unitPcb('R1'));
    fs.writeFileSync(path.join(ambigDir, 'board_b.kicad_pcb'), unitPcb('R2'));
    const ambigOut = path.join(tmp, 'multi-ambig-out');
    const ambigRun = run([SCRIPTS + '/convert-kicad.js', 'convert', ambigDir, ambigOut, '--project-name', 'ambig']);
    const ambigIdx = JSON.parse(fs.readFileSync(path.join(ambigOut, 'ambig.eprj3'), 'utf8'));
    assert(Object.values(ambigIdx.profile.boards).length === 1
      && Object.values(ambigIdx.profile.boards)[0].title === 'Board1',
      'ambiguous prefix tie falls back to a single Board1',
      Object.values(ambigIdx.profile.boards).map(b => b.title).join(','));
    assert(/could not be paired/i.test((ambigRun.stdout || '') + (ambigRun.stderr || '')),
      'ambiguous prefix pairing emits a fallback warning', (ambigRun.stderr || '').slice(0, 200));

    // Word-boundary check: "bus" must NOT pair with "business"
    const wordDir = path.join(tmp, 'multi-wordbound');
    fs.mkdirSync(wordDir, { recursive: true });
    fs.writeFileSync(path.join(wordDir, 'bus.kicad_sch'), unitSch('R1'));
    fs.writeFileSync(path.join(wordDir, 'led.kicad_sch'), unitSch('R2'));
    fs.writeFileSync(path.join(wordDir, 'business.kicad_pcb'), unitPcb('R1'));
    fs.writeFileSync(path.join(wordDir, 'led.kicad_pcb'), unitPcb('R2'));
    const wordOut = path.join(tmp, 'multi-wordbound-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', wordDir, wordOut, '--project-name', 'wordb']);
    const wordIdx = JSON.parse(fs.readFileSync(path.join(wordOut, 'wordb.eprj3'), 'utf8'));
    assert(Object.values(wordIdx.profile.boards).length === 1,
      'non-word-boundary prefix ("bus" vs "business") does not false-pair (falls back to single board)');

    // Leftover PCB becomes its own standalone board (not mixed into another project's board)
    const leftDir = path.join(tmp, 'multi-leftover');
    fs.mkdirSync(leftDir, { recursive: true });
    fs.writeFileSync(path.join(leftDir, 'alpha.kicad_sch'), unitSch('R1'));
    fs.writeFileSync(path.join(leftDir, 'alpha.kicad_pcb'), unitPcb('R1'));
    fs.writeFileSync(path.join(leftDir, 'beta.kicad_sch'), unitSch('R2'));
    fs.writeFileSync(path.join(leftDir, 'beta.kicad_pcb'), unitPcb('R2'));
    fs.writeFileSync(path.join(leftDir, 'orphan.kicad_pcb'), unitPcb('R9'));
    const leftOut = path.join(tmp, 'multi-leftover-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', leftDir, leftOut, '--project-name', 'left']);
    const leftIdx = JSON.parse(fs.readFileSync(path.join(leftOut, 'left.eprj3'), 'utf8'));
    const leftBoards = Object.values(leftIdx.profile.boards);
    const leftPcbs = Object.values(leftIdx.profile.pcbs);
    const leftOrphan = leftBoards.find(b => b.title === 'orphan');
    assert(leftBoards.length === 3 && !!leftOrphan
      && leftPcbs.filter(p => p.board === leftOrphan.uuid).length === 1,
      'unpaired leftover PCB becomes its own board named after the PCB stem',
      leftBoards.map(b => b.title).join(','));

    // PCB-only subfolder in a parent directory is discovered as its own project board
    const pcbSubParent = path.join(tmp, 'multi-pcbsub');
    fs.mkdirSync(path.join(pcbSubParent, 'subA'), { recursive: true });
    fs.mkdirSync(path.join(pcbSubParent, 'subB'), { recursive: true });
    fs.writeFileSync(path.join(pcbSubParent, 'subA', 'alpha.kicad_sch'), unitSch('R1'));
    fs.writeFileSync(path.join(pcbSubParent, 'subA', 'alpha.kicad_pcb'), unitPcb('R1'));
    fs.writeFileSync(path.join(pcbSubParent, 'subB', 'only_pcb.kicad_pcb'), unitPcb('R2'));
    const pcbSubOut = path.join(tmp, 'multi-pcbsub-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', pcbSubParent, pcbSubOut, '--project-name', 'pcbsub']);
    const pcbSubIdx = JSON.parse(fs.readFileSync(path.join(pcbSubOut, 'pcbsub.eprj3'), 'utf8'));
    const pcbSubBoards = Object.values(pcbSubIdx.profile.boards);
    assert(pcbSubBoards.length === 2
      && pcbSubBoards.some(b => b.title === 'alpha')
      && pcbSubBoards.some(b => b.title === 'only_pcb'),
      'PCB-only subfolder in a parent directory becomes its own project board',
      pcbSubBoards.map(b => b.title).join(','));

    // ---- unified DEVICE doc regression (multi-unit, 1:N split, unpaired, power, multi-board) ----
    const unifyDir = path.join(tmp, 'unify-dev');
    fs.mkdirSync(unifyDir, { recursive: true });
    fs.writeFileSync(path.join(unifyDir, 'u.kicad_sch'), `(kicad_sch (version 20230121) (generator eeschema) (paper "A4")
  (lib_symbols
    (symbol "t:R" (property "Reference" "R")
      (symbol "R_1_1"
        (pin passive line (at -2.54 0 0) (length 1.27) (name "1") (number "1"))
        (pin passive line (at 2.54 0 180) (length 1.27) (name "2") (number "2"))))
    (symbol "t:DUAL" (property "Reference" "U")
      (symbol "DUAL_1_1"
        (pin passive line (at -2.54 0 0) (length 1.27) (name "A") (number "1")))
      (symbol "DUAL_2_1"
        (pin passive line (at -2.54 0 0) (length 1.27) (name "B") (number "2"))))
    (symbol "power:GND" (power) (property "Reference" "#PWR") (property "Value" "GND")
      (symbol "GND_1_1" (pin power_in line (at 0 0 270) (length 0) (name "GND") (number "1"))))
  )
  (symbol (lib_id "t:R") (at 20 20 0) (unit 1) (property "Reference" "R1") (property "Value" "10k") (property "Footprint" "R_0603"))
  (symbol (lib_id "t:R") (at 40 20 0) (unit 1) (property "Reference" "R2") (property "Value" "4.7k") (property "Footprint" "R_0603"))
  (symbol (lib_id "t:R") (at 60 20 0) (unit 1) (property "Reference" "R99") (property "Value" "0R") (property "Footprint" "R_0603"))
  (symbol (lib_id "t:DUAL") (at 20 40 0) (unit 1) (property "Reference" "U4") (property "Value" "LM358") (property "Footprint" "SOIC-8"))
  (symbol (lib_id "t:DUAL") (at 40 40 0) (unit 2) (property "Reference" "U4") (property "Value" "LM358") (property "Footprint" "SOIC-8"))
  (symbol (lib_id "power:GND") (at 20 60 0) (unit 1) (property "Reference" "#PWR01") (property "Value" "GND"))
)`);
    fs.writeFileSync(path.join(unifyDir, 'u.kicad_pcb'), `(kicad_pcb (version 20221018) (generator pcbnew)
  (net 0 "") (net 1 "GND")
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "R_0603" (layer "F.Cu") (at 5 5 0) (property "Reference" "R1") (property "Value" "10k")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "GND"))
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu")))
  (footprint "R_0603" (layer "F.Cu") (at 10 5 0) (property "Reference" "R2") (property "Value" "4.7k")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "GND"))
    (pad "2" smd rect (at 0.75 0 0) (size 0.8 0.8) (layers "F.Cu")))
  (footprint "SOIC-8" (layer "F.Cu") (at 15 10 0) (property "Reference" "U4") (property "Value" "LM358")
    (pad "1" smd rect (at -1 0 0) (size 0.8 0.8) (layers "F.Cu"))
    (pad "2" smd rect (at 1 0 0) (size 0.8 0.8) (layers "F.Cu")))
  (footprint "C_0603" (layer "F.Cu") (at 20 5 0) (property "Reference" "C99") (property "Value" "100nF")
    (pad "1" smd rect (at -0.75 0 0) (size 0.8 0.8) (layers "F.Cu")))
)`);
    const unifyOut = path.join(tmp, 'unify-dev-out');
    const unifyRun = run([SCRIPTS + '/convert-kicad.js', 'convert', unifyDir, unifyOut, '--project-name', 'unify']);
    const uSchDocs = docSegments(readRecords(path.join(unifyOut, 'sch', 'u', 'u.esch2')));
    const uPcbDocs = docSegments(readRecords(path.join(unifyOut, 'pcb', 'PCB1.epcb2')));
    const uSchPage = uSchDocs[uSchDocs.length - 1];
    const uPcbDoc = uPcbDocs[uPcbDocs.length - 1];
    const uSchDevs = new Map(uSchDocs.filter(d => d.head.body.docType === 'DEVICE').map(d => [d.head.body.uuid, d]));
    const uPcbDevs = new Map(uPcbDocs.filter(d => d.head.body.docType === 'DEVICE').map(d => [d.head.body.uuid, d]));
    const uAttrs = doc => {
      const m = new Map();
      for (const r of doc.records) {
        if (r.type === 'ATTR' && r.body && r.body.parentId) {
          if (!m.has(r.body.parentId)) m.set(r.body.parentId, {});
          m.get(r.body.parentId)[r.body.key] = r.body.value;
        }
      }
      return m;
    };
    const uSchA = uAttrs(uSchPage);
    const uPcbA = uAttrs(uPcbDoc);
    const uSchByD = d => uSchPage.records.filter(r => r.type === 'COMPONENT' && (uSchA.get(r.head.id) || {}).Designator === d);
    const uPcbByD = d => uPcbDoc.records.find(r => r.type === 'COMPONENT' && (uPcbA.get(r.head.id) || {}).Designator === d);
    for (const d of ['R1', 'R2', 'U4']) {
      const scs = uSchByD(d);
      const pc = uPcbByD(d);
      const pA = uPcbA.get(pc.head.id);
      const pDn = JSON.parse(pc.body.attrs.DeviceName);
      const allMatch = scs.length > 0 && scs.every(sc => {
        const sA = uSchA.get(sc.head.id);
        const sDn = JSON.parse(sc.body.attrs.DeviceName);
        const sDev = uSchDevs.get(sA.Device);
        const pDev = uPcbDevs.get(pA.Device);
        const sMeta = sDev && sDev.records.find(r => r.type === 'META');
        const pMeta = pDev && pDev.records.find(r => r.type === 'META');
        return sA.Device === pA.Device && sDn.uuid === pA.Device && pDn.uuid === pA.Device
          && sA.Footprint === pA.Footprint
          && !!sMeta && !!pMeta && JSON.stringify(sMeta.body) === JSON.stringify(pMeta.body)
          && sMeta.body.attributes.Symbol === sA.Symbol
          && sMeta.body.attributes.Footprint === pA.Footprint;
      });
      assert(allMatch, `unified DEVICE check passes for paired ${d} (sch==pcb, dual embedded, Symbol+Footprint valid)`);
    }
    // R1 (10k) and R2 (4.7k) split from one schematic DEVICE into two distinct unified DEVICEs
    const r1Dev = uSchA.get(uSchByD('R1')[0].head.id).Device;
    const r2Dev = uSchA.get(uSchByD('R2')[0].head.id).Device;
    const r99Dev = uSchA.get(uSchByD('R99')[0].head.id).Device;
    const c99Dev = uPcbA.get(uPcbByD('C99').head.id).Device;
    assert(r1Dev !== r2Dev && r1Dev !== r99Dev && r2Dev !== r99Dev && uSchDevs.has(r99Dev) && !uPcbDevs.has(r99Dev),
      '1:N PCB footprint split creates distinct unified DEVICE docs without clobbering SCH-only R99',
      JSON.stringify({ r1Dev, r2Dev, r99Dev }));
    assert(uPcbDevs.has(c99Dev) && !uSchDevs.has(c99Dev),
      'PCB-only C99 keeps its original PCB DEVICE doc untouched');
    const u4Units = uSchByD('U4');
    assert(u4Units.length === 2 && uSchA.get(u4Units[0].head.id).Device === uSchA.get(u4Units[1].head.id).Device,
      'multi-unit component U4 units share one unified DEVICE doc with PCB U4');
    assert(/schematic-only/i.test((unifyRun.stdout || '') + (unifyRun.stderr || ''))
      && /PCB-only/i.test((unifyRun.stdout || '') + (unifyRun.stderr || '')),
      'unpaired SCH-only and PCB-only components emit warnings', (unifyRun.stderr || '').slice(0, 300));
    const uPowerComp = uSchPage.records.find(r => r.type === 'COMPONENT' && r.body.attrs && r.body.attrs.DeviceName === null);
    assert(!!uPowerComp && uPowerComp.body.attrs.FootprintName === null,
      'power symbol stays untouched by Device unification');

    // Multi-board isolation: two boards with identical designator R1 do not cross-link devices
    const mbIsoDir = path.join(tmp, 'mb-dev-iso');
    fs.mkdirSync(path.join(mbIsoDir, 'a'), { recursive: true });
    fs.mkdirSync(path.join(mbIsoDir, 'b'), { recursive: true });
    fs.writeFileSync(path.join(mbIsoDir, 'a', 'alpha.kicad_sch'), unitSch('R1'));
    fs.writeFileSync(path.join(mbIsoDir, 'a', 'alpha.kicad_pcb'), unitPcb('R1'));
    fs.writeFileSync(path.join(mbIsoDir, 'b', 'beta.kicad_sch'), unitSch('R1'));
    fs.writeFileSync(path.join(mbIsoDir, 'b', 'beta.kicad_pcb'), unitPcb('R1'));
    const mbIsoOut = path.join(tmp, 'mb-dev-iso-out');
    run([SCRIPTS + '/convert-kicad.js', 'convert', mbIsoDir, mbIsoOut, '--project-name', 'mbiso']);
    const mbIsoIdx = JSON.parse(fs.readFileSync(path.join(mbIsoOut, 'mbiso.eprj3'), 'utf8'));
    const mbBoardDevs = [];
    for (const b of Object.values(mbIsoIdx.profile.boards)) {
      const bSch = Object.values(mbIsoIdx.profile.schematics).find(s => s.board === b.uuid);
      const bPcb = Object.values(mbIsoIdx.profile.pcbs).find(p => p.board === b.uuid);
      const sDoc = docSegments(readRecords(path.join(mbIsoOut, 'sch', bSch.name, bSch.name + '.esch2'))).pop();
      const pDoc = docSegments(readRecords(path.join(mbIsoOut, 'pcb', bPcb.title + '.epcb2'))).pop();
      const sA = uAttrs(sDoc), pA = uAttrs(pDoc);
      const sR1 = sDoc.records.find(r => r.type === 'COMPONENT' && (sA.get(r.head.id) || {}).Designator === 'R1');
      const pR1 = pDoc.records.find(r => r.type === 'COMPONENT' && (pA.get(r.head.id) || {}).Designator === 'R1');
      mbBoardDevs.push({ title: b.title, schDev: sA.get(sR1.head.id).Device, pcbDev: pA.get(pR1.head.id).Device });
    }
    assert(mbBoardDevs.length === 2
      && mbBoardDevs.every(x => x.schDev && x.schDev === x.pcbDev)
      && mbBoardDevs[0].schDev !== mbBoardDevs[1].schDev,
      'multi-board projects unify devices strictly within each board (no cross-board linkage)',
      JSON.stringify(mbBoardDevs));

    // ---- pour fineness option ----
    const fineDst = path.join(tmp, 'conv-fine');
    run([SCRIPTS + '/convert-kicad.js', 'convert', tmp, fineDst, '--project-name', 'conv', '--pour-fineness', '1']);
    const fineDocs = docSegments(readRecords(path.join(fineDst, 'pcb', 'PCB1.epcb2')));
    const fineDoc = fineDocs[fineDocs.length - 1];
    const finePour = fineDoc.records.find(r => r.type === 'POUR');
    assert(finePour && finePour.body.pourType.fineness === 1, '--pour-fineness overrides the default (8)');

    // ---- parser (nested unit symbols) ----
    const { parseSymbolFile } = require(path.join(SCRIPTS, 'lib', 'kicad'));
    const syms = parseSymbolFile(path.join(tmp, 'sample.kicad_sym'));
    const myRes = syms.find(s => s.name === 'MY_RES');
    assert(!!myRes, 'kicad parser finds the top-level symbol');
    assert(myRes && myRes.pins.length === 2, 'kicad parser merges pins from nested unit symbols', `pins=${myRes && myRes.pins.length}`);
    // De Morgan body styles: "NAME_<unit>_<style>" - style 2 must not be merged
    // into style 1, otherwise every pin is duplicated (broken connectivity and
    // OVERLAPPIN DRC errors).
    const styleSym = parseSex(`(symbol "MU" (symbol "MU_1_1"
      (pin passive line (at 0 0 0) (length 1) (name "A") (number "1")))
      (symbol "MU_1_2"
      (pin passive line (at 0 0 0) (length 1) (name "A") (number "1")))
      (symbol "MU_2_1"
      (pin passive line (at 0 0 0) (length 1) (name "B") (number "2"))))`);
    const mu1 = nodeSymbol(styleSym, 1);
    const mu2 = nodeSymbol(styleSym, 2);
    assert(mu1.pins.length === 1 && mu1.pins[0].number === '1',
      'unit 1 style 1 pins only (De Morgan style 2 dropped)', `pins=${mu1.pins.length}`);
    assert(mu2.pins.length === 1 && mu2.pins[0].number === '2',
      'other units are selected by unit number', `pins=${mu2.pins.length}`);
    assert(myRes && myRes.shapes.length === 3, 'kicad parser merges shapes from nested unit symbols');
    assert(myRes && myRes.properties.Value === 'MY_RES', 'kicad parser reads properties');

    // ---- unit conversion ----
    assert(Math.abs(kicadToEprj3(1) - 39.3700787) < 1e-6, 'kicadToEprj3 converts mm to mil (39.37)');
    assert(Math.abs(kicadToSchUnit(1) - 3.937007874015748) < 1e-9, 'kicadToSchUnit converts mm to 0.254 mm sch units');
    assert(kicadToSchUnit(0.254) === 1 && Math.abs(kicadToSchUnit(297.18) - 1170) < 1e-6,
      'one sch unit = 0.254 mm exactly (A4 page = 1170 units)');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) process.exit(1);
}

main();
