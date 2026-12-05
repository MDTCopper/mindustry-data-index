// 数据模型 v3：per-mod versions、modType、游戏版本闭区间、时间与字段收敛
//
// 内部仍复用 v2 的 Release/tag 缓存结构；写盘与 index 构建时转换成 v3。

import { regularVersions } from './mod-gate.js';
import { gateValueForVersion } from './compat.js';
import { isReleaseEntry, pickDownloadUrl, sourceArchiveUrl } from './releases.js';

export const MODEL_V3_FORMAT_VERSION = 3;

function toText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

// 游戏版本字符串（保留 . 小数）；接受 compat.js 的 [{tag,version}] 或 versions.json
export function gameVersionList(versionsInput) {
  if (Array.isArray(versionsInput)) {
    return versionsInput
      .filter((item) => Number.isFinite(Number(item?.version)))
      .map((item) => ({ value: Number(item.version), text: String(item.version) }))
      .sort((a, b) => a.value - b.value);
  }
  return regularVersions(versionsInput?.releases).map((item) => ({
    value: item.version,
    text: String(item.version),
  }));
}

export function gateValueFor(gateFile, version) {
  return gateValueForVersion(gateFile, version);
}

// 按 Version.isAtLeast 语义解析 minGameVersion：major[.minor]，非法/缺失返回 null
export function parseMinVersion(minGameVersion) {
  const text = toText(minGameVersion);
  if (!text) return null;
  const match = /^(\d+)(?:\.(\d+))?/.exec(text);
  if (!match) return null;
  return { major: Number(match[1]), minor: match[2] === undefined ? 0 : Number(match[2]) };
}

function gateMajor(value) {
  return Number.isInteger(value) ? value : Math.trunc(Number(value) || 0);
}

// 根据 minGameVersion 与门禁，取游戏版本的连续闭区间
export function computeGameVersionRanges({
  minGameVersion,
  gameVersions,
  gateFile = null,
}) {
  const min = parseMinVersion(minGameVersion);
  if (!min || !Array.isArray(gameVersions)) {
    return [];
  }
  const list = gameVersions
    .map((item) => {
      const value = Number(item?.value ?? item?.version);
      if (!Number.isFinite(value)) return null;
      const major = Math.trunc(value);
      const minor = Math.round((value - major) * 10);
      return { value, major, minor, text: String(item?.text ?? item?.version) };
    })
    .filter(Boolean)
    .sort((left, right) => left.value - right.value);
  const ranges = [];
  let current = null;
  for (const item of list) {
    const gateValue = gateValueForVersion(gateFile, item.value);
    const atLeast = item.major > min.major || (item.major === min.major && item.minor >= min.minor);
    const passes = atLeast && (gateValue === null || gateMajor(gateValue) <= min.major);
    if (passes) {
      if (!current) {
        current = { from: item.text, to: item.text };
        ranges.push(current);
      } else {
        current.to = item.text;
      }
    } else {
      current = null;
    }
  }
  return ranges;
}

// 多段区间取并集（合并重叠/相邻）
export function mergeGameVersionRanges(ranges) {
  const list = (Array.isArray(ranges) ? ranges : [])
    .map((range) => ({ from: Number(range?.from), to: Number(range?.to) }))
    .filter((range) => Number.isFinite(range.from) && Number.isFinite(range.to))
    .sort((a, b) => a.from - b.from);
  const merged = [];
  for (const range of list) {
    const last = merged[merged.length - 1];
    if (last && range.from <= last.to + 1e-9) {
      last.to = Math.max(last.to, range.to);
    } else {
      merged.push({ ...range });
    }
  }
  return merged.map((range) => ({ from: String(range.from), to: String(range.to) }));
}

