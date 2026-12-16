import fs from "node:fs";
import path from "node:path";
import { extractAsbToken } from "./browser.js";
import { ensureDir } from "./config.js";

export interface QueueAssetLike {
  index: number;
  type: "image" | "video";
  title: string;
  mediaId?: string;
  thumbnailUrl?: string;
  isGenerating: boolean;
  statusText?: string;
}

export interface AssetBaselineSnapshot {
  mediaIds: string[];
  asbTokens: string[];
  thumbnailUrls: string[];
  countOfType: number;
}

export interface ProjectWaveRecord {
  waveId: string;
  expectedType: "image" | "video";
  createdAt: string;
  baseline: AssetBaselineSnapshot;
}

export interface ProjectQueueJobRecord {
  jobId: string;
  waveId: string;
  seq: number;
  expectedType: "image" | "video";
  expectedCount: number;
  slotOffset: number;
  createdAt: string;
  status: "active" | "completed" | "timeout" | "error";
  promptSnippet?: string;
  trackedMediaIds?: string[];
  claimedMediaIds: string[];
  claimedAsbTokens: string[];
  completedAt?: string;
}

export interface ProjectQueueState {
  version: 1;
  projectId: string;
  nextSeq: number;
  waves: ProjectWaveRecord[];
  jobs: ProjectQueueJobRecord[];
}

export interface JobResolutionResult<T extends QueueAssetLike = QueueAssetLike> {
  status: "waiting" | "generating" | "ready" | "partial_failed";
  readyAssets: T[];
  generatingCount: number;
  allOfTypeGeneratingCount: number;
  attributionMode: "tracked_ids" | "wave_slot" | "fallback_unclaimed" | "baseline_diff";
  warning?: string;
}

const WAVE_RETENTION_MS = 2 * 60 * 60 * 1000; // 2 hours

export function buildAssetBaselineSnapshot(
  assets: QueueAssetLike[],
  expectedType: "image" | "video",
): AssetBaselineSnapshot {
  const mediaIds = new Set<string>();
  const asbTokens = new Set<string>();
  const thumbnailUrls = new Set<string>();

  for (const a of assets) {
    if (a.mediaId) mediaIds.add(a.mediaId.toLowerCase());
    const token = extractAsbToken(a.thumbnailUrl);
    if (token) asbTokens.add(token);
    if (a.thumbnailUrl) thumbnailUrls.add(a.thumbnailUrl);
  }

  return {
    mediaIds: Array.from(mediaIds),
    asbTokens: Array.from(asbTokens),
    thumbnailUrls: Array.from(thumbnailUrls),
    countOfType: assets.filter((a) => a.type === expectedType).length,
  };
}

export function assetMatchesBaseline(asset: QueueAssetLike, baseline: AssetBaselineSnapshot): boolean {
  if (asset.mediaId) {
    const idLower = asset.mediaId.toLowerCase();
    if (baseline.mediaIds.some((id) => id.toLowerCase() === idLower)) return true;
  }
  const token = extractAsbToken(asset.thumbnailUrl);
  if (token && baseline.asbTokens.includes(token)) return true;
  if (asset.thumbnailUrl && baseline.thumbnailUrls.includes(asset.thumbnailUrl)) return true;
  return false;
}

export function filterAssetsAboveBaseline<T extends QueueAssetLike>(
  current: T[],
  baseline: AssetBaselineSnapshot,
  expectedType: "image" | "video",
  includeGenerating = false,
): T[] {
  const baselineMediaIds = new Set(baseline.mediaIds.map((id) => id.toLowerCase()));
  const baselineAsbTokens = new Set(baseline.asbTokens);
  const baselineThumbnails = new Set(baseline.thumbnailUrls);

  return current.filter((a) => {
    if (a.type !== expectedType) return false;
    if (!includeGenerating && a.isGenerating) return false;
    if (a.mediaId && baselineMediaIds.has(a.mediaId.toLowerCase())) return false;
    const token = extractAsbToken(a.thumbnailUrl);
    if (token && baselineAsbTokens.has(token)) return false;
    if (a.thumbnailUrl && baselineThumbnails.has(a.thumbnailUrl)) return false;
    return true;
  });
}

