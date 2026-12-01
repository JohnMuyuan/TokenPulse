/**
 * 跨版本更新日志合并、Semver 比较与 prefs 更新策略单元测试（纯 Node，不发外网请求）。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-update-notes-'));
process.env.TOKENPULSE_DATA_DIR = path.join(temp, 'data');

(async () => {
  let checks = 0;
  const pass = (name) => { checks += 1; console.log('PASS ' + name); };
  try {
    const mod = require('../build/core/update-notes.js');
    const prefs = require('../build/main/prefs.js');

    // 1. Semver 比较（含大补丁号、v 前缀、预发布后缀）
    assert.equal(mod.compareSemver('0.4.12', '0.4.8'), 1);
    assert.equal(mod.compareSemver('0.4.0', '0.3.117'), 1);
    assert.equal(mod.compareSemver('v0.4.8', '0.4.8'), 0);
    assert.equal(mod.compareSemver('0.5.0', '0.5.0-beta.1'), 1);
    assert.equal(mod.compareSemver('0.5.0-beta.1', '0.5.0-beta.2'), -1);
    assert.equal(mod.compareSemver('0.4.7', '0.4.8'), -1);
    pass('compareSemver handles patch numbers, v-prefix, and prereleases');

    // 2. 筛选 (current, target] 区间内的全部正式版，过滤草稿/预发布/旧版/重复并去重顶行标题
    const rawReleases = [
      { tag_name: 'v0.4.12', name: 'TokenPulse v0.4.12', body: '未来版本', draft: false, prerelease: false },
      { tag_name: 'v0.4.11-rc.1', name: 'RC', body: '预发布不应入列', draft: false, prerelease: true },
      { tag_name: 'v0.4.11', name: 'TokenPulse v0.4.11', body: '## TokenPulse v0.4.11\n\n- 修复 A\n- 新增 B', draft: false, prerelease: false, published_at: '2026-12-05T10:00:00Z' },
      { tag_name: 'v0.4.10', name: 'Draft', body: '草稿', draft: true, prerelease: false },
      { tag_name: 'v0.4.9', name: 'TokenPulse v0.4.9', body: '# v0.4.9\n\n### 优化\n- 改进 C', draft: false, prerelease: false, published_at: '2026-12-02T10:00:00Z' },
      { tag_name: 'v0.4.10', name: 'TokenPulse v0.4.10', body: '- 修复 D', draft: false, prerelease: false, published_at: '2026-12-04T10:00:00Z' },
      { tag_name: 'v0.4.8', name: 'TokenPulse v0.4.8', body: '当前版本不应包含', draft: false, prerelease: false },
      { tag_name: 'v0.4.7', name: 'TokenPulse v0.4.7', body: '更老版本不应包含', draft: false, prerelease: false },
    ];
    const selected = mod.selectIntermediateReleases(rawReleases, '0.4.8', '0.4.11');
    assert.deepEqual(selected.map((e) => e.version), ['0.4.11', '0.4.10', '0.4.9']);
    assert.equal(selected[0].body, '- 修复 A\n- 新增 B', '去掉与卡片标题重复的顶行版本号标题');
    assert.equal(selected[2].body, '### 优化\n- 改进 C');
    pass('selectIntermediateReleases filters drafts/prereleases/out-of-range and sorts newest-first');

    // 3. 分页拉取与提前终止（遇到 <= currentVersion 即停，不再请求多余页）
    const pagesHit = [];
    const paged = await mod.fetchMergedReleaseNotes({
      currentVersion: '0.4.8',
      perPage: 2,
      maxPages: 3,
      fetchPage: async (page) => {
        pagesHit.push(page);
        if (page === 1) {
          return [
            { tag_name: 'v0.4.11', body: '- 11' },
            { tag_name: 'v0.4.10', body: '- 10' },
          ];
        }
        if (page === 2) {
          return [
            { tag_name: 'v0.4.9', body: '- 9' },
            { tag_name: 'v0.4.8', body: '- 8' },
          ];
        }
        throw new Error('should not fetch page 3 once currentVersion reached');
      },
    });
    assert.deepEqual(pagesHit, [1, 2]);
    assert.equal(paged.latestVersion, '0.4.11');
    assert.deepEqual(paged.entries.map((e) => e.version), ['0.4.11', '0.4.10', '0.4.9']);
    assert.equal(paged.truncated, false);

    // 超出最大页数上限时标记 truncated: true
    const truncatedRes = await mod.fetchMergedReleaseNotes({
      currentVersion: '0.1.0',
      perPage: 1,
      maxPages: 2,
      fetchPage: async (page) => [{ tag_name: page === 1 ? 'v0.4.11' : 'v0.4.10', body: '- x' }],
    });
    assert.equal(truncatedRes.truncated, true);
    assert.equal(truncatedRes.entries.length, 2);
    pass('fetchMergedReleaseNotes paginates, stops early at currentVersion, and marks truncation');

    // 4. electron-updater HTML/数组回退清理
    const fb = mod.fallbackReleaseNotes('<h2>TokenPulse v0.4.11</h2><ul><li>修复 <b>问题</b></li></ul>', '0.4.11');
    assert.equal(fb.length, 1);
    assert.equal(fb[0].version, '0.4.11');
    assert.ok(!/<[^>]+>/.test(fb[0].body) && fb[0].body.includes('修复 问题'), '安全剥离 HTML 标签: ' + fb[0].body);
    pass('fallbackReleaseNotes strips HTML cleanly for safe DOM rendering');

    // 5. prefs 默认策略为 prompt（弹窗提醒）并持久化 dismissedUpdateVersion
    const def = prefs.readPrefs();
    assert.equal(def.updateMode, 'prompt');
    assert.equal(def.autoUpdate, false);
    assert.equal(def.dismissedUpdateVersion, '');
    const saved = prefs.writePrefs({ dismissedUpdateVersion: '0.4.11', updateMode: 'auto' });
    assert.equal(saved.dismissedUpdateVersion, '0.4.11');
    assert.equal(saved.updateMode, 'auto');
    assert.equal(saved.autoUpdate, true);
    const reloaded = prefs.readPrefs();
    assert.equal(reloaded.dismissedUpdateVersion, '0.4.11');
    assert.equal(reloaded.updateMode, 'auto');
    pass('prefs defaults to prompt updateMode and persists dismissedUpdateVersion');

    console.log(`${checks}/${checks} update-notes checks passed`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('FAIL update-notes', err);
  process.exit(1);
});
