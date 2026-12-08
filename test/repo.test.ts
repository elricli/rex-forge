import test from "node:test";
import assert from "node:assert/strict";
import { normalizePwd, parseGitRemoteUrl } from "../src/repo.ts";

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