export function createEmptyProjectQueueState(projectId: string): ProjectQueueState {
  return {
    version: 1,
    projectId,
    nextSeq: 1,
    waves: [],
    jobs: [],
  };
}

export function getProjectQueuePath(jobsDir: string, projectId: string): string {
  const slug = projectId.replace(/[^a-z0-9_-]+/gi, "_").toLowerCase();
  return path.join(jobsDir, `queue-${slug}.json`);
}

export function readProjectQueueState(jobsDir: string, projectId: string): ProjectQueueState {
  const filePath = getProjectQueuePath(jobsDir, projectId);
  try {
    if (!fs.existsSync(filePath)) return createEmptyProjectQueueState(projectId);
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<ProjectQueueState>;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.waves) && Array.isArray(parsed.jobs)) {
      return {
        version: 1,
        projectId: parsed.projectId || projectId,
        nextSeq: typeof parsed.nextSeq === "number" && parsed.nextSeq >= 1 ? parsed.nextSeq : parsed.jobs.length + 1,
        waves: parsed.waves,
        jobs: parsed.jobs,
      };
    }
  } catch {
    // Fall back to empty state on corrupt file
  }
  return createEmptyProjectQueueState(projectId);
}

export function pruneProjectQueueState(state: ProjectQueueState, nowMs = Date.now()): ProjectQueueState {
  const activeWaveIds = new Set<string>();
  const recentWaveIds = new Set<string>();

  for (const job of state.jobs) {
    const ts = Date.parse(job.completedAt || job.createdAt);
    if (job.status === "active") {
      // Expire abandoned active jobs older than 4 hours
      if (!Number.isFinite(ts) || nowMs - ts <= WAVE_RETENTION_MS * 2) {
        activeWaveIds.add(job.waveId);
      }
    } else if (!Number.isFinite(ts) || nowMs - ts <= WAVE_RETENTION_MS) {
      recentWaveIds.add(job.waveId);
    }
  }

  const keepWaveIds = new Set<string>([...activeWaveIds, ...recentWaveIds]);
  const waves = state.waves.filter((w) => keepWaveIds.has(w.waveId)).slice(-40);
  const keptWaveSet = new Set(waves.map((w) => w.waveId));
  const jobs = state.jobs.filter((j) => keptWaveSet.has(j.waveId)).slice(-200);

  return {
    ...state,
    waves,
    jobs,
  };
}

export function writeProjectQueueState(jobsDir: string, state: ProjectQueueState): void {
  try {
    ensureDir(jobsDir);
    const pruned = pruneProjectQueueState(state);
    fs.writeFileSync(getProjectQueuePath(jobsDir, state.projectId), JSON.stringify(pruned, null, 2), "utf8");
  } catch {
    // Best-effort persistence
  }
}

function countMissingClaimedInAbove(
  jobs: ProjectQueueJobRecord[],
  aboveWave: QueueAssetLike[],
): number {
  const presentIds = new Set(aboveWave.map((a) => a.mediaId?.toLowerCase()).filter((v): v is string => Boolean(v)));
  const presentTokens = new Set(
    aboveWave.map((a) => extractAsbToken(a.thumbnailUrl)).filter((v): v is string => Boolean(v)),
  );

  let missing = 0;
  for (const job of jobs) {
    const claimedCount = Math.max(job.claimedMediaIds.length, job.claimedAsbTokens.length);
    for (let i = 0; i < claimedCount; i++) {
      const id = job.claimedMediaIds[i]?.toLowerCase();
      const token = job.claimedAsbTokens[i];
      const present = Boolean((id && presentIds.has(id)) || (token && presentTokens.has(token)));
      if (!present) {
        missing += 1;
      }
    }
  }
  return missing;
}

function countEarlierShortfall(jobs: ProjectQueueJobRecord[]): number {
  let shortfall = 0;
  for (const job of jobs) {
    if (job.status === "active") continue;
    const claimedCount = Math.max(job.claimedMediaIds.length, job.claimedAsbTokens.length);
    if (claimedCount < job.expectedCount) {
      shortfall += job.expectedCount - claimedCount;
    }
  }
  return shortfall;
}

