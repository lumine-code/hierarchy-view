const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Hierarchy commands in their dispatch editor", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, first, active, detached, scratch, edge, sessions;

  beforeEach(async (t) => {
    for (const name of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, name, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hierarchy-origin-")));
    for (const name of ["first.txt", "active.txt", "detached.txt"])
      fs.writeFileSync(path.join(scratch, name), "symbol\n");
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("hierarchy-view")).mainModule;
    first = await lumine.workspace.open(path.join(scratch, "first.txt"));
    active = await lumine.workspace.open(path.join(scratch, "active.txt"));
    sessions = t.mock.fn(
      ((value) => () => {
        return Promise.resolve(value);
      })([]),
    );
    edge = main.consumeIde({ activeSessionsForEditor: sessions });
  });

  afterEach(async () => {
    edge.dispose();
    await lumine.packages.deactivatePackage("hierarchy-view");
    detached?.destroy();
    for (const editor of lumine.workspace.getTextEditors()) editor.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    const current = fs.realpathSync.native(scratch);
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), current);
    if (current !== scratch || !relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Refusing cleanup outside the owned hierarchy fixture");
    fs.rmSync(current, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function expectLookup(editor) {
    assert.equal(sessions.mock.callCount(), 1);
    const [target, { signal }] = sessions.mock.calls.at(-1).arguments;
    assert.equal(target, editor);
    assert.equal(signal.aborted, true);
  }

  async function dispatchAt(t, editor, commands) {
    const run = t.mock.method(main, "showHierarchy");
    for (const command of commands) {
      sessions.mock.resetCalls();
      lumine.commands.dispatch(editor.getElement(), `hierarchy-view:${command}`);
      assert.equal(run.mock.callCount(), 1);
      await run.mock.calls.at(-1).result;
      expectLookup(editor);
      run.mock.resetCalls();
    }
  }

  it("uses the originating background editor for all four hierarchy commands", async (t) => {
    assert.equal(lumine.workspace.getActiveTextEditor(), active);
    await dispatchAt(t, first, ["incoming-calls", "outgoing-calls", "supertypes", "subtypes"]);
    assert.equal(lumine.workspace.getActiveTextEditor(), active);
  });

  it("continues to use the active editor when the command originates there", async (t) => {
    await dispatchAt(t, active, ["incoming-calls"]);
  });

  it("retains the active-editor fallback for a direct request without an event", async () => {
    await main.showHierarchy("call", "up");
    expectLookup(active);
  });
  it("does not borrow an editor from an unrelated focused surface", async () => {
    const button = document.createElement("button");
    lumine.workspace.getElement().appendChild(button);
    try {
      button.focus();
      await lumine.commands.dispatch(button, "hierarchy-view:incoming-calls");
      assert.equal(sessions.mock.callCount(), 0);
      assert.equal(lumine.commands.canDispatch(button, "hierarchy-view:incoming-calls"), false);
    } finally {
      button.remove();
    }
  });

  it("uses a real attached editor that is not a pane item", async (t) => {
    detached = lumine.workspace.buildTextEditor();
    detached.setText("symbol\n");
    detached.getBuffer().setPath(path.join(scratch, "detached.txt"));
    globalThis.attachToDOM(detached.getElement());
    assert.equal(lumine.workspace.paneForItem(detached), undefined);
    await dispatchAt(t, detached, ["incoming-calls"]);
    assert.equal(lumine.workspace.getActiveTextEditor(), active);
  });
});