export function modTypeOf({ meta, releases = [] }) {
  // 游戏语义：java = meta.java 或 main 非空；js = root scripts/ 有 .js（探测后写入 meta.hasScripts）；
  // 官方列表的 hasJava/hasScripts 是 bot 启发式，不再使用。
  if (
    meta?.copper === true ||
    meta?.java === true ||
    (typeof meta?.main === 'string' && meta.main.trim().length > 0)
  ) {
    return 'java';
  }
  if (meta?.hasScripts === true) return 'js';
  const hasJar = releases.some(
    (entry) =>
      Array.isArray(entry?.assets) &&
      entry.assets.some((asset) => String(asset?.name ?? '').toLowerCase().endsWith('.jar')),
  );
  if (hasJar) return 'java';
  return 'json';
}

export function normalizeModType(value) {
  return value === 'java' || value === 'js' || value === 'json' ? value : null;
}

// 单个版本自己的类型：优先条目上的 modType（按 tag 抓到的元数据），
// 其次回退到 jar 资产，最后才用顶层（最新版）类型。
// 从脚本 -> Java 的模组，旧 tag 必须靠自己的元数据判定，不能用最新版类型覆盖。
export function inferVersionModType(entry, fallback = null) {
  const direct = normalizeModType(entry?.modType);
  if (direct) return direct;
  if (
    entry?.copper === true ||
    entry?.java === true ||
    entry?.hasJava === true ||
    (typeof entry?.main === 'string' && entry.main.trim().length > 0)
  ) {
    return 'java';
  }
  if (entry?.hasScripts === true || entry?.scriptsRoot === true) return 'js';
  const hasJar = (Array.isArray(entry?.assets) ? entry.assets : []).some((asset) =>
    String(asset?.name ?? asset?.downloadUrl ?? '').toLowerCase().split('?')[0].endsWith('.jar'),
  );
  if (hasJar) return 'java';
  return normalizeModType(fallback);
}

function latestMetadataMin(releases) {
  for (const entry of releases) {
    const min = toText(entry?.minGameVersion);
    if (min) return min;
  }
  return null;
}

// v2 release/tag 条目 → v3 version 条目
export function buildV3Versions({
  repo,
  releases,
  meta,
  modType,
  gameVersions,
  gateFile = null,
  gateFiles = null,
}) {
  const versions = [];
  const fallbackType = normalizeModType(modType) ?? 'json';
  for (const entry of Array.isArray(releases) ? releases : []) {
    const tag = toText(entry?.tag);
    if (!tag) continue;
    const minGameVersion = toText(entry?.minGameVersion);
    // 没有 minGameVersion（或数组/非法值）的版本直接丢弃
    if (!minGameVersion || parseMinVersion(minGameVersion) === null) continue;
    const assets = Array.isArray(entry?.assets) ? entry.assets : [];
    const isRelease = isReleaseEntry(entry);
    const hasAssets = assets.length > 0;
    const versionType = inferVersionModType(entry, fallbackType) ?? fallbackType;
    const isJavaVersion = versionType === 'java';
    let kind;
    if (isRelease && hasAssets) {
      kind = 'release';
    } else if (entry.source === true && !isJavaVersion) {
      kind = 'source';
    } else if (!isJavaVersion) {
      // 非 Java：无资产的 Release 也按源码归档下载（等价 tag 条目）
      kind = 'tag';
    } else {
      continue;
    }
    const archiveUrl = sourceArchiveUrl(repo, tag);
    const downloadUrl =
      kind === 'release'
        ? pickDownloadUrl(assets, { hasJava: isJavaVersion, archiveUrl })
        : kind === 'source'
          ? entry.downloadUrl || archiveUrl
          : archiveUrl;
    // 混合类型模组：旧的脚本/JSON 版本按普通门禁算，Java 版本按 Java 门禁算
    const versionGate = isJavaVersion
      ? (gateFiles?.java ?? gateFile)
      : (gateFiles?.mod ?? gateFile);
    const ranges = computeGameVersionRanges({
      minGameVersion,
      gameVersions,
      gateFile: versionGate,
    });
    const version = {
      tag,
      kind,
      modType: versionType,
      minGameVersion,
      gameVersionRanges: ranges,
      downloadUrl: downloadUrl || archiveUrl,
    };
    if (kind === 'release') {
      const chosen = assets.find((asset) => asset.downloadUrl === version.downloadUrl);
      if (chosen?.sha256) version.sha256 = chosen.sha256;
    }
    const modVersion = toText(entry.modVersion) ?? toText(meta?.version);
    if (modVersion) version.modVersion = modVersion;
    const sizeBytes = assets.reduce((sum, asset) => sum + (Number(asset?.size) || 0), 0);
    const downloadCount = assets.reduce(
      (sum, asset) => sum + (Number(asset?.downloadCount ?? asset?.download_count) || 0),
      0,
    );
    if (kind === 'release' && sizeBytes > 0) version.sizeBytes = sizeBytes;
    if (kind === 'release' && downloadCount > 0) version.downloadCount = downloadCount;
    const releasedAt = toText(entry?.publishedAt);
    if (releasedAt) version.releasedAt = releasedAt;
    const committedAt = toText(entry?.committedAt);
    if (committedAt) version.committedAt = committedAt;
    if (entry?.prerelease === true) version.prerelease = true;
    if (entry?.removed === true) {
      version.removed = true;
      const removedAt = toText(entry?.removedAt);
      if (removedAt) version.removedAt = removedAt;
    }
    versions.push(version);
  }
  return sortVersionsNewestFirst(versions);
}

