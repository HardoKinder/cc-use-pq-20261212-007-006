import { cleanText, fingerprint, id, integer, locale, revision, time, values,
  type Locale, type Proof } from "../program/events.js";
import { orderProof } from "../program/intake.js";
import { FRAME_BUDGET, encodeFrame, hash, type FrameRead } from "../stream/framing.js";
import type { Board, PublicNotice } from "./boards.js";
import { editionDigest, orderNotices, readEdition, readNotice, readProof, type Edition } from "./edition.js";

/**
 * A guide edition is already installed on the receiving signs. A later
 * notification changes only a few notices and withdraws one outdated caption,
 * so it is delivered as small, self-checking delta units rather than as a
 * second full edition. Every unit is one record and every delivery packet stays
 * inside the 256 KiB transfer budget.
 */
export const DELTA_BUDGET = {
  packet: 256 * 1024,
  units: 4096,
  changes: 8192,
} as const;

/** Space reserved for the real unit index and digest inside a sized unit. */
const UNIT_MARGIN = 64;

/**
 * A caption that was explicitly returned or whose approved hash no longer
 * matches its text is genuinely outdated and may be withdrawn. Every other
 * disappearance (conflicting event records, a closed stop, a stop outside the
 * route, a pending or contested review) keeps the qualified installed text.
 */
const outdated = (cause: string) => cause === "caption returned" || cause === "caption stale";

export type DeltaChange = {
  op: "set";
  id: string;
  display: string;
  requested: Locale;
  before: string | null;
  notice: PublicNotice;
} | {
  op: "remove";
  id: string;
  display: string;
  requested: Locale;
  before: string;
  cause: string;
  proofs: Proof[];
};

export interface DeltaHold {
  id: string;
  display: string;
  requested: Locale;
  cause: string;
}

export interface DeltaWithdrawal {
  id: string;
  display: string;
  requested: Locale;
  cause: string;
}

export interface DeltaUnit {
  type: "route-board-delta/1";
  area: string;
  revision: number;
  from: number;
  to: number;
  base: string;
  target: string;
  units: number;
  unit: number;
  whole: boolean;
  held: DeltaHold[];
  changes: DeltaChange[];
  digest: string;
}

export interface DeltaPlan {
  area: string;
  revision: number;
  from: number;
  to: number;
  base: string;
  target: string;
  units: DeltaUnit[];
  unchanged: boolean;
  whole: boolean;
  kept: number;
  counts: { added: number; revised: number; removed: number };
  withdrawn: DeltaWithdrawal[];
  held: DeltaHold[];
}

export type DeltaPlanResult =
  | { ok: true; plan: DeltaPlan }
  | { ok: false; reason: string; issues: string[]; unavailable: Board["unavailable"]; blocked: DeltaHold[] };

const noticeKey = (row: { display: string; requested: Locale }) => row.display + "/" + row.requested;

/**
 * Fingerprint of one public notice in a fixed field order. A delta names the
 * prior content by this value, so the receiver can prove that the installed
 * notice is exactly the one being replaced or withdrawn.
 */
export function noticeDigest(row: PublicNotice) {
  return hash(Buffer.from(JSON.stringify({
    display: row.display,
    revision: row.revision,
    stop: row.stop,
    start: row.start,
    end: row.end,
    requested: row.requested,
    language: row.language,
    text: row.text,
    fallback: row.fallback,
    witnesses: row.witnesses.map(w => ({
      source: w.source, ordinal: w.ordinal, from: w.from, to: w.to, payloadHash: w.payloadHash,
    })),
  }), "utf-8"));
}

function unitBody(unit: Omit<DeltaUnit, "digest">) {
  return {
    type: unit.type,
    area: unit.area,
    revision: unit.revision,
    from: unit.from,
    to: unit.to,
    base: unit.base,
    target: unit.target,
    units: unit.units,
    unit: unit.unit,
    whole: unit.whole,
    held: unit.held,
    changes: unit.changes,
  };
}

export function deltaUnitDigest(unit: Omit<DeltaUnit, "digest">) {
  return hash(Buffer.from(JSON.stringify(unitBody(unit)), "utf-8"));
}

