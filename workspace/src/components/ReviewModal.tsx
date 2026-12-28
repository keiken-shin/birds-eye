import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Lock, RefreshCw, Square, SquareCheck, Undo2 } from "lucide-react";
import { formatBytes, formatCount, lastSegment } from "@bridge/domain";
import {
  buildCleanupPlan,
  executeCleanupPlan,
  recentlyCleaned,
  trashFiles,
  REASON_LABELS,
  type NativeCleanupCandidate,
  type NativeTrashFailure,
} from "@bridge/nativeClient";
import { ALL_CLEANUP_REASONS, untouchedSince } from "../lib/recommendations";
import { useIndexData } from "../state/indexData";
import { useWorkspace } from "../state/workspaceStore";
import { OverlayShell } from "./ui/OverlayShell";
import { Button } from "./ui/Button";
import { Card, SectionLabel } from "./ui/Card";
import { Tag, VerdictTag } from "./ui/Chip";

const RETENTION_DAYS = 30;
const CANDIDATE_CAP = 200;

/** Drop staged paths that are descendants of another staged path, so plans don't overlap. */
function nonOverlapping(paths: string[]): string[] {
  return paths.filter(
    (p) => !paths.some((q) => q !== p && (p.startsWith(q + "/") || p.startsWith(q + "\\")))
  );
}

/** Whether `path` is `prefix` itself or lives underneath it. */
function isUnder(path: string, prefix: string) {
  return path === prefix || path.startsWith(prefix + "/") || path.startsWith(prefix + "\\");
}

type PlanState = {
  planIds: number[];
  candidates: NativeCleanupCandidate[];
  totalBytes: number;
};

const reasonsOf = (failed: NativeTrashFailure[], between: string) =>
  failed
    .slice(0, 3)
    .map((f) => `${lastSegment(f.path)}: ${f.reason}`)
    .join(between) + (failed.length > 3 ? `${between}And ${formatCount(failed.length - 3)} more` : "");

