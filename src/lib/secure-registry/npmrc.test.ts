import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, test } from "node:test";

import {
  isDefaultRegistry,
  mergeNpmrc,
  npmGlobalConfigPath,
  npmPreflight,
} from "./npmrc";

describe("npmPreflight", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sr-npmrc-"));
  const missingGlobal = path.join(home, "no-global-npmrc");

  const cases: Array<{
    name: string;
    env: NodeJS.ProcessEnv;
    homeNpmrc?: string;
    globalNpmrc?: string;
    wantOk: boolean;
    wantReason?: RegExp;
    wantEnvKey?: string;
  }> = [
    { name: "no config at all", env: {}, wantOk: true },
    {
      name: "registry env var wins",
      env: { NPM_CONFIG_REGISTRY: "https://npm.example.com/" },
      wantOk: false,
      wantReason: /NPM_CONFIG_REGISTRY is set \(npm\.example\.com\)/,
    },
    {
      name: "user npmrc with a custom registry",
      env: {},
      homeNpmrc: "registry=https://artifactory.example.com/api/npm/\n",
      wantOk: false,
      wantReason: /sets registry to artifactory\.example\.com/,
    },
    {
      name: "user npmrc with the public registry",
      env: {},
      homeNpmrc: "registry=https://registry.npmjs.org/\nfund=false\n",
      wantOk: true,
    },
    {
      name: "global npmrc with a custom registry",
      env: {},
      globalNpmrc: "registry=https://npm.example.com/\n",
      wantOk: false,
      wantReason: /the global npm config .* sets registry to npm\.example\.com/,
    },
    {
      name: "userconfig env var names the source",
      env: { npm_config_userconfig: "" },
      wantOk: true,
    },
  ];

  for (const c of cases) {
    test(c.name, () => {
      const homeFile = path.join(home, ".npmrc");
      fs.rmSync(homeFile, { force: true });
      if (c.homeNpmrc !== undefined) {
        fs.writeFileSync(homeFile, c.homeNpmrc);
      }
      let globalPath = missingGlobal;
      if (c.globalNpmrc !== undefined) {
        globalPath = path.join(home, "global-npmrc");
        fs.writeFileSync(globalPath, c.globalNpmrc);
      }

      const got = npmPreflight(c.env, home, globalPath);
      assert.equal(got.ok, c.wantOk);
      if (got.ok === false && c.wantReason) {
        assert.match(got.reason, c.wantReason);
      }
    });
  }

  const unsafe: Array<{
    name: string;
    make: (file: string) => void;
    uid?: number;
  }> = [
    {
      name: "skips a user config that is a symlink",
      make: (file) => {
        const target = path.join(home, "target");
        fs.writeFileSync(target, "secret=1\n");
        fs.symlinkSync(target, file);
      },
    },
    {
      name: "skips a user config owned by another user",
      make: (file) => fs.writeFileSync(file, "fund=false\n"),
      uid: (process.getuid?.() ?? 0) + 1,
    },
    {
      name: "skips a user config that is a directory",
      make: (file) => fs.mkdirSync(file),
    },
  ];
  for (const c of unsafe) {
    test(c.name, () => {
      const file = path.join(home, `unsafe-${c.name.length}.npmrc`);
      fs.rmSync(file, { recursive: true, force: true });
      c.make(file);
      const got = npmPreflight(
        { npm_config_userconfig: file },
        home,
        missingGlobal,
        c.uid,
      );
      assert.equal(got.ok, false);
      if (got.ok === false) {
        assert.match(got.reason, /not a regular file owned by the runner user/);
      }
    });
  }

  test("reuses the env var that names the user config", () => {
    const custom = path.join(home, "custom.npmrc");
    fs.writeFileSync(custom, "fund=false\n");
    const got = npmPreflight(
      { Npm_Config_Userconfig: custom },
      home,
      missingGlobal,
    );
    assert.equal(got.ok, true);
    if (got.ok) {
      assert.equal(got.source.envKey, "Npm_Config_Userconfig");
      assert.equal(got.source.content, "fund=false\n");
    }
  });
});

describe("mergeNpmrc", () => {
  const cases: Array<{
    name: string;
    source: string;
    omit: boolean;
    want: string;
  }> = [
    {
      name: "empty source",
      source: "",
      omit: false,
      want:
        "registry=https://sr.example.com/npm/\n" +
        "//sr.example.com/npm/:_authToken=tok\n",
    },
    {
      name: "drops registry and our host lines, keeps the rest",
      source:
        "registry=https://registry.npmjs.org/\n" +
        "@acme:registry=https://npm.acme.dev/\n" +
        "//sr.example.com/npm/:_authToken=old\n" +
        "fund=false\n\n",
      omit: true,
      want:
        "@acme:registry=https://npm.acme.dev/\n" +
        "fund=false\n" +
        "registry=https://sr.example.com/npm/\n" +
        "//sr.example.com/npm/:_authToken=tok\n" +
        "omit-lockfile-registry-resolved=true\n",
    },
    {
      name: "keeps CRLF line endings",
      source: "fund=false\r\n",
      omit: false,
      want:
        "fund=false\r\n" +
        "registry=https://sr.example.com/npm/\r\n" +
        "//sr.example.com/npm/:_authToken=tok\r\n",
    },
  ];

  for (const c of cases) {
    test(c.name, () => {
      const got = mergeNpmrc(c.source, {
        registryUrl: "https://sr.example.com/npm",
        token: "tok",
        omitLockfileResolved: c.omit,
      });
      assert.equal(got, c.want);
    });
  }
});

describe("isDefaultRegistry", () => {
  const cases: Array<[string, boolean]> = [
    ["https://registry.npmjs.org/", true],
    ["https://registry.yarnpkg.com", true],
    ["https://npm.example.com/", false],
    ["${NPM_REGISTRY}", false],
    ["not a url", false],
  ];
  for (const [value, want] of cases) {
    test(value, () => assert.equal(isDefaultRegistry(value), want));
  }
});

describe("npmGlobalConfigPath", () => {
  const cases: Array<{
    name: string;
    env: NodeJS.ProcessEnv;
    execPath: string;
    want: string | undefined;
  }> = [
    {
      name: "env var",
      env: { npm_config_globalconfig: "/etc/custom-npmrc" },
      execPath: "/usr/local/bin/node",
      want: "/etc/custom-npmrc",
    },
    {
      name: "prefix env var",
      env: { NPM_CONFIG_PREFIX: "/opt/npm" },
      execPath: "/usr/local/bin/node",
      want: "/opt/npm/etc/npmrc",
    },
    {
      name: "prefix of the node binary",
      env: {},
      execPath: "/usr/local/bin/node",
      want: "/usr/local/etc/npmrc",
    },
    { name: "nothing known", env: {}, execPath: "", want: undefined },
  ];
  test("Windows uses the npm prefix under APPDATA", () =>
    assert.equal(
      npmGlobalConfigPath(
        { APPDATA: "C:\\Users\\r\\AppData\\Roaming" },
        "C:\\Program Files\\nodejs\\node.exe",
        "win32",
      ),
      "C:\\Users\\r\\AppData\\Roaming\\npm\\etc\\npmrc",
    ));
  for (const c of cases) {
    test(c.name, () =>
      assert.equal(npmGlobalConfigPath(c.env, c.execPath, "linux"), c.want),
    );
  }
});