function changeIdentity(raw: Record<string, unknown>) {
  const display = id(raw.display);
  const requested = locale(raw.requested);
  const key = display + "/" + requested;
  if (raw.id !== key) {
    throw new RangeError("delta change identifier does not match its display");
  }
  return { id: key, display, requested };
}

function readHold(input: unknown): DeltaHold {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RangeError("delta hold must be an object");
  }
  const row = values(input, ["id", "display", "requested", "cause"] as const);
  const key = changeIdentity(row as unknown as Record<string, unknown>);
  return { id: key.id, display: key.display, requested: key.requested, cause: cleanText(row.cause) };
}

export function readDeltaChange(input: unknown): DeltaChange {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RangeError("delta change must be an object");
  }
  const op = (input as Record<string, unknown>).op;
  if (op === "set") {
    const row = values(input, ["op", "id", "display", "requested", "before", "notice"] as const);
    const key = changeIdentity(row as unknown as Record<string, unknown>);
    const before = row.before === null ? null : fingerprint(row.before);
    const notice = readNotice(row.notice);
    if (notice.display !== key.display || notice.requested !== key.requested) {
      throw new RangeError("delta notice does not match its change identifier");
    }
    return { op: "set", ...key, before, notice };
  }
  if (op === "remove") {
    const row = values(input, ["op", "id", "display", "requested", "before", "cause", "proofs"] as const);
    const key = changeIdentity(row as unknown as Record<string, unknown>);
    if (!Array.isArray(row.proofs) || row.proofs.length > 1024) {
      throw new RangeError("invalid withdrawal witness range");
    }
    const proofs = row.proofs.map(readProof);
    if (proofs.some((proof, i) => i !== 0 && orderProof(proofs[i - 1], proof) >= 0)) {
      throw new RangeError("withdrawal witness list is not sorted and unique");
    }
    return { op: "remove", ...key, before: fingerprint(row.before), cause: cleanText(row.cause), proofs };
  }
  throw new RangeError("unknown delta operation");
}

export function readDeltaUnit(input: unknown): DeltaUnit {
  const row = values(input, ["type", "area", "revision", "from", "to", "base", "target", "units", "unit",
    "whole", "held", "changes", "digest"] as const);
  if (row.type !== "route-board-delta/1" || typeof row.whole !== "boolean") {
    throw new RangeError("delta unit schema invalid");
  }
  const units = integer(row.units, 1, DELTA_BUDGET.units, "delta unit count");
  const unit = integer(row.unit, 1, units, "delta unit index");
  const from = time(row.from);
  const to = integer(row.to, from + 1, 43_200, "delta end");
  if (!Array.isArray(row.changes) || row.changes.length > DELTA_BUDGET.changes) {
    throw new RangeError("delta change range invalid");
  }
  if (!Array.isArray(row.held) || row.held.length > DELTA_BUDGET.changes) {
    throw new RangeError("delta hold range invalid");
  }
  const held = row.held.map(readHold);
  if (held.some((item, i) => i !== 0 && held[i - 1].id >= item.id)) {
    throw new RangeError("delta holds are not sorted and unique");
  }
  if (held.length && (unit !== 1 || row.whole)) {
    throw new RangeError("delta holds belong to the first unit of an incomplete update");
  }
  if (!row.changes.length && held.length === 0) {
    throw new RangeError("an empty delta unit must declare holds");
  }
  const changes = row.changes.map(readDeltaChange);
  const seen = new Set<string>();
  for (const change of changes) {
    if (seen.has(change.id) || held.some(hold => hold.id === change.id)) {
      throw new RangeError("delta repeats a display");
    }
    seen.add(change.id);
  }
  const body = {
    type: "route-board-delta/1" as const,
    area: id(row.area),
    revision: revision(row.revision),
    from,
    to,
    base: fingerprint(row.base),
    target: fingerprint(row.target),
    units,
    unit,
    whole: row.whole,
    held,
    changes,
  };
  const expected = fingerprint(row.digest);
  if (deltaUnitDigest(body) !== expected) {
    throw new RangeError("delta unit fingerprint does not verify");
  }
  return { ...body, digest: expected };
}

