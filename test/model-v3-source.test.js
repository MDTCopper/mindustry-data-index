import test from 'node:test';
import assert from 'node:assert/strict';
import {
  releasesFromVersions,
} from '../src/model-v3.js';
import { buildReleasesFile } from '../src/releases.js';

test('source 版本：非 Java 无 tag 时保留 kind/下载地址，往返重建不被改成 tag', () => {
  const file = buildReleasesFile({
    repo: 'owner/demo',
    releases: [
      {
        tag: 'main',
        source: true,
        minGameVersion: '146',
        downloadUrl: 'https://github.com/owner/demo/archive/refs/heads/main.zip',
        committedAt: '2026-11-01T00:00:00Z',
        assets: [],
      },
    ],
    meta: null,
    modType: 'json',
    gameVersions: ['146', '160'],
    gateFile: null,
    generatedAt: '2026-11-09T00:00:00Z',
  });
  assert.equal(file.versions.length, 1);
  const version = file.versions[0];
  assert.equal(version.kind, 'source');
  assert.equal(
    version.downloadUrl,
    'https://github.com/owner/demo/archive/refs/heads/main.zip',
  );

  const internal = releasesFromVersions(file);
  assert.equal(internal[0].source, true);

  const rebuilt = buildReleasesFile({
    repo: 'owner/demo',
    releases: internal,
    meta: null,
    modType: 'json',
    gameVersions: ['146', '160'],
    gateFile: null,
    generatedAt: '2026-11-09T01:00:00Z',
  });
  assert.equal(rebuilt.versions[0].kind, 'source');
  assert.equal(
    rebuilt.versions[0].downloadUrl,
    'https://github.com/owner/demo/archive/refs/heads/main.zip',
  );
  assert.equal(rebuilt.versions[0].modType, 'json');
});

test('版本级 modType：脚本旧版保留 tag，Java 新版取 jar，不再用最新版类型覆盖旧版', () => {
  const file = buildReleasesFile({
    repo: 'owner/mixed',
    releases: [
      {
        tag: 'v2.0',
        hasRelease: true,
        minGameVersion: '146',
        publishedAt: '2026-10-01T00:00:00Z',
        assets: [
          {
            name: 'mod.jar',
            size: 100,
            downloadCount: 10,
            downloadUrl: 'https://github.com/owner/mixed/releases/download/v2.0/mod.jar',
          },
        ],
      },
      {
        tag: 'v1.0',
        hasRelease: false,
        modType: 'js',
        minGameVersion: '146',
        downloadUrl: 'https://github.com/owner/mixed/archive/refs/tags/v1.0.zip',
        assets: [],
      },
      // 旧数据没有 modType 时，按该 tag 元数据/资产推断；这里显式给出
      {
        tag: 'v0.9',
        hasRelease: false,
        modType: 'js',
        minGameVersion: '146',
        assets: [],
      },
    ],
    meta: null,
    modType: 'java',
    gameVersions: ['146', '160'],
    generatedAt: '2026-11-09T00:00:00Z',
  });
  const byTag = Object.fromEntries(file.versions.map((version) => [version.tag, version]));
  assert.equal(byTag['v2.0'].modType, 'java');
  assert.equal(byTag['v2.0'].downloadUrl, 'https://github.com/owner/mixed/releases/download/v2.0/mod.jar');
  assert.equal(byTag['v1.0'].modType, 'js');
  assert.equal(byTag['v1.0'].kind, 'tag');
  assert.equal(byTag['v0.9'].modType, 'js');
  assert.equal(byTag['v0.9'].kind, 'tag');

  const internal = releasesFromVersions(file);
  assert.deepEqual(
    internal.map((entry) => entry.modType),
    ['java', 'js', 'js'],
  );
});
