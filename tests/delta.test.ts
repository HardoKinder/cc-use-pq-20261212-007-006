import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { consume, FrameStream, encodeFrame } from "../src/stream/framing.js";
import { assembleBoard, type Board, type PublicNotice } from "../src/signs/boards.js";
import { publishBoard } from "../src/signs/edition.js";
import { captionHash } from "../src/signs/localized.js";
import {
  applyDelta, deltaUnitDigest, encodeDelta, openReceiver, planDelta, receivePacket, settle,
  type DeltaUnit,
} from "../src/signs/delta.js";
import { command } from "../src/main.js";
import type { DeltaPlanResult, DeltaReport } from "../src/signs/delta.js";
import { area, layout, program, project, window } from "../examples/fixtures.js";

const fixture = project();
const installed = publishBoard(assembleBoard(fixture.programs(), area, 1, ...window, ["zh", "en"]))!;

function audit(caption: { display: string; revision: number; locale: "zh" | "en" | "yue"; text: string },
  result: "accept" | "return" = "accept") {
  return { kind: "review", area, display: caption.display, revision: caption.revision, locale: caption.locale,
    textHash: captionHash(caption.text), reviewer: "editor", result } as const;
}

function revisedScenario() {
  const event = { ...fixture.event, revision: 2 };
  const zh = { ...fixture.first, revision: 2, text: "山风与陶笛（修订）" };
  const en = { ...fixture.second, revision: 2, text: "Hill walk café (revised)" };
  const sources = [zh, en, audit(zh), { ...audit(en), result: "return" as const }];
  const next = program([fixture.route, event], sources);
  return { board: assembleBoard(next, area, 1, ...window, ["zh", "en"]), next, sources, event, zh, en };
}

function synthetic(count: number, text: (index: number) => string) {
  const notices: PublicNotice[] = Array.from({ length: count }, (_, index) => ({
    display: "item" + index, revision: 1, stop: "ridge", start: 10, end: 120,
    requested: "zh", language: "zh", text: text(index), fallback: false,
    witnesses: installed.notices[0].witnesses,
  }));
  const board: Board = { area, revision: 1, from: 10, to: 120, locales: ["zh"], name: installed.name,
    notices, unavailable: [], issues: [] };
  return { board, edition: publishBoard(board)! };
}

function packet(bytes: Uint8Array, size: number) {
  return consume("delta", Array.from({ length: Math.ceil(bytes.length / size) },
    (_, index) => bytes.subarray(index * size, (index + 1) * size)));
}

test("a delta carries only changed notices and keeps every unchanged qualified string", () => {
  const { board, next, zh } = revisedScenario();
  const planned = planDelta(installed, board);
  assert.equal(planned.ok, true);
  if (!planned.ok) {
    return;
  }
  assert.deepEqual(planned.plan.counts, { added: 0, revised: 1, removed: 1 });
  assert.equal(planned.plan.kept, 0);
  assert.deepEqual(planned.plan.withdrawn.map(row => [row.id, row.cause]), [["show/en", "caption returned"]]);
  const packets = encodeDelta(planned.plan.units);
  assert.ok(packets.every(row => row.length <= 256 * 1024));

  const result = applyDelta(installed, packets.map(bytes => packet(bytes, 4096)));
  // The withdrawn caption leaves a visible gap, so this is a partial guide even
  // though the receiver reached the planned target exactly.
  assert.equal(result.status, "partial");
  assert.equal(result.complete, false);
  assert.equal(result.applied, true);
  assert.equal(result.digest, planned.plan.target);
  assert.equal(result.edition?.digest, planned.plan.target);
  assert.deepEqual(result.edition?.notices.map(row => [row.requested, row.text]), [["zh", zh.text]]);
  assert.deepEqual(result.withdrawn.map(row => row.id), ["show/en"]);

  const retained = assembleBoard(next, area, 1, ...window, ["zh", "en"]);
  assert.equal(retained.unavailable[0].cause, "caption returned");
  assert.equal(board.notices[0].text, zh.text);
});