function guideBody(scope: { area: string; revision: number; from: number; to: number; name: string | null;
  locales: Locale[] }, notices: PublicNotice[]) {
  if (!scope.name) {
    throw new RangeError("guide edition has no route name");
  }
  return { area: scope.area, revision: scope.revision, from: scope.from, to: scope.to,
    name: scope.name, locales: scope.locales, notices };
}

function sameNotices(left: readonly PublicNotice[], right: readonly PublicNotice[]) {
  return left.length === right.length
    && left.every((row, index) => noticeDigest(row) === noticeDigest(right[index]));
}

function unavailableCause(board: Board, row: PublicNotice) {
  return board.unavailable.find(item => item.display === row.display
    && (item.language === null || item.language === row.requested)) ?? null;
}

function unitFits(shape: Omit<DeltaUnit, "digest" | "changes" | "units">, changes: DeltaChange[]) {
  const candidate: DeltaUnit = { ...shape, units: DELTA_BUDGET.units, changes, digest: "0".repeat(64) };
  return Buffer.byteLength(JSON.stringify(candidate), "utf-8") <= FRAME_BUDGET.payload - UNIT_MARGIN;
}

function blockedFromUnits(units: readonly DeltaUnit[], reason: string): DeltaBlock[] {
  return units.flatMap(unit => unit.changes).map(change => ({ id: change.id, display: change.display,
    requested: change.requested, operation: change.op, reason }));
}

/**
 * Compare a published guide edition with a newly assembled board.
 *
 * Unchanged notices are kept untouched. Revised or added notices become `set`
 * changes that name the prior content they replace. A display that lost its
 * caption because the caption was returned or is stale is withdrawn. Every
 * other disappearance — conflicting event records, a closed stop, a stop moved
 * off the route, an awaiting or contested review — is held: the installed
 * qualified text stays in place and the plan is marked `whole: false`, so a
 * legal partial change can never be presented as a finished guide.
 */