function collectClaimedByOthers(
  state: ProjectQueueState,
  excludeJobId?: string,
): { ids: Set<string>; tokens: Set<string> } {
  const ids = new Set<string>();
  const tokens = new Set<string>();
  for (const job of state.jobs) {
    if (excludeJobId && job.jobId === excludeJobId) continue;
    for (const id of job.claimedMediaIds) {
      if (id) ids.add(id.toLowerCase());
    }
    for (const id of job.trackedMediaIds || []) {
      if (id) ids.add(id.toLowerCase());
    }
    for (const tok of job.claimedAsbTokens) {
      if (tok) tokens.add(tok);
    }
  }
  return { ids, tokens };
}

function isAssetClaimedByOthers(
  asset: QueueAssetLike,
  claimed: { ids: Set<string>; tokens: Set<string> },
): boolean {
  if (asset.mediaId && claimed.ids.has(asset.mediaId.toLowerCase())) return true;
  const tok = extractAsbToken(asset.thumbnailUrl);
  if (tok && claimed.tokens.has(tok)) return true;
  return false;
}

export function registerJobInProjectQueue(
  rawState: ProjectQueueState,
  params: {
    jobId: string;
    expectedType: "image" | "video";
    expectedCount: number;
    beforeAssets: QueueAssetLike[];
    afterAssets?: QueueAssetLike[];
    prompt?: string;
    nowIso?: string;
  },
): { state: ProjectQueueState; wave: ProjectWaveRecord; job: ProjectQueueJobRecord } {
  const nowIso = params.nowIso || new Date().toISOString();
  const nowMs = Date.parse(nowIso) || Date.now();
  const state = pruneProjectQueueState(
    {
      ...rawState,
      waves: [...rawState.waves],
      jobs: [...rawState.jobs],
    },
    nowMs,
  );

  const beforeOfType = params.beforeAssets.filter((a) => a.type === params.expectedType);
  const beforeGeneratingCount = beforeOfType.filter((a) => a.isGenerating).length;
  const beforeCompleted = beforeOfType.filter((a) => !a.isGenerating);

  let wave: ProjectWaveRecord | undefined;
  let slotOffset = 0;

  if (beforeGeneratingCount > 0) {
    // Reuse the latest wave of the same type if still within retention window and has queued jobs
    for (let i = state.waves.length - 1; i >= 0; i--) {
      const candidate = state.waves[i];
      if (candidate.expectedType !== params.expectedType) continue;
      const waveTs = Date.parse(candidate.createdAt);
      if (Number.isFinite(waveTs) && nowMs - waveTs > WAVE_RETENTION_MS) continue;
      const waveJobs = state.jobs.filter((j) => j.waveId === candidate.waveId);
      if (waveJobs.length === 0) continue;

      const aboveBefore = filterAssetsAboveBaseline(params.beforeAssets, candidate.baseline, params.expectedType, true);
      if (aboveBefore.length > 0) {
        wave = candidate;
        const missingClaimed = countMissingClaimedInAbove(waveJobs, aboveBefore);
        const shortfall = countEarlierShortfall(waveJobs);
        slotOffset = aboveBefore.length + missingClaimed + shortfall;
        break;
      }
    }
  }

  if (!wave) {
    wave = {
      waveId: params.jobId,
      expectedType: params.expectedType,
      createdAt: nowIso,
      baseline: buildAssetBaselineSnapshot(beforeCompleted, params.expectedType),
    };
    state.waves.push(wave);
    // Reserve leading slots if the browser already had untracked generating tiles of this type
    slotOffset = beforeGeneratingCount;
  }

  // Only capture trackedMediaIds from newly prepended top tiles (never from older tiles completing mid-submit)
  let trackedMediaIds: string[] | undefined;
  if (params.afterAssets && params.afterAssets.length > 0) {
    const afterOfType = params.afterAssets.filter((a) => a.type === params.expectedType);
    const addedCount = afterOfType.length - beforeOfType.length;
    if (addedCount >= params.expectedCount) {
      const beforeIdSet = new Set(
        beforeOfType.map((a) => a.mediaId?.toLowerCase()).filter((v): v is string => Boolean(v)),
      );
      const claimedByOthers = collectClaimedByOthers(state, params.jobId);
      const newlyPrepended = afterOfType.slice(0, addedCount);
      const freshIds = newlyPrepended
        .map((a) => a.mediaId)
        .filter(
          (id): id is string =>
            typeof id === "string" &&
            id.length > 0 &&
            !beforeIdSet.has(id.toLowerCase()) &&
            !claimedByOthers.ids.has(id.toLowerCase()),
        );
      if (freshIds.length === params.expectedCount) {
        trackedMediaIds = freshIds;
      }
    }
  }

  const promptSnippet = params.prompt?.replace(/\s+/g, " ").trim().slice(0, 120) || undefined;
  const job: ProjectQueueJobRecord = {
    jobId: params.jobId,
    waveId: wave.waveId,
    seq: state.nextSeq,
    expectedType: params.expectedType,
    expectedCount: params.expectedCount,
    slotOffset,
    createdAt: nowIso,
    status: "active",
    promptSnippet,
    trackedMediaIds,
    claimedMediaIds: [],
    claimedAsbTokens: [],
  };

  state.nextSeq += 1;
  state.jobs.push(job);
  return { state, wave, job };
}

