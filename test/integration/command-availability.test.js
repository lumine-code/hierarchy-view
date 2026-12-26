const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("hierarchy service availability", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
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