export function planDelta(installed: Edition, next: Board): DeltaPlanResult {
  const listed = (cause: string): DeltaHold[] => installed.notices.map(row => ({ id: noticeKey(row),
    display: row.display, requested: row.requested, cause }));
  const refuse = (reason: string, blocked: DeltaHold[]): DeltaPlanResult => ({
    ok: false, reason, issues: next.issues, unavailable: next.unavailable, blocked,
  });
  if (installed.area !== next.area || installed.revision !== next.revision || installed.from !== next.from
      || installed.to !== next.to) {
    const cause = "installed edition uses a different board scope";
    return refuse(cause, listed(cause));
  }
  if (next.issues.length || !next.name) {
    const cause = next.issues.join("; ") || "guide edition is unresolved";
    return refuse(cause, listed(cause));
  }
  if (next.name !== installed.name) {
    const cause = "route name changed; a full edition is required";
    return refuse(cause, listed(cause));
  }
  if (next.locales.some(lang => !installed.locales.includes(lang))) {
    const cause = "language selection was added; a full edition is required";
    return refuse(cause, listed(cause));
  }
  const prior = new Map(installed.notices.map(row => [noticeKey(row), row]));
  const present = new Map(next.notices.map(row => [noticeKey(row), row]));
  const keys = Array.from(new Set([...prior.keys(), ...present.keys()])).sort();
  const changes: DeltaChange[] = [];
  const withdrawn: DeltaWithdrawal[] = [];
  const held: DeltaHold[] = [];
  const counts = { added: 0, revised: 0, removed: 0 };
  let kept = 0;
  for (const key of keys) {
    const before = prior.get(key);
    const after = present.get(key);
    if (before && after) {
      const priorDigest = noticeDigest(before);
      if (priorDigest === noticeDigest(after)) {
        kept++;
        continue;
      }
      changes.push({ op: "set", id: key, display: after.display, requested: after.requested,
        before: priorDigest, notice: after });
      counts.revised++;
      continue;
    }
    if (after) {
      changes.push({ op: "set", id: key, display: after.display, requested: after.requested,
        before: null, notice: after });
      counts.added++;
      continue;
    }
    if (before) {
      const reason = unavailableCause(next, before);
      if (reason && !outdated(reason.cause)) {
        held.push({ id: key, display: before.display, requested: before.requested, cause: reason.cause });
        continue;
      }
      const cause = reason?.cause ?? "not on the current guide";
      changes.push({ op: "remove", id: key, display: before.display, requested: before.requested,
        before: noticeDigest(before), cause, proofs: reason?.proofs ?? before.witnesses });
      withdrawn.push({ id: key, display: before.display, requested: before.requested, cause });
      counts.removed++;
    }
  }
  for (const row of next.unavailable) {
    for (const language of row.language ? [row.language] : next.locales) {
      const key = row.display + "/" + language;
      if (prior.has(key) || present.has(key) || held.some(item => item.id === key)) {
        continue;
      }
      held.push({ id: key, display: row.display, requested: language, cause: row.cause });
    }
  }
  held.sort((a, b) => a.id.localeCompare(b.id, "en"));
  const whole = held.length === 0;
  const patched = new Map(prior);
  for (const change of changes) {
    if (change.op === "set") {
      patched.set(change.id, change.notice);
    } else {
      patched.delete(change.id);
    }
  }
  if (!patched.size) {
    return refuse("no qualified notices remain", held);
  }
  const rebuiltRows = orderNotices(Array.from(patched.values()), next.locales);
  if (whole && !sameNotices(rebuiltRows, orderNotices(next.notices, next.locales))) {
    return refuse("delta changes do not reproduce the new guide", held);
  }
  let targetBody;
  try {
    targetBody = guideBody(next, rebuiltRows);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return refuse(error.message, held);
  }
  let target: Edition;
  try {
    target = readEdition({ type: "route-board/1", ...targetBody, digest: editionDigest(targetBody) });
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return refuse(error.message, held);
  }
  const base = installed.digest;
  if (changes.length === 0 && whole) {
    return { ok: true, plan: { area: next.area, revision: next.revision, from: next.from, to: next.to,
      base, target: target.digest, units: [], unchanged: true, whole: true, kept: installed.notices.length,
      counts, withdrawn: [], held: [] } };
  }
  // The first unit also carries the held list, so it must be sized with those
  // holds present; later units carry no holds.
  const shape = { type: "route-board-delta/1" as const,
    area: next.area, revision: next.revision, from: next.from, to: next.to,
    base, target: target.digest, unit: 1, whole, held };
  const firstShape = { ...shape, held };
  const laterShape = { ...shape, held: [] };
  const oversized = changes.find(change => !unitFits(firstShape, [change])
    && !unitFits(laterShape, [change]));
  if (oversized) {
    return refuse("a change exceeds one transfer unit",
      [{ id: oversized.id, display: oversized.display, requested: oversized.requested,
        cause: "change exceeds one transfer unit" }, ...held]);
  }
  if (!unitFits(firstShape, [])) {
    return refuse("held displays exceed one transfer unit", held);
  }
  if (changes.length > DELTA_BUDGET.changes) {
    return refuse("too many changed notices for one delta", held);
  }
  const groups: DeltaChange[][] = [];
  let group: DeltaChange[] = [];
  for (const change of changes) {
    const sizing = groups.length === 0 ? firstShape : laterShape;
    if (group.length && !unitFits(sizing, [...group, change])) {
      groups.push(group);
      group = [];
    }
    group.push(change);
  }
  if (group.length) {
    groups.push(group);
  }
  if (!groups.length) {
    groups.push([]);
  }
  // Holds can crowd out the first unit entirely; then the first unit carries
  // only the held list and every change moves to the following units.
  if (!unitFits(firstShape, groups[0])) {
    groups.unshift([]);
  }
  if (groups.length > DELTA_BUDGET.units) {
    return refuse("delta needs too many transfer units", held);
  }
  const units = groups.map((items, index): DeltaUnit => {
    const body = {
      type: "route-board-delta/1" as const,
      area: next.area,
      revision: next.revision,
      from: next.from,
      to: next.to,
      base,
      target: target.digest,
      units: groups.length,
      unit: index + 1,
      whole,
      held: index === 0 ? held : [],
      changes: items,
    };
    const unit = { ...body, digest: deltaUnitDigest(body) };
    if (encodeFrame(unit).length > DELTA_BUDGET.packet) {
      throw new RangeError("delta unit exceeds the transfer packet budget");
    }
    return unit;
  });
  return { ok: true, plan: { area: next.area, revision: next.revision, from: next.from, to: next.to,
    base, target: target.digest, units, unchanged: false, whole, kept, counts, withdrawn, held } };
}

