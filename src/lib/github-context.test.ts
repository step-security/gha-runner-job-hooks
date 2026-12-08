import { strict as assert } from "assert";
import { afterEach, test } from "node:test";

import { getGithubRunContext } from "./github-context";

const originalRef = process.env.GITHUB_WORKFLOW_REF;

afterEach(() => {
  if (originalRef === undefined) {
    delete process.env.GITHUB_WORKFLOW_REF;
  } else {
    process.env.GITHUB_WORKFLOW_REF = originalRef;
  }
});

const cases: Array<{ name: string; ref: string | undefined; want: string }> = [
  {
    name: "branch ref",
    ref: "acme/widgets/.github/workflows/build.yml@refs/heads/main",
    want: "build.yml",
  },
  {
    name: "branch ref with slashes",
    ref: "acme/widgets/.github/workflows/build.yml@refs/heads/feature/login",
    want: "build.yml",
  },
  {
    name: "pull request ref",
    ref: "acme/widgets/.github/workflows/build.yml@refs/pull/42/merge",
    want: "build.yml",
  },
  {
    name: "simple tag ref",
    ref: "acme/widgets/.github/workflows/build.yml@refs/tags/v1.2.3",
    want: "build.yml",
  },
  {
    name: "tag containing @",
    ref: "acme/widgets/.github/workflows/build.yml@refs/tags/pkg/name@1.2.3",
    want: "build.yml",
  },
  {
    name: "branch containing @",
    ref: "acme/widgets/.github/workflows/build.yml@refs/heads/feat/a@b",
    want: "build.yml",
  },
  {
    name: "tag containing multiple @",
    ref: "acme/widgets/.github/workflows/build.yml@refs/tags/a@b@c",
    want: "build.yml",
  },
  {
    name: "yaml extension",
    ref: "acme/widgets/.github/workflows/release.yaml@refs/tags/pkg@1.0.0",
    want: "release.yaml",
  },
  {
    name: "workflow name with dashes and dots",
    ref: "acme/widgets/.github/workflows/ci-build.v2.yml@refs/heads/main",
    want: "ci-build.v2.yml",
  },
  { name: "unset ref", ref: undefined, want: "" },
];

for (const c of cases) {
  test(`workflow name: ${c.name}`, () => {
    if (c.ref === undefined) {
      delete process.env.GITHUB_WORKFLOW_REF;
    } else {
      process.env.GITHUB_WORKFLOW_REF = c.ref;
    }
    assert.equal(getGithubRunContext().workflow, c.want);
  });
}
