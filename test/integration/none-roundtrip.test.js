const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");

describe("Hierarchy requests across a None round trip", () => {
  let main, editor, grammar, edge, root, session, service;
  const held = () => {
    let resolve;
    return { promise: new Promise((done) => (resolve = done)), resolve: (value) => resolve(value) };
  };
  const flush = async () => {
    for (let index = 0; index < 12; index++) await Promise.resolve();
  };
  beforeEach(async (t) => {
    const text = await lumine.packages.activatePackage("language-text");
    await text.resourceLoadPromise;
    if (lumine.packages.isPackageLoaded("hierarchy-view"))
      await lumine.packages.unloadPackage("hierarchy-view");
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open(path.join(os.tmpdir(), "hierarchy-none-roundtrip.txt"));
    editor.setText("symbol\n");
    grammar = editor.getGrammar();
    main = (await lumine.packages.activatePackage("hierarchy-view")).mainModule;
    root = {
      name: "fresh",
      kind: 12,
      uri: pathToFileURL(editor.getPath()).href,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
    };
    session = {
      supports: () => true,
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([root]),
      ),
    };
    service = {
      activeSessionsForEditor: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([session]),
      ),
    };
    edge = main.consumeIde(service);
  });
  afterEach(async () => {
    edge.dispose();
    await lumine.packages.unloadPackage("hierarchy-view");
    editor.destroy();
  });
  function roundtrip(target = editor) {
    lumine.grammars.assignGrammar(target, lumine.grammars.nullGrammar);
    lumine.grammars.assignGrammar(target, grammar);
    assert.equal(target.getGrammar(), grammar);
  }
  for (const embedded of [false, true]) {
    it(`retires pending session discovery for ${embedded ? "an embedded" : "a file"} editor before a fresh command`, async () => {
      const discovery = held();
      service.activeSessionsForEditor.mock.mockImplementation(
        (
          (values) => () =>
            values.shift()
        )([discovery.promise, Promise.resolve([session])]),
      );
      let target = editor;
      if (embedded) {
        target = lumine.workspace.buildTextEditor();
        target.setText("symbol\n");
        target.getBuffer().setPath(path.join(os.tmpdir(), "hierarchy-embedded-roundtrip.txt"));
        lumine.grammars.assignGrammar(target, grammar);
        globalThis.attachToDOM(target.element);
      }
      let settled = false;
      const event = { target: target.element };
      const obsolete = main.showHierarchy("call", "up", event).then(() => {
        settled = true;
      });
      try {
        roundtrip(target);
        await flush();
        assert.equal(settled, true);
        await main.showHierarchy("call", "up", event);
        assert.equal(main.view.root.item.name, "fresh");
        discovery.resolve([session]);
        await obsolete;
        assert.equal(session.request.mock.callCount(), 1);
        assert.equal(target.getText(), "symbol\n");
      } finally {
        discovery.resolve([session]);
        await obsolete;
        if (embedded) target.destroy();
      }
    });
  }
  it("drops an old prepare result while a new command completes before it", async () => {
    const response = held();
    session.request.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([response.promise, Promise.resolve([root])]),
    );
    let settled = false;
    const obsolete = main.showHierarchy("call", "up").then(() => {
      settled = true;
    });
    await flush();
    assert.equal(session.request.mock.callCount(), 1);
    roundtrip();
    await flush();
    assert.equal(settled, true);
    await main.showHierarchy("call", "up");
    response.resolve([{ ...root, name: "obsolete" }]);
    await obsolete;
    assert.equal(main.view.root.item.name, "fresh");
  });
  it("clears loading and ignores a pending result after the source mode changes", async () => {
    const preparing = held();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(preparing.promise),
    );
    const obsolete = main.showHierarchy("call", "up");
    const view = main.view;
    assert.notEqual(lumine.workspace.paneForItem(view), undefined);
    assert.notEqual(view.list.querySelector(".dock-loading"), null);
    await flush();
    roundtrip();
    preparing.resolve([root]);
    await obsolete;
    assert.equal(view.root, null);
    assert.equal(view.list.querySelector(".dock-loading"), null);
    assert.notEqual(lumine.workspace.paneForItem(view), undefined);
  });
});