test("a revised notice keeps untouched languages and untouched displays exactly as installed", () => {
  const extra = { ...fixture.event, display: "second", stop: "lake", start: 60, end: 100 };
  const extraZh = { ...fixture.first, display: "second", text: "湖畔展" };
  const extraEn = { ...fixture.second, display: "second", text: "Lakeside" };
  const baseItems = [extraZh, extraEn, audit(extraZh), audit(extraEn),
    fixture.first, fixture.second, fixture.c1, fixture.c2];
  const base = publishBoard(assembleBoard(program([fixture.route, fixture.event, extra], baseItems),
    area, 1, ...window, ["zh", "en"]))!;
  // The new event revision is appended so the untouched display keeps its byte
  // positions, and therefore its witnesses, exactly as installed.
  const event = { ...fixture.event, revision: 2 };
  const zh = { ...fixture.first, revision: 2, text: "山风与陶笛（修订）" };
  const en = { ...fixture.second, revision: 2, text: "Hill walk café (revised)" };
  const next = program([fixture.route, event, extra],
    [...baseItems, zh, en, audit(zh), audit(en)]);
  const board = assembleBoard(next, area, 1, ...window, ["zh", "en"]);
  const planned = planDelta(base, board);
  assert.equal(planned.ok, true);
  if (!planned.ok) {
    return;
  }
  // A new event revision is public context, so both languages of that display
  // are revised; the unrelated display keeps both qualified notices untouched.
  assert.equal(planned.plan.kept, 2);
  assert.deepEqual(planned.plan.counts, { added: 0, revised: 2, removed: 0 });
  const result = applyDelta(base, encodeDelta(planned.plan.units).map(bytes => consume("delta", [bytes])));
  assert.equal(result.status, "complete");
  assert.equal(result.kept, 2);
  assert.equal(result.changes, 2);
  assert.deepEqual(result.edition?.notices.map(row => [row.display, row.requested, row.text]), [
    ["show", "en", en.text],
    ["show", "zh", zh.text],
    ["second", "en", extraEn.text],
    ["second", "zh", extraZh.text],
  ]);
  assert.deepEqual(result.edition, publishBoard(board));
});

test("resends, replays and arbitrary byte splits never apply a change twice", () => {
  const { board } = revisedScenario();
  const planned = planDelta(installed, board);
  assert.ok(planned.ok);
  const packets = encodeDelta(planned.plan.units);
  const whole = packet(packets[0], packets[0].length);
  for (const size of [1, 3, 17, 1024, 65536]) {
    assert.deepEqual(packet(packets[0], size), whole);
  }
  const applied = applyDelta(installed, [whole]);
  assert.equal(applied.status, "partial");
  // A resend on top of the result is a no-op. The withdrawn caption still
  // leaves a gap, so the guide stays partial exactly as after the first apply.
  const again = applyDelta(applied.edition!, [whole]);
  assert.equal(again.status, "partial");
  assert.equal(again.applied, true);
  assert.equal(again.changes, 0);
  assert.deepEqual(again.withdrawn, applied.withdrawn);
  assert.deepEqual(again.edition, applied.edition);

  const state = openReceiver(installed);
  const first = receivePacket(state, whole);
  assert.equal(first.accepted, 1);
  const retry = receivePacket(state, whole);
  assert.equal(retry.accepted, 0);
  assert.equal(retry.duplicates, 1);
  const settled = settle(state);
  assert.equal(settled.status, "partial");
  assert.equal(settled.applied, true);
  assert.equal(settled.changes, 2);
  assert.equal(settled.repeated, 0);
  assert.equal(settled.edition?.notices.length, 1);
});

test("a shortened tail or a missing unit is reported instead of a half-applied guide", () => {
  const { board } = revisedScenario();
  const planned = planDelta(installed, board);
  assert.ok(planned.ok);
  const bytes = encodeDelta(planned.plan.units)[0];
  for (const cut of [1, 2, 7, 100]) {
    const short = consume("delta", [bytes.subarray(0, bytes.length - cut)]);
    assert.ok(short.issues.length > 0 || short.frames.length === 0);
    const result = applyDelta(installed, [short]);
    assert.equal(result.status, "empty");
    assert.equal(result.applied, false);
    assert.equal(result.edition, undefined);
  }

  const many = synthetic(200, index => index % 2 === 0 ? "旧字幕" : "x".repeat(440) + index);
  const changed = { ...many.board, notices: many.board.notices.map((row, index) => index % 2 === 0
    ? { ...row, revision: 2, text: "新字幕" + index } : row) };
  const split = planDelta(many.edition, changed);
  assert.ok(split.ok);
  const pages = split.plan.units.map(unit => consume("delta", [encodeFrame(unit)]));
  assert.ok(pages.length > 1);
  const partial = applyDelta(many.edition, pages.slice(0, 1));
  assert.equal(partial.status, "partial");
  assert.equal(partial.complete, false);
  assert.equal(partial.applied, false);
  assert.ok(partial.units.missing.length > 0);
  assert.equal(partial.edition, undefined);
  const complete = applyDelta(many.edition, pages);
  assert.equal(complete.status, "complete");
  assert.deepEqual(complete.edition, publishBoard(changed));
  const retry = applyDelta(complete.edition!, pages);
  assert.equal(retry.status, "complete");
  assert.equal(retry.changes, 0);
  assert.equal(retry.reason, "delta was already applied");
});