/** Split units into independently deliverable packets, each at most 256 KiB. */
export function encodeDelta(units: readonly DeltaUnit[]): Buffer[] {
  const packets: Buffer[] = [];
  let frames: Buffer[] = [];
  let used = 0;
  for (const unit of units) {
    const frame = encodeFrame(unit);
    if (frame.length > DELTA_BUDGET.packet) {
      throw new RangeError("delta unit exceeds the transfer packet budget");
    }
    if (used + frame.length > DELTA_BUDGET.packet) {
      packets.push(Buffer.concat(frames));
      frames = [];
      used = 0;
    }
    frames.push(frame);
    used += frame.length;
  }
  if (frames.length) {
    packets.push(Buffer.concat(frames));
  }
  return packets;
}

export interface DeltaRejection {
  source: string;
  ordinal?: number;
  reason: string;
}

export interface DeltaReceiver {
  installed: Edition | null;
  units: Map<number, DeltaUnit>;
  rejected: DeltaRejection[];
  duplicates: number;
  conflicts: number;
  issues: number;
}

export function openReceiver(installed: Edition | null): DeltaReceiver {
  return { installed, units: new Map(), rejected: [], duplicates: 0, conflicts: 0, issues: 0 };
}

function binding(unit: DeltaUnit) {
  return [unit.area, unit.revision, unit.from, unit.to, unit.base, unit.target, unit.units].join("/");
}

function expectedBinding(state: DeltaReceiver) {
  for (const unit of state.units.values()) {
    return binding(unit);
  }
  return null;
}

type Outcome = { state: "applied" } | { state: "repeated" } | { state: "blocked"; reason: string };

/**
 * Apply one change to a working copy of the notice set. The declared prior
 * fingerprint makes this idempotent: content that already equals the new
 * notice (or an already withdrawn display) is reported as repeated instead of
 * being applied twice, and a mismatched baseline is blocked instead of
 * overwriting text.
 */
function applyChange(notices: Map<string, PublicNotice>, change: DeltaChange): Outcome {
  const current = notices.get(change.id);
  if (change.op === "set") {
    if (current && noticeDigest(current) === noticeDigest(change.notice)) {
      return { state: "repeated" };
    }
    if (change.before === null) {
      if (current) {
        return { state: "blocked", reason: "a notice is already installed" };
      }
    } else if (!current) {
      return { state: "blocked", reason: "the notice to replace is not installed" };
    } else if (noticeDigest(current) !== change.before) {
      return { state: "blocked", reason: "current content differs from the declared baseline" };
    }
    notices.set(change.id, change.notice);
    return { state: "applied" };
  }
  if (!current) {
    return { state: "repeated" };
  }
  if (noticeDigest(current) !== change.before) {
    return { state: "blocked", reason: "current content differs from the declared baseline" };
  }
  notices.delete(change.id);
  return { state: "applied" };
}

export interface ReceiveSummary {
  accepted: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  received: number;
}

/**
 * Stage one delivery packet. A unit is keyed by its declared index and must be
 * identical to a repeat, so a retransmitted packet cannot apply a change twice.
 * An arbitrary byte split or a packet with a shortened tail ends in a framing
 * issue and a missing unit, never in a half-applied change. Nothing is applied
 * here: settle() commits against a verified baseline in one step.
 */
