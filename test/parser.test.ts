import test from "node:test";
import assert from "node:assert/strict";
import { extractReferences, parseForgeUrl, parseSingleTarget } from "../src/parser.ts";

test("parseForgeUrl parses GitHub issue and PR URLs", () => {
  const pr = parseForgeUrl("https://github.com/cli/cli/pull/1234/files");
  assert.ok(pr);
  assert.equal(pr.platform, "github");
  assert.equal(pr.host, "github.com");
  assert.equal(pr.repo, "cli/cli");
  assert.equal(pr.kind, "pr");
  assert.equal(pr.number, 1234);

  const issue = parseForgeUrl("https://ghe.corp.com/org/app/issues/77)");
  assert.ok(issue);
  assert.equal(issue.platform, "github");
  assert.equal(issue.host, "ghe.corp.com");
  assert.equal(issue.repo, "org/app");
  assert.equal(issue.kind, "issue");
  assert.equal(issue.number, 77);
});

test("parseForgeUrl parses GitLab nested subgroup issue and MR URLs", () => {
  const mr = parseForgeUrl("https://gitlab.example.com/team/sub/service/-/merge_requests/89/diffs");
  assert.ok(mr);
  assert.equal(mr.platform, "gitlab");
  assert.equal(mr.host, "gitlab.example.com");
  assert.equal(mr.repo, "team/sub/service");
  assert.equal(mr.kind, "mr");
  assert.equal(mr.number, 89);

  const issue = parseForgeUrl("https://gitlab.com/group/proj/-/issues/12");
  assert.ok(issue);
  assert.equal(issue.platform, "gitlab");
  assert.equal(issue.repo, "group/proj");
  assert.equal(issue.kind, "issue");
  assert.equal(issue.number, 12);
});

test("extractReferences ignores hex colors and source file anchors", () => {
  const sample = [
    "color: #123456; background: #fff;",
    "see src/index.ts#42 for details",
    "fix: handle auth timeout (#321)",
    "related to cli/cli#99 and team/sub/api!45",
  ].join("\n");

  const refs = extractReferences(sample, {
    platform: "github",
    host: "github.com",
    repo: "me/demo",
  });

  const raws = refs.map((r) => r.raw);
  assert.deepEqual(raws, ["team/sub/api!45", "cli/cli#99", "#321"]);
  assert.equal(refs[0].platform, "gitlab");
  assert.equal(refs[0].kind, "mr");
  assert.equal(refs[2].repo, "me/demo");
});

test("extractReferences supports GitLab !MR in gitlab repo context", () => {
  const sample = "Merged !42 and closed #108";
  const refs = extractReferences(sample, {
    platform: "gitlab",
    host: "gitlab.corp.local",
    repo: "eng/platform/core",
  });

  assert.equal(refs.length, 2);
  assert.equal(refs[0].raw, "#108");
  assert.equal(refs[0].kind, "issue");
  assert.equal(refs[1].raw, "!42");
  assert.equal(refs[1].kind, "mr");
  assert.equal(refs[1].host, "gitlab.corp.local");
});

test("parseSingleTarget handles bare number and shorthand", () => {
  const ref = parseSingleTarget("456", {
    platform: "github",
    host: "github.com",
    repo: "owner/repo",
  });
  assert.ok(ref);
  assert.equal(ref.number, 456);
  assert.equal(ref.repo, "owner/repo");

  const mr = parseSingleTarget("!19", {
    platform: "gitlab",
    host: "gitlab.com",
    repo: "g/p",
  });
  assert.ok(mr);
  assert.equal(mr.kind, "mr");
  assert.equal(mr.number, 19);
});

test("extractReferences merges GitHub shorthand and full URL for the same number", () => {
  const sample = [
    "PR: https://github.com/seekspace-ai/auto-leads/pull/2600",
    "Issue: https://github.com/seekspace-ai/auto-leads/issues/2601",
    "已基于最新 main 为 #2600 提交修复",
  ].join("\n");

  const refs = extractReferences(sample, {
    platform: "github",
    host: "github.com",
    repo: "seekspace-ai/auto-leads",
  });

  assert.equal(refs.length, 2);
  assert.equal(refs[0].number, 2600);
  assert.equal(refs[0].kind, "pr");
  assert.equal(refs[0].url, "https://github.com/seekspace-ai/auto-leads/pull/2600");
  assert.equal(refs[0].line, 3);
  assert.equal(refs[1].number, 2601);
  assert.equal(refs[1].kind, "issue");
});

test("extractReferences handles CJK fullwidth punctuation around #N and URLs", () => {
  const sample = [
    "已通过 jj 提交并推送至 origin/main，#4 已自动关闭。",
    "按 #2 的分阶段顺序，下一个要处理的是 #5：",
    "• #5：feat(desktop)（seekspace-ai/bmo#5 https://github.com/seekspace-ai/bmo/issues/5）",
    "• 接续已完成的 #3（Phase 1）和 #4（Phase 2）",
    "• #6：Phase 4（依赖 #5）",
    "• #7：ci: 配置流水线",
    "• #1：产品探讨 Issue",
  ].join("\n");

  const refs = extractReferences(sample, {
    platform: "github",
    host: "github.com",
    repo: "seekspace-ai/bmo",
  });

  const nums = refs.map((r) => r.number).sort((a, b) => a - b);
  assert.deepEqual(nums, [1, 2, 3, 4, 5, 6, 7]);
  const ref5 = refs.find((r) => r.number === 5);
  assert.equal(ref5?.url, "https://github.com/seekspace-ai/bmo/issues/5");
});