export function ReviewModal() {
  const { review, staged, reviewPaths, closeReview, toggleStaged, setUndo, indexPath } =
    useWorkspace();
  /**
   * What this review covers. The desk is durable now, so a confirmed clean must
   * take off exactly what it reviewed and leave the rest — parked items, their
   * groups, everything held back. Clearing the whole desk here (which is what
   * this did) meant one routine clean destroyed a person's entire arrangement
   * as a side effect: the files were gated, their organisation was not.
   */
  const inReview = useMemo(
    () => (reviewPaths ? staged.filter((s) => reviewPaths.includes(s.path)) : staged),
    [staged, reviewPaths]
  );
  const { refreshData } = useIndexData();
  const [plan, setPlan] = useState<PlanState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Files the copy check kept. The person can still remove them. */
  const [kept, setKept] = useState<NativeTrashFailure[]>([]);
  const [working, setWorking] = useState(false);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrides, setOverrides] = useState<Set<string>>(new Set());
  const reqId = useRef(0);

  useEffect(() => {
    if (review !== "clean" || !indexPath) {
      setError(null);
      setKept([]);
      return;
    }
    const id = ++reqId.current;
    // The last message stays: this also runs after a removal that went half way,
    // and what is still here must be on the screen then.
    setLoading(true);
    setPlan(null);
    setOverrideOpen(false);
    setOverrides(new Set());

    void (async () => {
      try {
        const targets = nonOverlapping(inReview.map((s) => s.path));
        // Two different things get staged, and they mean different things.
        //
        // A folder is a scope: "everything safe under here", which is a path
        // prefix and stays one. A file the person picked out one at a time is a
        // selection, and the plan records those ids so execution acts on the
        // rows that were reviewed rather than on whatever the scope matches by
        // the time the button is pressed. Files with no index row (nothing
        // produces one today, but the type allows it) fall back to the prefix
        // form, which is exactly the old behaviour.
        const stagedByPath = new Map(inReview.map((s) => [s.path, s]));
        const pickedIds = targets
          .map((p) => stagedByPath.get(p))
          .filter((s) => s?.kind === "file" && s.fileId != null)
          .map((s) => s!.fileId!);
        const pickedPaths = new Set(
          targets.filter((p) => {
            const s = stagedByPath.get(p);
            return s?.kind === "file" && s.fileId != null;
          })
        );

        const requests = targets
          .filter((p) => !pickedPaths.has(p))
          .map((pathPrefix) =>
            buildCleanupPlan(indexPath, { reasons: ALL_CLEANUP_REASONS, maxSize: null, pathPrefix })
          );
        if (pickedIds.length) {
          requests.push(
            buildCleanupPlan(indexPath, {
              reasons: ALL_CLEANUP_REASONS,
              maxSize: null,
              pathPrefix: null,
              fileIds: pickedIds,
            })
          );
        }
        const responses = await Promise.all(requests);
        if (id !== reqId.current) return;
        const seen = new Set<string>();
        const candidates: NativeCleanupCandidate[] = [];
        for (const r of responses) {
          for (const c of r.candidates) {
            if (seen.has(c.path)) continue;
            seen.add(c.path);
            candidates.push(c);
          }
        }
        setPlan({
          planIds: responses.map((r) => r.plan_id),
          candidates,
          totalBytes: candidates.reduce((s, c) => s + Math.max(0, c.size), 0),
        });
      } catch (e) {
        if (id === reqId.current) setError(String(e));
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    })();
  }, [review, indexPath, inReview]);

  if (review !== "clean") return null;

  const count = plan?.candidates.length ?? 0;
  const totalBytes = plan?.totalBytes ?? 0;
  // Honest partition: a staged item is held back when re-verification yielded no
  // plan candidates for it — every protected item (the backend hard-excludes
  // those), plus anything else the safety predicate declined.
  const heldBack = plan
    ? inReview.filter(
        (s) => s.verdict === "protected" || !plan.candidates.some((c) => isUnder(c.path, s.path))
      )
    : [];
  const overriddenItems = heldBack.filter((s) => overrides.has(s.path));
  const overrideCount = overriddenItems.length;
  const overrideBytes = overriddenItems.reduce((sum, s) => sum + Math.max(0, s.bytes), 0);
  const totalItems = count + overrideCount;
  const skeletonRows = Math.min(3, Math.max(2, inReview.length));

  const toggleOverride = (path: string) =>
    setOverrides((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  /** Take off the desk exactly what was reviewed and is gone: never the rest of
   *  the desk, and never something that is still on the disk. */
  const settle = async (reviewed: typeof inReview, failed: NativeTrashFailure[]) => {
    const here = new Set(failed.map((f) => f.path));
    for (const item of reviewed) if (!here.has(item.path)) toggleStaged(item);
    setKept(failed.filter((f) => f.can_confirm));
    const stuck = failed.filter((f) => !f.can_confirm);
    if (stuck.length > 0) {
      setError(`${formatCount(stuck.length)} could not be removed. ${reasonsOf(stuck, " · ")}`);
    }
    if (failed.length === 0) closeReview();
    await refreshData();
  };

  const removeKept = async () => {
    if (!indexPath || working) return;
    setWorking(true);
    setError(null);
    try {
      const paths = kept.map((f) => f.path);
      const { failed } = await trashFiles(paths, indexPath, true);
      await settle(inReview.filter((s) => paths.includes(s.path)), failed);
    } catch (e) {
      setError(String(e));
    } finally {
      setWorking(false);
    }
  };

  const confirm = async () => {
    if (!indexPath || !plan || working) return;
    if (count === 0 && overrideCount === 0) return;
    setWorking(true);
    setError(null);
    setKept([]);
    try {
      // 1. Plan candidates go through the audited quarantine flow, as today.
      let freed = 0;
      let entryIds: number[] = [];
      if (count > 0) {
        for (const planId of plan.planIds) {
          const result = await executeCleanupPlan(indexPath, planId, RETENTION_DAYS);
          freed += result.bytes_cleaned;
        }
        // Recover the cleanup-log entry ids we just created, for one-click Undo.
        const log = await recentlyCleaned(indexPath, 500, 0);
        const planSet = new Set(plan.planIds);
        entryIds = log
          .filter((e) => planSet.has(e.cleanup_plan_id) && e.restore_status === "in_recycle_bin")
          .map((e) => e.id);
      }

      // 2. What the person picked by hand goes to the recycle bin.
      const failed =
        overrideCount > 0
          ? (await trashFiles(overriddenItems.map((s) => s.path), indexPath)).failed
          : [];
      // Undo covers only the audited cleanup-log entries. Files picked by hand
      // are restored from the Windows Recycle Bin, not from here.
      if (entryIds.length > 0 || freed > 0) setUndo({ kind: "clean", entryIds, freed });
      await settle(inReview, failed);
    } catch (e) {
      setError(String(e));
    } finally {
      setWorking(false);
    }
  };

  const close = () => {
    if (!working) closeReview();
  };

  return (
    <OverlayShell
      title="Review before cleaning"
      meta={
        plan
          ? `${formatCount(totalItems)} ${totalItems === 1 ? "item" : "items"} · ${formatBytes(totalBytes + overrideBytes)}`
          : undefined
      }
      width={580}
      locked={working}
      onClose={close}
      footer={
        <div className="flex items-center gap-2.5">
          <span className="flex min-w-0 items-center gap-1.5 text-105 text-dim">
            <Undo2 size={12} className="flex-none" aria-hidden />
            <span className="truncate">
              Undo anytime · restorable {RETENTION_DAYS} days from Recently cleaned
            </span>
          </span>
          <Button variant="ghost" className="ml-auto flex-none" disabled={working} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            className="flex-none"
            disabled={working || loading || !plan || (count === 0 && overrideCount === 0)}
            onClick={() => void confirm()}
          >
            {working ? (
              count > 0 ? (
                "Quarantining…"
              ) : (
                "Recycling…"
              )
            ) : overrideCount > 0 ? (
              count > 0 ? (
                <>
                  Quarantine <span className="mono">{formatBytes(totalBytes)}</span> · Recycle{" "}
                  <span className="mono">{formatBytes(overrideBytes)}</span>
                </>
              ) : (
                <>
                  Recycle <span className="mono">{formatBytes(overrideBytes)}</span>
                </>
              )
            ) : (
              <>
                Quarantine <span className="mono">{formatBytes(totalBytes)}</span>
              </>
            )}
            <ArrowRight size={14} aria-hidden />
          </Button>
        </div>
      }
    >
      <div className="flex items-center gap-2 border-b border-line bg-primary-wash px-4.5 py-2.5 text-115 text-primary-ink">
        <RefreshCw size={13} className="flex-none" aria-hidden />
        {loading
          ? "Bird's Eye is checking every staged item again — anything it won't touch is held back."
          : "Bird's Eye checked every staged item just now — anything it won't touch is held back."}
      </div>

      <div className="px-4.5 py-3.5">
        {loading && (
          <>
            <SectionLabel className="mb-2.5">Will be removed</SectionLabel>
            <div className="flex flex-col gap-2" aria-hidden>
              {Array.from({ length: skeletonRows }, (_, i) => (
                <Card
                  key={i}
                  className="flex items-center gap-2.5 px-3 py-2.5"
                  style={{ animation: `bePulse 1.6s ease ${i * 0.18}s infinite` }}
                >
                  <span className="h-[15px] w-[15px] flex-none rounded-[4px] bg-raised" />
                  <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <span className="h-2.5 w-1/2 rounded-full bg-raised" />
                    <span className="h-2 w-1/3 rounded-full bg-raised" />
                  </span>
                  <span className="h-2.5 w-[46px] flex-none rounded-full bg-raised" />
                </Card>
              ))}
            </div>
            <div className="mt-2.5 text-105 text-dim">Checking each one against the safety rules…</div>
          </>
        )}

        {!loading && error && !plan && <div className="py-6 text-center text-12 text-danger">{error}</div>}

        {!loading && plan && (
          <>
            {error ? (
              <div className="mb-3 rounded-[9px] border border-danger/40 bg-danger/10 px-3 py-2 text-115 text-danger">
                {error}
              </div>
            ) : null}

            {kept.length > 0 ? (
              <div
                role="alert"
                className="mb-3 flex items-center gap-3 rounded-[9px] border border-line-strong bg-raised px-3 py-2.5 text-115 text-ink-soft"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-125 text-ink">
                    Kept {formatCount(kept.length)} {kept.length === 1 ? "file" : "files"}
                  </div>
                  <div className="mt-0.5 break-words">{reasonsOf(kept, ". ")}.</div>
                </div>
                <Button variant="ghost" size="sm" className="flex-none" disabled={working} onClick={() => void removeKept()}>
                  Remove {kept.length === 1 ? "it" : "them"} too
                </Button>
              </div>
            ) : null}

            <SectionLabel className="mb-2.5">Will be removed</SectionLabel>
            {count === 0 ? (
              <div className="mb-4 text-12 text-faint">
                Nothing here passed the safety checks.
              </div>
            ) : (
              <div className="mb-4.5 flex flex-col gap-2">
                {plan.candidates.slice(0, CANDIDATE_CAP).map((c) => (
                  <Card key={c.path} className="flex items-center gap-2.5 px-3 py-2.5">
                    <SquareCheck size={15} className="flex-none text-primary" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-13 text-ink" title={c.path}>
                        {lastSegment(c.path)}
                      </div>
                      <div className="mt-px text-105 text-dim">
                        {REASON_LABELS[c.reason] ?? c.reason} ·{" "}
                        {untouchedSince(c.modified_at) ?? "date unknown"}
                      </div>
                    </div>
                    <VerdictTag verdict={c.reason === "finished-project-cruft" ? "review" : "safe"} />
                    <span className="mono w-[62px] flex-none text-right text-125 text-ink-soft">
                      {formatBytes(Math.max(0, c.size))}
                    </span>
                  </Card>
                ))}
                {count > CANDIDATE_CAP ? (
                  <div className="mono px-1 text-105 text-dim">
                    +{formatCount(count - CANDIDATE_CAP)} more — all included in this plan
                  </div>
                ) : null}
              </div>
            )}

            {heldBack.length > 0 ? (
              <>
                <SectionLabel className="mb-2.5">
                  <span className="text-protected-tx">Held back — Bird's Eye won't touch these</span>
                </SectionLabel>
                <div className="mb-2.5 flex flex-col gap-2">
                  {heldBack.map((s) => (
                    <div
                      key={s.path}
                      className="rounded-xl border border-protected-bd bg-protected-bg px-3 py-2.5 text-protected-tx"
                    >
                      <div className="flex items-center gap-2.5">
                        <Lock size={13} className="flex-none" aria-hidden />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-125">{s.name}</div>
                          <div className="mono truncate text-9 opacity-70" title={s.path}>
                            {s.path}
                          </div>
                        </div>
                        <VerdictTag verdict={s.verdict} />
                        <span className="mono w-[62px] flex-none text-right text-125">
                          {formatBytes(Math.max(0, s.bytes))}
                        </span>
                      </div>
                      {/* "Don't touch" is never shown without the reason. */}
                      <div className="mt-1 pl-[23px] text-105 opacity-80">
                        {s.verdict === "protected"
                          ? s.reason
                            ? `Bird's Eye won't remove this — ${REASON_LABELS[s.reason] ?? s.reason}`
                            : "Bird's Eye won't remove this — it's in use, a system folder, or you pinned it"
                          : s.kind === "file"
                            ? "Bird's Eye has no reason of its own to remove this file"
                            : "Nothing inside this folder is safe to delete"}
                      </div>
                    </div>
                  ))}
                </div>

                {!overrideOpen ? (
                  <div className="mb-4.5">
                    <Button variant="ghost" size="sm" disabled={working} onClick={() => setOverrideOpen(true)}>
                      Remove anyway…
                    </Button>
                  </div>
                ) : (
                  <div className="mb-4.5 flex flex-col gap-2">
                    <div className="text-105 leading-relaxed text-dim">
                      Bird's Eye found no reason why these are safe to remove, so this is your choice. Files go to the Windows Recycle Bin;
                      restore them from there, not from Recently cleaned.
                    </div>
                    {heldBack.map((s) => {
                      const checked = overrides.has(s.path);
                      return (
                        <button
                          key={s.path}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          disabled={working}
                          onClick={() => toggleOverride(s.path)}
                          className={`flex items-center gap-2.5 rounded-[9px] border px-3 py-2 text-left transition-colors ${
                            checked
                              ? "border-danger/50 bg-danger/10"
                              : "border-line-modal hover:border-line-strong"
                          }`}
                        >
                          {checked ? (
                            <SquareCheck size={15} className="flex-none text-danger" aria-hidden />
                          ) : (
                            <Square size={15} className="flex-none text-faint" aria-hidden />
                          )}
                          <span className="min-w-0 flex-1 truncate text-125 text-ink" title={s.path}>
                            Remove {s.name} — <span className="mono">{formatBytes(Math.max(0, s.bytes))}</span>
                          </span>
                          {checked ? <Tag tone="red">Recycle bin</Tag> : null}
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            ) : null}

            <SectionLabel className="mb-2.5">Disposal mode</SectionLabel>
            <div className="flex gap-2.5">
              <button
                type="button"
                role="radio"
                aria-checked="true"
                className="flex-1 rounded-[9px] border border-safe-bd bg-primary-dim px-3 py-2.5 text-left text-primary-ink"
              >
                <div className="text-125 font-medium">Quarantine</div>
                <div className="mt-0.5 text-105 opacity-80">
                  recoverable {RETENTION_DAYS} days · default
                </div>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked="false"
                disabled
                className="flex-1 rounded-[9px] border border-line-modal px-3 py-2.5 text-left opacity-50"
              >
                <div className="flex items-center gap-1.5">
                  <span className="text-125 text-muted">Delete permanently</span>
                  <Tag>coming soon</Tag>
                </div>
                <div className="mt-0.5 text-105 text-dim">frees space immediately</div>
              </button>
            </div>
          </>
        )}
      </div>
    </OverlayShell>
  );
}