export function receivePacket(state: DeltaReceiver, packet: FrameRead): ReceiveSummary {
  state.issues += packet.totalIssues;
  const bound = expectedBinding(state);
  const summary: ReceiveSummary = { accepted: 0, duplicates: 0, conflicts: 0, rejected: 0,
    received: state.units.size };
  for (const frame of packet.frames) {
    let unit: DeltaUnit;
    try {
      unit = readDeltaUnit(frame.value);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      state.rejected.push({ source: frame.source, ordinal: frame.ordinal, reason: error.message });
      summary.rejected++;
      continue;
    }
    if (bound !== null && binding(unit) !== bound) {
      state.rejected.push({ source: frame.source, ordinal: frame.ordinal, reason: "delta unit belongs to another update" });
      summary.rejected++;
      continue;
    }
    const known = state.units.get(unit.unit);
    if (known) {
      if (known.digest === unit.digest) {
        state.duplicates++;
        summary.duplicates++;
      } else {
        state.conflicts++;
        summary.conflicts++;
        state.rejected.push({ source: frame.source, ordinal: frame.ordinal,
          reason: "two different versions of unit " + unit.unit });
        summary.rejected++;
      }
      continue;
    }
    if (state.units.size >= DELTA_BUDGET.units) {
      state.rejected.push({ source: frame.source, ordinal: frame.ordinal, reason: "delta unit budget exceeded" });
      summary.rejected++;
      continue;
    }
    state.units.set(unit.unit, unit);
    summary.accepted++;
  }
  summary.received = state.units.size;
  return summary;
}

export interface DeltaBlock {
  id: string;
  display: string;
  requested: Locale;
  operation: DeltaChange["op"] | "hold";
  reason: string;
}

export interface DeltaReport {
  status: "complete" | "partial" | "baseline" | "unconfirmed" | "invalid" | "empty";
  /** The rebuilt guide is fully qualified: target reached and nothing withdrawn. */
  complete: boolean;
  /** The returned edition now equals the delta target; a resend is a no-op. */
  applied: boolean;
  /** Declared by the sender: no display had to be held back. */
  whole: boolean;
  reason: string | null;
  installed: string | null;
  base: string | null;
  target: string | null;
  /** Digest of the edition the receiver stays on when nothing was applied. */
  digest: string | null;
  units: { total: number | null; received: number; missing: number[] };
  /** Changes committed by this call. */
  changes: number;
  /** Changes that were already in their intended state. */
  repeated: number;
  kept: number;
  withdrawn: DeltaWithdrawal[];
  blocked: DeltaBlock[];
  duplicates: number;
  conflicts: number;
  issues: number;
  edition?: Edition;
}

function holdBlocks(held: readonly DeltaHold[], reason: string): DeltaBlock[] {
  return held.map(hold => ({ id: hold.id, display: hold.display, requested: hold.requested,
    operation: "hold" as const, reason: hold.cause || reason }));
}

/**
 * Fold the staged units into the installed edition in one transaction. Nothing
 * is installed unless every declared unit arrived, no change was blocked, no
 * conflicting unit version appeared and the rebuilt edition hash equals the
 * delta target. Holds and missing units keep a legitimate partial update out of
 * "complete"; a change that is already satisfied counts as repeated, so a
 * resend cannot apply it twice.
 */
