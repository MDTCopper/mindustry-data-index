// 一次性/按需回填：重新读每个模组最新 tag 的元数据，修正 per-mod meta 与 index 的依赖字段。
// 用于历史数据在解析器升级前的旧 meta（dependencies 被丢成 {}）。

import path from 'node:path';

import { writeDependencyIndex } from './dependencies.js';
import {
  dependencyInfo,
  fetchModMetadataDocument,
  metaFromDocument,
  modTypeFromMetadata,
} from './mod-meta.js';
import {
  readJsonIfExists,
  readReleasePages,
  writeJsonAtomic,
  writeReleasePages,
} from './writer.js';

const INDEX_FILES = [
  { full: 'index-full.json', defaults: ['index.json'] },
  { full: 'community/index-full.json', defaults: ['community/index.json'] },
];

function latestTagOf(file) {
  const versions = Array.isArray(file?.versions) ? file.versions : [];
  return versions.find((item) => item?.removed !== true)?.tag ?? null;
}

function applyDependencies(entry, meta) {
  const dependency = dependencyInfo(meta?.dependencies);
  if (dependency.ids.length > 0) {
    entry.dependencies = dependency.ids;
  } else {
    delete entry.dependencies;
  }
  if (dependency.mindustry) {
    entry.mindustryDependency = dependency.mindustry;
  } else {
    delete entry.mindustryDependency;
  }
}