test("every transfer packet stays within 256 KiB even for a large update", () => {
  const many = synthetic(1200, index => index % 2 === 0 ? "旧" + index : "x".repeat(430) + index);
  const changed: Board = { ...many.board, notices: many.board.notices.map((row, index) => index % 2 === 0
    ? { ...row, revision: 2, text: "新字幕内容" + index } : row) };
  const planned = planDelta(many.edition, changed);
  assert.ok(planned.ok);
  const packets = encodeDelta(planned.plan.units);
  assert.ok(packets.length > 1);
  for (const bytes of packets) {
    assert.ok(bytes.length <= 256 * 1024, "packet of " + bytes.length + " bytes");
  }
  const result = applyDelta(many.edition, packets.map(bytes => packet(bytes, 8192)));
  assert.equal(result.complete, true);
  assert.deepEqual(result.edition, publishBoard(changed));
});

test("scheduling conflicts and closures hold installed text and block a complete claim", () => {
  const other = { ...fixture.event, stop: "lake" };
  const conflict = assembleBoard(program([fixture.route, fixture.event, other],
    [fixture.first, fixture.second, fixture.c1, fixture.c2]), area, 1, ...window, ["zh", "en"]);
  const planned = planDelta(installed, conflict);
  assert.ok(planned.ok);
  assert.equal(planned.plan.whole, false);
  assert.deepEqual(planned.plan.held.map(row => [row.id, row.cause]),
    [["show/en", "different event records"], ["show/zh", "different event records"]]);
  assert.equal(planned.plan.counts.removed, 0);
  const packets = encodeDelta(planned.plan.units);
  const result = applyDelta(installed, packets.map(bytes => consume("delta", [bytes])));
  assert.equal(result.status, "partial");
  assert.equal(result.complete, false);
  assert.equal(result.applied, true);
  assert.equal(result.whole, false);
  assert.deepEqual(result.edition?.notices.map(row => row.text),
    [fixture.second.text, fixture.first.text]);

  const closed = assembleBoard(program([fixture.route, fixture.event, fixture.closure],
    [fixture.first, fixture.second, fixture.c1, fixture.c2]), area, 1, ...window, ["zh"]);
  const closure = planDelta(publishBoard(assembleBoard(fixture.programs(), area, 1, ...window, ["zh"]))!, closed);
  assert.ok(closure.ok);
  assert.equal(closure.plan.whole, false);
  assert.deepEqual(closure.plan.held.map(row => row.cause), ["closed stop"]);
});

test("stale or returned captions are withdrawn because they are no longer accurate", () => {
  const returned = assembleBoard(program([fixture.route, fixture.event],
    [fixture.first, fixture.second, fixture.c1, { ...fixture.c2, result: "return" }]), area, 1, ...window, ["zh", "en"]);
  const planned = planDelta(installed, returned);
  assert.ok(planned.ok);
  assert.equal(planned.plan.whole, true);
  assert.deepEqual(planned.plan.withdrawn.map(row => row.cause), ["caption returned"]);
  const result = applyDelta(installed, encodeDelta(planned.plan.units).map(bytes => consume("delta", [bytes])));
  assert.equal(result.status, "partial");
  assert.equal(result.complete, false);
  assert.deepEqual(result.edition?.notices.map(row => row.requested), ["zh"]);
  assert.deepEqual(result.withdrawn.map(row => row.id), ["show/en"]);
});

test("a wrong or missing baseline changes nothing and names the actual blocker", () => {
  const { board } = revisedScenario();
  const planned = planDelta(installed, board);
  assert.ok(planned.ok);
  const pages = encodeDelta(planned.plan.units).map(bytes => consume("delta", [bytes]));
  const wrong = publishBoard(assembleBoard(fixture.programs(), area, 1, ...window, ["zh"]))!;
  const mismatch = applyDelta(wrong, pages);
  assert.equal(mismatch.status, "baseline");
  assert.equal(mismatch.applied, false);
  assert.equal(mismatch.changes, 0);
  assert.equal(mismatch.digest, wrong.digest);
  assert.ok(mismatch.blocked.length > 0);
  assert.ok(mismatch.blocked.every(row => row.reason.includes("baseline")));
  const absent = applyDelta(null, pages);
  assert.equal(absent.status, "unconfirmed");
  assert.equal(absent.applied, false);
  assert.equal(absent.installed, null);
});

