import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectRepoFromCwd, normalizePwd, parseGitRemoteUrl } from "../src/repo.ts";

test("normalizePwd converts file:// URLs to local paths", () => {
  assert.equal(normalizePwd("file://MacBook.local/Users/elric/work/my%20repo"), "/Users/elric/work/my repo");
  assert.equal(normalizePwd("/Users/elric/work"), "/Users/elric/work");
});

test("parseGitRemoteUrl handles GitHub & GitLab SSH/HTTPS remotes", () => {
  const ghSsh = parseGitRemoteUrl("git@github.com:elric/rex-forge.git");
  assert.ok(ghSsh);
  assert.equal(ghSsh.platform, "github");
  assert.equal(ghSsh.host, "github.com");
  assert.equal(ghSsh.repo, "elric/rex-forge");

  const glSub = parseGitRemoteUrl("git@gitlab.company.com:dept/team/service.git");
  assert.ok(glSub);
  assert.equal(glSub.platform, "gitlab");
  assert.equal(glSub.host, "gitlab.company.com");
  assert.equal(glSub.repo, "dept/team/service");

  const httpsGl = parseGitRemoteUrl("https://gitlab.com/org/sub/app.git");
  assert.ok(httpsGl);
  assert.equal(httpsGl.platform, "gitlab");
  assert.equal(httpsGl.repo, "org/sub/app");
});

test("detectRepoFromCwd resolves non-colocated .jj repo and secondary jj workspace", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rex-forge-jj-test-"));
  try {
    // 1. Non-colocated .jj repo (no .git directory at root; git store lives under .jj/repo/store/git)
    const mainRepo = path.join(tmp, "main-repo");
    const storeGit = path.join(mainRepo, ".jj", "repo", "store", "git");
    fs.mkdirSync(storeGit, { recursive: true });
    fs.writeFileSync(path.join(mainRepo, ".jj", "repo", "store", "git_target"), "git\n");
    fs.writeFileSync(
      path.join(storeGit, "config"),
      '[remote "origin"]\n\turl = git@github.com:elricli/rex-forge.git\n'
    );
    const nested = path.join(mainRepo, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });

    const ctx1 = detectRepoFromCwd(nested);
    assert.ok(ctx1);
    assert.equal(ctx1.platform, "github");
    assert.equal(ctx1.host, "github.com");
    assert.equal(ctx1.repo, "elricli/rex-forge");
    assert.equal(ctx1.rootDir, mainRepo);

    // 2. Secondary jj workspace (.jj/repo is a file pointing to mainRepo/.jj/repo)
    const ws = path.join(tmp, "ws-2");
    fs.mkdirSync(path.join(ws, ".jj"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".jj", "repo"), path.join(mainRepo, ".jj", "repo") + "\n");

    const ctx2 = detectRepoFromCwd(ws);
    assert.ok(ctx2);
    assert.equal(ctx2.repo, "elricli/rex-forge");
    assert.equal(ctx2.rootDir, ws);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