const BULK_RELEASE_WINDOW_MS = 10 * 60 * 1000;

function compareTagAsc(left, right) {
  const byNatural = String(left?.tag ?? '').localeCompare(String(right?.tag ?? ''), 'en', {
    numeric: true,
    sensitivity: 'base',
  });
  if (byNatural !== 0) return byNatural;
  const a = String(left?.tag ?? '');
  const b = String(right?.tag ?? '');
  return a < b ? -1 : a > b ? 1 : 0;
}

// 取前导数字版本：`v1.10.6` → [1,10,6]，`2.0-alpha` → [2,0]，`v7_0.1.2` 的 modVersion 是 0.1.2。
function versionNumberKey(version) {
  const text = String(version?.modVersion ?? version?.tag ?? '').trim();
  const match = /^[vV]?\s*(\d+(?:\.\d+)*)/.exec(text);
  return match ? match[1].split('.').map((part) => Number(part)) : null;
}

function compareVersionNumberDesc(left, right) {
  const a = versionNumberKey(left);
  const b = versionNumberKey(right);
  if (a && b) {
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
      const diff = (b[index] ?? 0) - (a[index] ?? 0);
      if (diff !== 0) return diff;
    }
  }
  if (Boolean(a) !== Boolean(b)) return a ? -1 : 1;
  return -compareTagAsc(left, right);
}

function compareByReleaseDateDesc(a, b) {
  const aTime = a.releasedAt ? Date.parse(a.releasedAt) : Number.NaN;
  const bTime = b.releasedAt ? Date.parse(b.releasedAt) : Number.NaN;
  if (!Number.isNaN(aTime) || !Number.isNaN(bTime)) {
    const av = Number.isNaN(aTime) ? -Infinity : aTime;
    const bv = Number.isNaN(bTime) ? -Infinity : bTime;
    if (av !== bv) return bv - av;
  }
  return -compareTagAsc(a, b);
}

// 同一批 Release 被上游删除后又恢复时，publishedAt 会全部变成恢复时间，
// 旧版本反而排到最前。检测这种「几分钟内批量重建」的簇：若日期第一名不是版本号最大的 tag，
// 改按 tag 自然版本号降序，避免把 1.7.8 当成最新版。
function hasBulkRestoredReleaseTimestamps(versions) {
  const times = versions
    .map((version) => (version.releasedAt ? Date.parse(version.releasedAt) : Number.NaN))
    .filter((time) => !Number.isNaN(time))
    .sort((a, b) => a - b);
  if (times.length < 3) return false;
  let run = 1;
  for (let index = 1; index < times.length; index += 1) {
    if (times[index] - times[index - 1] <= BULK_RELEASE_WINDOW_MS) {
      run += 1;
      if (run >= 3) return true;
    } else {
      run = 1;
    }
  }
  return false;
}