test("a valid local unit cannot pose as the whole update", () => {
  const { board } = revisedScenario();
  const planned = planDelta(installed, board);
  assert.ok(planned.ok);
  const unit = planned.plan.units[0];
  assert.deepEqual(unit.changes.map(change => change.op), ["remove", "set"]);
  const shape = {
    type: "route-board-delta/1" as const,
    area: unit.area, revision: unit.revision, from: unit.from, to: unit.to,
    base: unit.base, target: unit.target, units: 1, unit: 1, whole: true,
    held: [], changes: [unit.changes[1]],
  };
  const forged: DeltaUnit = { ...shape, digest: deltaUnitDigest(shape) };
  const result = applyDelta(installed, [consume("delta", [encodeFrame(forged)])]);
  assert.equal(result.status, "invalid");
  assert.equal(result.complete, false);
  assert.equal(result.applied, false);
  assert.equal(result.edition, undefined);
  assert.match(result.reason ?? "", /does not match|target/);

  const forgedNotice = { ...forged, changes: [{ ...unit.changes[0], before: "0".repeat(64) }] };
  const tampered = { ...forgedNotice, digest: "1".repeat(64) };
  const state = openReceiver(installed);
  const staged = receivePacket(state, consume("delta", [encodeFrame(tampered)]));
  assert.equal(staged.rejected, 1);
  assert.equal(settle(state).status, "empty");

  const wrongBaseline = { ...forged, changes: [{ ...unit.changes[0], before: "0".repeat(64) }] };
  const valid = { ...wrongBaseline, digest: deltaUnitDigest(wrongBaseline) };
  const blocked = applyDelta(installed, [consume("delta", [encodeFrame(valid)])]);
  assert.equal(blocked.status, "invalid");
  assert.ok(blocked.blocked.some(row => row.reason.includes("baseline")));
  assert.equal(blocked.applied, false);
});

test("CLI plans and applies a delta from files, with packet reuse", async t => {
  const scenario = revisedScenario();
  const root = await mkdtemp(join(tmpdir(), "route-delta-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const route = join(root, "route");
  const editors = join(root, "editors");
  const receipt = join(root, "installed.json");
  await writeFile(route, layout([fixture.route, scenario.event]));
  await writeFile(editors, layout(scenario.sources));
  await writeFile(receipt, JSON.stringify(installed) + "\n");
  const paths = ["route=" + route, "editors=" + editors];
  const planned = await command(["delta", "4096", area, "1", "10", "120", "zh,en", receipt, "--", ...paths]) as DeltaPlanResult;
  assert.equal(planned.ok, true);
  const encoded = planned.ok ? encodeDelta(planned.plan.units) : [];
  assert.equal(encoded.length, 1);
  const packetPath = join(root, "packet");
  await writeFile(packetPath, encoded[0]);
  const applied = await command(["apply-delta", "4096", receipt, "delta=" + packetPath]) as DeltaReport;
  assert.equal(applied.status, "partial");
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.edition?.digest, planned.ok ? planned.plan.target : null);
  assert.deepEqual(applied.withdrawn.map(row => row.id), ["show/en"]);
  const nextReceipt = join(root, "next.json");
  await writeFile(nextReceipt, JSON.stringify(applied.edition) + "\n");
  const again = await command(["apply-delta", "4096", nextReceipt, "delta=" + packetPath]) as DeltaReport;
  assert.equal(again.status, "partial");
  assert.equal(again.changes, 0);
  assert.deepEqual(again.edition, applied.edition);
  await assert.rejects(command(["delta", "4096", area, "1", "10", "120", "zh,en", receipt, ...paths]), /separate/);
  await assert.rejects(command(["apply-delta", "4096", join(root, "absent.json"), "delta=" + packetPath]),
    /ENOENT|no such file/);
});

test("delta framing obeys the record budget and rejects malformed units", () => {
  const state = openReceiver(installed);
  const bad = consume("delta", [encodeFrame({ hello: "world" })]);
  const summary = receivePacket(state, bad);
  assert.equal(summary.rejected, 1);
  assert.equal(settle(state).status, "empty");
  const broken = consume("delta", [Buffer.concat([Buffer.from([30]), Buffer.from("5|{oops"), Buffer.from([10])])]);
  assert.equal(broken.frames.length, 0);
  assert.equal(broken.issues[0].kind, "body");
  assert.equal(receivePacket(state, broken).rejected, 0);
  assert.throws(() => encodeFrame(undefined), /JSON payload/);
  const half = consume("delta", [encodeFrame({ type: "route-board-delta/1" })]);
  assert.equal(half.frames.length, 1);
  assert.equal(receivePacket(state, half).rejected, 1);
});