export function settle(state: DeltaReceiver): DeltaReport {
  const units = Array.from(state.units.values()).sort((a, b) => a.unit - b.unit);
  const common = { duplicates: state.duplicates, conflicts: state.conflicts, issues: state.issues };
  if (!units.length) {
    return { status: "empty", complete: false, applied: false, whole: false, repeated: 0,
      reason: "no delta unit received", installed: state.installed?.digest ?? null,
      base: null, target: null, digest: state.installed?.digest ?? null,
      units: { total: null, received: 0, missing: [] }, changes: 0, kept: 0,
      withdrawn: [], blocked: [], ...common };
  }
  const head = units[0];
  const total = head.units;
  const present = new Set(units.map(unit => unit.unit));
  const missing = Array.from({ length: total }, (_, i) => i + 1).filter(index => !present.has(index));
  const held = head.whole ? [] : head.held;
  const changes = units.flatMap(unit => unit.changes);
  const baseReport = {
    installed: state.installed?.digest ?? null,
    base: head.base,
    target: head.target,
    units: { total, received: state.units.size, missing },
    ...common,
  };
  if (!state.installed) {
    return { status: "unconfirmed", complete: false, applied: false, whole: head.whole, repeated: 0,
      reason: "baseline edition is not confirmed", digest: null, changes: 0, kept: 0, withdrawn: [],
      blocked: [...blockedFromUnits(units, "baseline edition is not confirmed"),
        ...holdBlocks(held, "baseline edition is not confirmed")], ...baseReport };
  }
  const installed = state.installed;
  if (installed.digest !== head.base && installed.digest !== head.target) {
    return { status: "baseline", complete: false, applied: false, whole: head.whole, repeated: 0,
      reason: "installed edition does not match the delta baseline", digest: installed.digest,
      changes: 0, kept: 0, withdrawn: [],
      blocked: [...blockedFromUnits(units, "installed edition does not match the delta baseline"),
        ...holdBlocks(held, "installed edition does not match the delta baseline")], ...baseReport };
  }
  const alreadyApplied = installed.digest === head.target;
  const notices = new Map(installed.notices.map(row => [noticeKey(row), row]));
  const applied: string[] = [];
  const withdrawn: DeltaWithdrawal[] = [];
  const blocked: DeltaBlock[] = [];
  let repeated = 0;
  for (const change of changes) {
    const outcome = applyChange(notices, change);
    if (outcome.state === "blocked") {
      blocked.push({ id: change.id, display: change.display, requested: change.requested,
        operation: change.op, reason: outcome.reason });
    } else if (outcome.state === "repeated") {
      repeated++;
    } else {
      applied.push(change.id);
      if (change.op === "remove") {
        withdrawn.push({ id: change.id, display: change.display, requested: change.requested, cause: change.cause });
      }
    }
  }
  const rows = orderNotices(Array.from(notices.values()), installed.locales);
  const digest = rows.length ? editionDigest(guideBody(installed, rows)) : null;
  const kept = installed.notices.filter(row => {
    const current = notices.get(noticeKey(row));
    return current !== undefined && noticeDigest(current) === noticeDigest(row);
  }).length;
  if (missing.length) {
    return { status: "partial", complete: false, applied: false, whole: head.whole, repeated,
      reason: "delta units are missing", digest: installed.digest, changes: 0, kept,
      withdrawn: [], blocked: [...blocked, ...holdBlocks(held, "delta units are missing")], ...baseReport };
  }
  if (state.conflicts) {
    return { status: "invalid", complete: false, applied: false, whole: head.whole, repeated,
      reason: "conflicting unit versions received", digest: installed.digest, changes: 0, kept,
      withdrawn: [], blocked, ...baseReport };
  }
  if (blocked.length || digest !== head.target) {
    return { status: "invalid", complete: false, applied: false, whole: head.whole, repeated,
      reason: blocked.length ? "some changes do not match the installed baseline"
        : "rebuilt edition does not match the delta target",
      digest: installed.digest, changes: 0, kept, withdrawn: [], blocked, ...baseReport };
  }
  if (!rows.length) {
    return { status: "invalid", complete: false, applied: false, whole: head.whole, repeated,
      reason: "no qualified notices remain", digest: installed.digest, changes: 0, kept,
      withdrawn: [], blocked, ...baseReport };
  }
  let edition: Edition;
  try {
    edition = readEdition({ type: "route-board/1", ...guideBody(installed, rows), digest });
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { status: "invalid", complete: false, applied: false, whole: head.whole, repeated,
      reason: error.message, digest: installed.digest, changes: 0, kept, withdrawn: [],
      blocked, ...baseReport };
  }
  // Reaching the target is not the same as a fully qualified guide: a
  // withdrawn caption leaves a real gap that the report must keep visible, and
  // a resend of the same delta must report the same gap.
  const removals = changes.filter((change): change is Extract<DeltaChange, { op: "remove" }> =>
    change.op === "remove").map(change => ({ id: change.id, display: change.display,
    requested: change.requested, cause: change.cause }));
  const qualified = head.whole && removals.length === 0;
  const reason = removals.length ? "some captions were withdrawn"
    : !head.whole ? "some displays could not be updated"
    : alreadyApplied && applied.length === 0 ? "delta was already applied" : null;
  return { status: qualified ? "complete" : "partial", complete: qualified, applied: true,
    whole: head.whole, reason,
    digest, changes: applied.length, repeated, kept, withdrawn: removals,
    blocked: head.whole ? [] : [...blocked, ...holdBlocks(held, "some displays could not be updated")],
    edition, ...baseReport };
}

export function applyDelta(installed: Edition | null, packets: readonly FrameRead[]): DeltaReport {
  const state = openReceiver(installed);
  for (const packet of packets) {
    receivePacket(state, packet);
  }
  return settle(state);
}