export function markJobClaimedInProjectQueue(
  state: ProjectQueueState,
  params: {
    jobId: string;
    status: "active" | "completed" | "timeout" | "error";
    assets?: QueueAssetLike[];
    nowIso?: string;
  },
): ProjectQueueState {
  const nowIso = params.nowIso || new Date().toISOString();
  const nextJobs = state.jobs.map((job) => {
    if (job.jobId !== params.jobId) return job;
    const mediaIds = new Set(job.claimedMediaIds.map((id) => id.toLowerCase()));
    const rawMediaIds = [...job.claimedMediaIds];
    const tokens = new Set(job.claimedAsbTokens);

    for (const a of params.assets || []) {
      if (a.mediaId && !mediaIds.has(a.mediaId.toLowerCase())) {
        mediaIds.add(a.mediaId.toLowerCase());
        rawMediaIds.push(a.mediaId);
      }
      const tok = extractAsbToken(a.thumbnailUrl);
      if (tok) tokens.add(tok);
    }

    return {
      ...job,
      status: params.status,
      claimedMediaIds: rawMediaIds,
      claimedAsbTokens: Array.from(tokens),
      completedAt: params.status === "active" ? job.completedAt : nowIso,
    };
  });

  return {
    ...state,
    jobs: nextJobs,
  };
}