export function sortVersionsNewestFirst(versions) {
  const sorted = [...versions];
  if (hasBulkRestoredReleaseTimestamps(sorted)) {
    const byVersion = [...sorted].sort(compareVersionNumberDesc);
    const dateFirst = [...sorted].sort(compareByReleaseDateDesc)[0];
    const versionFirst = byVersion[0];
    if (dateFirst && versionFirst && dateFirst.tag !== versionFirst.tag) {
      return byVersion;
    }
  }
  return sorted.sort(compareByReleaseDateDesc);
}

// v3 per-mod 文件 → 内部 v2 风格 release/tag 条目（继续复用刷新/合并逻辑）
export function releasesFromVersions(file) {
  const versions = Array.isArray(file?.versions) ? file.versions : [];
  return versions.map((version) => {
    const kind = version?.kind === 'release' ? 'release' : 'tag';
    return {
      tag: version.tag,
      name: version.tag,
      hasRelease: kind === 'release',
      source: version.kind === 'source',
      prerelease: version.prerelease === true ? true : null,
      publishedAt: version.releasedAt ?? null,
      committedAt: version.committedAt ?? null,
      htmlUrl: `https://github.com/${file.repo}/tree/${encodeURIComponent(version.tag)}`,
      modVersion: version.modVersion ?? null,
      modType: normalizeModType(version.modType),
      minGameVersion: version.minGameVersion ?? null,
      metadataPath: null,
      metadataStatus: version.minGameVersion ? 'ok' : null,
      downloadUrl: version.downloadUrl ?? null,
      sourceArchiveUrl: sourceArchiveUrl(file.repo, version.tag),
      assets:
        kind === 'release' && Number.isFinite(version.sizeBytes)
          ? [
              {
                name: version.downloadUrl?.split('/').pop() ?? version.tag,
                size: version.sizeBytes,
                downloadCount: version.downloadCount ?? 0,
                downloadUrl: version.downloadUrl,
                sha256: version.sha256 ?? null,
              },
            ]
          : [],
      removed: version.removed === true,
      removedAt: version.removedAt ?? null,
    };
  });
}

export function buildModelV3File({
  repo,
  generatedAt,
  modType,
  versions,
  meta = null,
}) {
  return {
    formatVersion: MODEL_V3_FORMAT_VERSION,
    repo,
    generatedAt,
    modType,
    versions,
    ...(meta ? { meta } : {}),
  };
}

// 汇总 mod 级 v3 字段
export function summarizeVersions(versions) {
  const releaseVersions = versions.filter((item) => item.kind === 'release');
  const visible = versions.filter((item) => item.removed !== true);
  const latest = visible[0] ?? versions[0] ?? null;
  const maxReleaseAt =
    visible
      .map((item) => item.releasedAt)
      .filter(Boolean)
      .sort()
      .at(-1) ?? null;
  // 批量恢复的旧 Release 恢复时间不代表更新；用最新语义版本的发布时间
  const releaseUpdatedAt = hasBulkRestoredReleaseTimestamps(visible)
    ? latest?.releasedAt ?? maxReleaseAt
    : maxReleaseAt;
  return {
    releaseCount: releaseVersions.length,
    tagCount: versions.length,
    latestMinGameVersion: latest?.minGameVersion ?? latestMetadataMin(versions) ?? null,
    releaseUpdatedAt,
    gameVersionRanges: mergeGameVersionRanges(
      versions.flatMap((item) => item.gameVersionRanges ?? []),
    ),
  };
}
