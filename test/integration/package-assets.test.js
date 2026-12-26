const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Guards for the hierarchy-view package conventions: the lumine-code metadata,
// the command prefix and config namespace, the CSS-custom-property stylesheet,
// and the absence of legacy editor branding.
describe("hierarchy-view package assets", () => {
  it("ships the reveal keymap and application menus in the package payload", () => {
    // A bare alt-<letter> at workspace scope reveals a surface, one letter per
    // surface. `keymaps` has to be in `files` or the binding never ships.
    const keymap = JSON.parse(read("keymaps/main.json").replace(/^\s*\/\/.*$/gm, ""));
    assert.equal(keymap["lumine-workspace"]["alt-k"], "hierarchy-view:toggle-focus");
    assert.ok(JSON.parse(read("package.json")).files.includes("keymaps"));
    assert.ok(JSON.parse(read("package.json")).files.includes("menus"));
    const menus = JSON.parse(read("menus/main.json")).menu;
    assert.deepEqual(
      menus.map((menu) => menu.label),
      ["Go", "View", "Packages"],
    );
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(exists("styles/main.css"), true);
    assert.equal(exists("styles/hierarchy-view.less"), false);
    const css = read("styles/main.css");
    assert.ok(css.includes(".hierarchy-view"));
    assert.ok(css.includes("var(--"));
    assert.ok(!css.includes('@import "ui-variables"'));
    assert.doesNotMatch(css, /\bfade\(|\bcontrast\(|\blighten\(|\bdarken\(|@[a-z-]+:/);
  });

  it("is named `hierarchy-view` with lumine-code metadata and no runtime dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "hierarchy-view");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/hierarchy-view");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/hierarchy-view/issues");
    assert.equal(pkg.main, "./lib/main");
    assert.equal(pkg.license, "MIT");
    assert.equal(pkg.dependencies, undefined);
    assert.notEqual(pkg.devDependencies.eslint, undefined);
    assert.notEqual(pkg.devDependencies.prettier, undefined);
  });

  it("consumes the ide service and provides background tips", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.consumedServices["ide"].versions["^1.0.0"], "consumeIde");
    assert.equal(
      pkg.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
  });

  it("defines the config schema under the hierarchy-view namespace without order keys", () => {
    const pkg = JSON.parse(read("package.json"));
    const schema = pkg.configSchema;
    assert.deepEqual(Object.keys(schema), ["dockSide"]);
    for (const entry of Object.values(schema)) {
      assert.equal(entry.order, undefined);
      assert.notEqual(entry.title, undefined);
      assert.notEqual(entry.description, undefined);
      assert.notEqual(entry.type, undefined);
      // `default` must be the last key of every entry.
      const keys = Object.keys(entry);
      assert.equal(keys[keys.length - 1], "default");
    }
  });

  it("keeps the README description in sync with package.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# hierarchy-view");
    const sentence = lines.find((line, index) => index > 0 && line.trim().length > 0);
    assert.equal(sentence, pkg.description);
  });

  it("uses the hierarchy-view: command prefix in lib", () => {
    const main = read("lib/main.js");
    for (const command of [
      "incoming-calls",
      "outgoing-calls",
      "supertypes",
      "subtypes",
      "toggle",
      "toggle-focus",
    ])
      assert.ok(main.includes(`"hierarchy-view:${command}"`));
  });

  it("keeps the keywords specific and free of the package's own name", () => {
    // The Install tab already scores a name match higher than any keyword, so
    // a keyword that is part of the name is a wasted slot. Nothing else checks
    // this, and a rename is exactly when it goes stale.
    const { keywords } = JSON.parse(read("package.json"));
    assert.ok(keywords.length > 2);
    assert.ok(keywords.length < 9);
    for (const keyword of keywords) {
      assert.match(keyword, /^[a-z0-9]+(-[a-z0-9]+)*$/);
      assert.ok(!"hierarchy-view".includes(keyword));
    }
  });

  it("provides a background tip for each hierarchy", () => {
    const contribution = require("../../lib/main").provideBackgroundTips();
    assert.equal(contribution.packageName, "hierarchy-view");
    assert.equal(contribution.tips.length, 2);
    // Neither command is bound, so the else branch is what actually renders;
    // a tip whose only form is a keystroke would show nothing.
    for (const tip of contribution.tips) assert.ok(tip.includes("{% else %}"));
  });

  it("has no legacy editor branding in lib, README, or package.json", () => {
    // Technical identifiers such as the `lumine` global, `lumine-text-editor`
    // selectors, and `lumine://` URIs are allowed; editor branding is not.
    const branding = /\bAtom\b|\bPulsar\b/;
    for (const file of fs.readdirSync(path.join(root, "lib"))) {
      if (!file.endsWith(".js")) continue;
      const src = read(path.join("lib", file));
      assert.ok(!src.toLowerCase().includes("pulsar"));
      assert.ok(!src.includes("atom-ide"));
      assert.doesNotMatch(src, new RegExp(branding));
    }
    assert.doesNotMatch(read("README.md"), new RegExp(branding));
    const pkg = JSON.parse(read("package.json"));
    assert.doesNotMatch(pkg.description, new RegExp(branding));
  });
});