export function resolveJobAssetsFromQueue<T extends QueueAssetLike>(params: {
  state: ProjectQueueState;
  jobId?: string;
  waveId?: string;
  slotOffset?: number;
  waveBaseline?: AssetBaselineSnapshot;
  trackedMediaIds?: string[];
  currentAssets: T[];
  expectedType: "image" | "video";
  expectedCount: number;
  jobBaseline: AssetBaselineSnapshot;
  sawGenerating: boolean;
  idlePollsWithNoGenerating: number;
}): JobResolutionResult<T> {
  const {
    state,
    jobId,
    currentAssets,
    expectedType,
    expectedCount,
    jobBaseline,
    sawGenerating,
    idlePollsWithNoGenerating,
  } = params;

  const ofType = currentAssets.filter((a) => a.type === expectedType);
  const allOfTypeGeneratingCount = ofType.filter((a) => a.isGenerating).length;
  const claimedByOthers = collectClaimedByOthers(state, jobId);

  const queueJob = jobId ? state.jobs.find((j) => j.jobId === jobId) : undefined;
  const resolvedWaveId = queueJob?.waveId || params.waveId;
  const queueWave = resolvedWaveId ? state.waves.find((w) => w.waveId === resolvedWaveId) : undefined;
  const waveBaseline = queueWave?.baseline || params.waveBaseline;
  const slotOffset = queueJob?.slotOffset ?? params.slotOffset;
  const trackedIds: string[] = (
    queueJob?.trackedMediaIds?.length ? queueJob.trackedMediaIds : params.trackedMediaIds || []
  ).filter((id): id is string => Boolean(id));

  // 1. Exact trackedMediaIds path (highest precision, zero ambiguity)
  if (trackedIds.length > 0) {
    const idSet = new Set(trackedIds.map((id) => id.toLowerCase()));
    const matched = ofType.filter((a) => a.mediaId && idSet.has(a.mediaId.toLowerCase()));
    const completed = matched.filter((a) => !a.isGenerating);
    const generating = matched.filter((a) => a.isGenerating);

    if (completed.length >= expectedCount) {
      return {
        status: "ready",
        readyAssets: completed.slice(0, expectedCount),
        generatingCount: 0,
        allOfTypeGeneratingCount,
        attributionMode: "tracked_ids",
      };
    }
    if (generating.length > 0) {
      return {
        status: "generating",
        readyAssets: completed,
        generatingCount: generating.length,
        allOfTypeGeneratingCount,
        attributionMode: "tracked_ids",
      };
    }
    if (allOfTypeGeneratingCount === 0 && idlePollsWithNoGenerating >= 2) {
      if (completed.length > 0) {
        return {
          status: "ready",
          readyAssets: completed,
          generatingCount: 0,
          allOfTypeGeneratingCount,
          attributionMode: "tracked_ids",
          warning: `Expected ${expectedCount} output(s) for tracked media IDs, but only ${completed.length} completed.`,
        };
      }
      if (sawGenerating || idlePollsWithNoGenerating >= 4) {
        return {
          status: "partial_failed",
          readyAssets: [],
          generatingCount: 0,
          allOfTypeGeneratingCount,
          attributionMode: "tracked_ids",
        };
      }
    }
    return {
      status: allOfTypeGeneratingCount > 0 ? "generating" : "waiting",
      readyAssets: completed,
      generatingCount: generating.length,
      allOfTypeGeneratingCount,
      attributionMode: "tracked_ids",
    };
  }

  // 2. Wave slot attribution path (supports concurrent prompts in the same project!)
  if (waveBaseline && slotOffset !== undefined) {
    const aboveWave = filterAssetsAboveBaseline(currentAssets, waveBaseline, expectedType, true);
    const oldestFirst = [...aboveWave].reverse();

    const waveJobs = resolvedWaveId
      ? state.jobs.filter((j) => j.waveId === resolvedWaveId).sort((a, b) => a.seq - b.seq)
      : [];
    const earlierWaveJobs = queueJob ? waveJobs.filter((j) => j.seq < queueJob.seq) : [];
    const missingEarlierClaimed = countMissingClaimedInAbove(earlierWaveJobs, aboveWave);
    const earlierShortfall = countEarlierShortfall(earlierWaveJobs);

    // Check whether the entire wave's tile count is intact (no unexpected policy disappearance / unmounted sibling)
    const missingAllWaveClaimed = countMissingClaimedInAbove(waveJobs, aboveWave);
    const allWaveShortfall = countEarlierShortfall(waveJobs);
    const totalExpectedInWave = waveJobs.reduce(
      (maxEnd, j) => Math.max(maxEnd, j.slotOffset + j.expectedCount),
      slotOffset + expectedCount,
    );
    const expectedVisibleInWave = Math.max(0, totalExpectedInWave - missingAllWaveClaimed - allWaveShortfall);
    const waveIntact = oldestFirst.length >= expectedVisibleInWave;

    const effectiveStart = Math.max(0, slotOffset - missingEarlierClaimed - earlierShortfall);

    if (waveIntact) {
      const mySlice = oldestFirst.slice(effectiveStart, effectiveStart + expectedCount);
      const sliceGenerating = mySlice.filter((a) => a.isGenerating);
      const sliceCompleted = mySlice.filter(
        (a) => !a.isGenerating && !isAssetClaimedByOthers(a, claimedByOthers) && !assetMatchesBaseline(a, jobBaseline),
      );

      if (mySlice.length === expectedCount && sliceCompleted.length === expectedCount) {
        return {
          status: "ready",
          readyAssets: sliceCompleted,
          generatingCount: 0,
          allOfTypeGeneratingCount,
          attributionMode: "wave_slot",
        };
      }

      if (sliceGenerating.length > 0) {
        return {
          status: "generating",
          readyAssets: sliceCompleted,
          generatingCount: sliceGenerating.length,
          allOfTypeGeneratingCount,
          attributionMode: "wave_slot",
        };
      }
    }

    // If wave is still generating anywhere (e.g. sibling tile still mounting or wave shrank mid-flight), wait
    if (allOfTypeGeneratingCount > 0) {
      return {
        status: "generating",
        readyAssets: [],
        generatingCount: allOfTypeGeneratingCount,
        allOfTypeGeneratingCount,
        attributionMode: "wave_slot",
      };
    }

    // All generations in the project have stopped, but wave count shrank (e.g. policy rejection / manual delete).
    // Wait 2 idle polls to avoid catching a transient DOM re-render, then claim remaining unclaimed outputs safely.
    if (idlePollsWithNoGenerating < 2) {
      return {
        status: "waiting",
        readyAssets: [],
        generatingCount: 0,
        allOfTypeGeneratingCount: 0,
        attributionMode: "wave_slot",
      };
    }

    const unclaimedCompleted = oldestFirst.filter(
      (a) => !a.isGenerating && !isAssetClaimedByOthers(a, claimedByOthers) && !assetMatchesBaseline(a, jobBaseline),
    );

    if (unclaimedCompleted.length > 0) {
      const picked = unclaimedCompleted.slice(0, expectedCount);
      return {
        status: "ready",
        readyAssets: picked,
        generatingCount: 0,
        allOfTypeGeneratingCount: 0,
        attributionMode: "fallback_unclaimed",
        warning:
          "Concurrent wave tile count differed from expected (e.g. a sibling generation was rejected or removed); claimed remaining unclaimed output(s) in submission order — verify attribution.",
      };
    }

    if (sawGenerating || idlePollsWithNoGenerating >= 4) {
      return {
        status: "partial_failed",
        readyAssets: [],
        generatingCount: 0,
        allOfTypeGeneratingCount: 0,
        attributionMode: "fallback_unclaimed",
      };
    }

    return {
      status: "waiting",
      readyAssets: [],
      generatingCount: 0,
      allOfTypeGeneratingCount: 0,
      attributionMode: "wave_slot",
    };
  }

  // 3. Legacy / standalone baseline-diff fallback (still excludes assets claimed by other active/completed jobs)
  const newCompleted = filterAssetsAboveBaseline(currentAssets, jobBaseline, expectedType, false).filter(
    (a) => !isAssetClaimedByOthers(a, claimedByOthers),
  );
  const currentCountOfType = ofType.length;
  const enoughCount =
    newCompleted.length >= expectedCount ||
    (sawGenerating && allOfTypeGeneratingCount === 0 && newCompleted.length > 0) ||
    (currentCountOfType >= jobBaseline.countOfType + expectedCount && allOfTypeGeneratingCount === 0);

  if (enoughCount && allOfTypeGeneratingCount === 0) {
    return {
      status: "ready",
      readyAssets: newCompleted,
      generatingCount: 0,
      allOfTypeGeneratingCount: 0,
      attributionMode: "baseline_diff",
    };
  }

  if (sawGenerating && allOfTypeGeneratingCount === 0 && newCompleted.length === 0 && idlePollsWithNoGenerating >= 4) {
    return {
      status: "partial_failed",
      readyAssets: [],
      generatingCount: 0,
      allOfTypeGeneratingCount: 0,
      attributionMode: "baseline_diff",
    };
  }

  return {
    status: allOfTypeGeneratingCount > 0 ? "generating" : newCompleted.length > 0 ? "ready" : "waiting",
    readyAssets: newCompleted,
    generatingCount: allOfTypeGeneratingCount,
    allOfTypeGeneratingCount,
    attributionMode: "baseline_diff",
  };
}
