const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("hierarchy service availability", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  it("registers hierarchy lookups only on editors and removes all commands on deactivation", async () => {
    const workspace = lumine.workspace.getElement();
    globalThis.attachToDOM(workspace);
    await lumine.packages.activatePackage("hierarchy-view");
    const editor = await lumine.workspace.open();
    const names = (target) =>
      lumine.commands
        .findCommands({ target })
        .map(({ name }) => name)
        .filter((name) => name.startsWith("hierarchy-view:"))
        .sort();
    const toggles = ["hierarchy-view:toggle", "hierarchy-view:toggle-focus"];
    const lookups = [
      "hierarchy-view:incoming-calls",
      "hierarchy-view:outgoing-calls",
      "hierarchy-view:subtypes",
      "hierarchy-view:supertypes",
    ];
    try {
      assert.deepEqual(names(workspace), toggles);
      assert.deepEqual(names(editor.element), [...lookups, ...toggles]);
      await lumine.packages.deactivatePackage("hierarchy-view");
      assert.deepEqual(names(editor.element), []);
    } finally {
      editor.destroy();
      if (lumine.packages.isPackageActive("hierarchy-view"))
        await lumine.packages.deactivatePackage("hierarchy-view");
    }
  });

  it("does not initialize a view or request sessions while the service changes", async (t) => {
    const main = (await lumine.packages.activatePackage("hierarchy-view")).mainModule;
    const editor = await lumine.workspace.open();
    const service = { activeSessionsForEditor: t.mock.fn() };
    const changed = t.mock.method(lumine.commands, "invalidateAvailability");
    const available = () =>
      lumine.commands.canDispatch(editor.getElement(), "hierarchy-view:incoming-calls");
    try {
      assert.equal(available(), false);
      const edge = main.consumeIde(service);
      assert.equal(available(), true);
      assert.equal(main.view, null);
      assert.equal(service.activeSessionsForEditor.mock.callCount(), 0);
      edge.dispose();
      assert.equal(available(), false);
      assert.ok(changed.mock.callCount() > 0);
    } finally {
      editor.destroy();
      await lumine.packages.deactivatePackage("hierarchy-view");
    }
  });
});