export async function backfillMeta({
  rawClient,
  outDir,
  log = () => {},
  limit = null,
  concurrency = 12,
}) {
  const tasks = [];
  const indexes = [];
  for (const spec of INDEX_FILES) {
    const full = await readJsonIfExists(path.join(outDir, spec.full)).catch(() => null);
    if (!full) continue;
    indexes.push({ spec, full });
    for (const mod of Array.isArray(full.mods) ? full.mods : []) {
      if (typeof mod?.repo === 'string' && typeof mod.releasesPath === 'string') {
        tasks.push({ mod, spec });
      }
    }
  }
  const selected = limit === null ? tasks : tasks.slice(0, limit);
  const byRepo = new Map();
  for (const { full } of indexes) {
    for (const mod of full.mods ?? []) {
      byRepo.set(mod.repo, mod);
    }
  }
  const metaByRepo = new Map();

  let updated = 0;
  let withDeps = 0;
  let failed = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < selected.length) {
      const task = selected[cursor];
      cursor += 1;
      const { mod } = task;
      try {
        const filePath = path.join(outDir, mod.releasesPath);
        const file = await readJsonIfExists(filePath);
        const tag = latestTagOf(file);
        if (!tag) continue;
        const result = await fetchModMetadataDocument(rawClient, {
          repo: mod.repo,
          tag,
          hasJava: mod.modType === 'java',
        });
        if (!result.found || !result.meta) {
          failed += 1;
          continue;
        }
        file.meta = metaFromDocument(result.meta);
        await writeJsonAtomic(filePath, file);
        metaByRepo.set(mod.repo, result.meta);
        const entry = byRepo.get(mod.repo);
        if (entry) applyDependencies(entry, result.meta);
        applyDependencies(mod, result.meta);
        updated += 1;
        if (dependencyInfo(result.meta.dependencies).ids.length > 0) withDeps += 1;
      } catch (error) {
        failed += 1;
        log(`[meta] ${mod.repo} 回填失败：${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  // 同步回 index（full 与默认列表里同一 repo 的条目）
  for (const { spec, full } of indexes) {
    const entries = Array.isArray(full.mods) ? full.mods : [];
    for (const mod of entries) {
      const meta = metaByRepo.get(mod.repo);
      if (meta) applyDependencies(mod, meta);
    }
    await writeJsonAtomic(path.join(outDir, spec.full), full);
    for (const defaultRel of spec.defaults) {
      const defaults = await readJsonIfExists(path.join(outDir, defaultRel)).catch(() => null);
      if (!defaults || !Array.isArray(defaults.mods)) continue;
      for (const mod of defaults.mods) {
        const meta = metaByRepo.get(mod.repo);
        if (meta) applyDependencies(mod, meta);
      }
      await writeJsonAtomic(path.join(outDir, defaultRel), defaults);
    }
  }
  const now = new Date().toISOString();
  await writeDependencyIndex(outDir, { now, log });
  log(`[meta] 更新 ${updated} 个模组元数据，${withDeps} 个有依赖，失败 ${failed} 个`);
  return { code: 0, stats: { updated, withDeps, failed } };
}

const VERSION_MOD_TYPES = new Set(['java', 'js', 'json']);

function isJarDownload(url) {
  return /\.jar(?:$|\?)/i.test(typeof url === 'string' ? url : '');
}

// 一次性/按需回填：给每个历史版本补 modType。
// - jar 版本直接判 java（不需要请求）
// - 其余版本按该 tag 的 root 元数据判 java/js/json；tag 已不可读则保持缺失，不瞎猜
export async function backfillVersionTypes({
  rawClient,
  outDir,
  log = () => {},
  limit = null,
  concurrency = 12,
}) {
  const releasePaths = new Map();
  for (const spec of INDEX_FILES) {
    const full = await readJsonIfExists(path.join(outDir, spec.full)).catch(() => null);
    for (const mod of Array.isArray(full?.mods) ? full.mods : []) {
      if (
        typeof mod?.repo === 'string' &&
        typeof mod.releasesPath === 'string' &&
        !releasePaths.has(mod.repo)
      ) {
        releasePaths.set(mod.repo, mod.releasesPath);
      }
    }
  }
  const selected = limit === null ? [...releasePaths] : [...releasePaths].slice(0, limit);

  let filesUpdated = 0;
  let versionsUpdated = 0;
  let inferredByJar = 0;
  let unresolved = 0;
  let failed = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < selected.length) {
      const [repo, relPath] = selected[cursor];
      cursor += 1;
      try {
        // 社区文件在 community/releases 下，必须切到对应工作目录；
        // 分页文件要读全量，不能只读 page-1（>200 个版本的模组大量历史在 page-2..N）
        const workDir = String(relPath).startsWith('community/')
          ? path.join(outDir, 'community')
          : outDir;
        const file = await readReleasePages(workDir, repo);
        if (!file) {
          unresolved += 1;
          continue;
        }
        const versions = Array.isArray(file.versions) ? file.versions : [];
        let changed = false;
        for (const version of versions) {
          if (VERSION_MOD_TYPES.has(version?.modType)) continue;
          if (isJarDownload(version?.downloadUrl)) {
            version.modType = 'java';
            inferredByJar += 1;
            changed = true;
            continue;
          }
          if (!version?.tag) {
            unresolved += 1;
            continue;
          }
          let type = null;
          try {
            const result = await fetchModMetadataDocument(rawClient, {
              repo,
              tag: version.tag,
              hasJava: file?.modType === 'java',
            });
            type = result.found ? modTypeFromMetadata(result.meta) : null;
          } catch (error) {
            failed += 1;
            log(`[version-types] ${repo}@${version.tag} 抓取失败：${error.message}`);
          }
          if (type) {
            version.modType = type;
            versionsUpdated += 1;
            changed = true;
          } else {
            unresolved += 1;
          }
        }
        if (changed) {
          // 统一走分页写入：<=200 自动写单文件，>200 自动写 page-N 并维护 pages 元数据
          await writeReleasePages(workDir, repo, file);
          filesUpdated += 1;
        }
      } catch (error) {
        failed += 1;
        log(`[version-types] ${repo} 回填失败：${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  log(
    `[version-types] 更新 ${filesUpdated} 个文件、${versionsUpdated + inferredByJar} 个版本` +
      `（jar 直判 ${inferredByJar}，元数据 ${versionsUpdated}），无法判定 ${unresolved}，失败 ${failed}`,
  );
  return {
    code: 0,
    stats: {
      filesUpdated,
      versionsUpdated: versionsUpdated + inferredByJar,
      inferredByJar,
      unresolved,
      failed,
    },
  };
}
