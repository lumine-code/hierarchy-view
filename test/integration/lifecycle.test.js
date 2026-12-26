const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");

describe("Hierarchy View request ownership", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, service, session, edge, root;

  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  };

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    main = (await lumine.packages.activatePackage("hierarchy-view")).mainModule;
    editor = await lumine.workspace.open(
      path.join(os.tmpdir(), `hierarchy-owned-${process.pid}.js`),
    );
    editor.setText("symbol()\n");
    editor.setCursorBufferPosition([0, 2]);
    root = {
      name: "root",
      kind: 12,
      uri: pathToFileURL(editor.getPath()).href,
      range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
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
    if (lumine.packages.isPackageActive("hierarchy-view"))
      await lumine.packages.deactivatePackage("hierarchy-view");
    // A broken baseline can create a view after its package has retired.
    if (main.view) {
      const pane = lumine.workspace.paneForItem(main.view);
      if (pane) await pane.destroyItem(main.view, true);
      else main.view.destroy();
    }
  });

  async function showRoot() {
    const view = main.getView();
    await view.showItem(session, root, "call", "up");
    return view;
  }

  const children = (name = "late child") => [{ from: { ...root, name }, fromRanges: [] }];

  it("does not render or recreate icon subscriptions after a pending expansion is closed", async (t) => {
    const view = await showRoot();
    const response = deferred();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(response.promise),
    );
    const pending = view.expand(view.root);
    await lumine.workspace.paneForItem(view).destroyItem(view, true);
    const render = t.mock.method(view, "render");
    response.resolve(children());
    await pending;

    assert.equal(render.mock.callCount(), 0);
    assert.equal(view.iconDisposables.disposed, true);
    view.iconDisposables.dispose();
  });

  it("does not add old children to a replacement root and session", async (t) => {
    const view = await showRoot();
    const response = deferred();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(response.promise),
    );
    const pending = view.expand(view.root);
    const newer = {
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([]),
      ),
    };
    await view.showItem(newer, { ...root, name: "new root" }, "type", "down");
    const nodes = [...view.nodes.values()];
    const render = t.mock.method(view, "render");
    response.resolve(children());
    await pending;

    assert.deepEqual([...view.nodes.values()], nodes);
    assert.equal(view.root.item.name, "new root");
    assert.equal(render.mock.callCount(), 0);
    assert.equal(newer.request.mock.callCount(), 0);
  });

  it("ignores children from the previous direction while allowing the new direction to expand", async () => {
    const view = await showRoot();
    const response = deferred();
    session.request.mock.mockImplementation((method) =>
      method === "callHierarchy/incomingCalls" ? response.promise : Promise.resolve([]),
    );
    const pending = view.expand(view.root);
    const { signal } = session.request.mock.calls.at(-1).arguments[2];
    view.setDirection("down");
    assert.equal(signal.aborted, true);
    await view.expand(view.root);
    await pending;
    response.resolve(children());

    assert.equal(view.nodes.size, 1);
    assert.equal(view.root.leaf, true);
    assert.deepEqual(view.root.children, []);
    assert.deepEqual(
      session.request.mock.calls.map((call) => call.arguments).map((args) => args[0]),
      ["callHierarchy/incomingCalls", "callHierarchy/outgoingCalls"],
    );
  });

  it("keeps sibling expansions independent and aborts unfinished work when replacing the tree", async () => {
    const view = await showRoot();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })([...children("first"), ...children("second")]),
    );
    await view.expand(view.root);
    const [first, second] = view.root.children;
    const firstResponse = deferred();
    const secondResponse = deferred();
    session.request.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([firstResponse.promise, secondResponse.promise]),
    );
    const firstExpansion = view.expand(first);
    const firstSignal = session.request.mock.calls.at(-1).arguments[2].signal;
    const secondExpansion = view.expand(second);
    const secondSignal = session.request.mock.calls.at(-1).arguments[2].signal;
    assert.notEqual(firstSignal, secondSignal);

    firstResponse.resolve(children("first child"));
    await firstExpansion;
    assert.equal(first.children[0].item.name, "first child");
    assert.equal(secondSignal.aborted, false);

    view.showItem(session, { ...root, name: "replacement" }, "call", "up");
    assert.equal(firstSignal.aborted, false);
    assert.equal(secondSignal.aborted, true);
    await secondExpansion;
    secondResponse.resolve(children());
    assert.equal(view.root.item.name, "replacement");
    assert.equal(view.nodes.size, 1);
  });

  it("uses the replacement tree's kind if an obsolete expansion re-enters during cancellation", async (t) => {
    const view = await showRoot();
    const response = deferred();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(response.promise),
    );
    const pending = view.expand(view.root);
    const { signal } = session.request.mock.calls.at(-1).arguments[2];
    const newer = {
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([]),
      ),
    };
    let replacementExpansion;
    signal.addEventListener("abort", () => (replacementExpansion = view.expand(view.root)));

    view.showItem(newer, { ...root, name: "replacement" }, "type", "down");
    await replacementExpansion;
    await pending;
    response.resolve(children());

    assert.equal(newer.request.mock.callCount(), 1);
    assert.equal(newer.request.mock.calls.at(-1).arguments[0], "typeHierarchy/subtypes");
    assert.equal(view.root.leaf, true);
  });

  it("suppresses a failed expansion belonging to a closed view", async (t) => {
    const view = await showRoot();
    const response = deferred();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(response.promise),
    );
    const pending = view.expand(view.root);
    await lumine.workspace.paneForItem(view).destroyItem(view, true);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    response.reject(new Error("retired server response"));
    await pending;

    assert.equal(warning.mock.callCount(), 0);
  });

  it("preserves a current expansion error and leaves the node retryable", async (t) => {
    const view = await showRoot();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return Promise.reject(value);
      })(new Error("current server response")),
    );
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    await view.expand(view.root);

    assert.equal(warning.mock.callCount(), 1);
    assert.equal(view.root.pending, false);
    assert.equal(view.root.children, null);
  });

  it("shows loading immediately without focusing and never reveals a replacement after close", async () => {
    const response = deferred();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(response.promise),
    );
    const editorElement = lumine.views.getView(editor);
    editorElement.focus();
    const focused = document.activeElement;
    const pending = main.showHierarchy("call", "up");
    const view = main.view;
    assert.notEqual(view.list.querySelector(".dock-loading"), null);
    assert.equal(lumine.workspace.paneContainerForItem(view).isVisible(), true);
    assert.equal(document.activeElement, focused);
    await lumine.workspace.paneForItem(view).destroyItem(view, true);
    const replacement = main.getView();
    replacement.showItem(session, root, "call", "up");
    const dock = lumine.workspace.paneContainerForItem(replacement);
    dock.hide();
    response.resolve([root]);
    await pending;

    assert.equal(dock.isVisible(), false);
    assert.notEqual(lumine.workspace.paneForItem(replacement), undefined);
    assert.equal(replacement.root.item, root);
  });

  it("preserves a current open failure", (t) => {
    const view = main.getView();
    const error = new Error("current open failed");
    t.mock.method(
      lumine.workspace,
      "showDockItem",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(error),
    );

    assert.throws(
      () => view.show(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
  });

  it("retires expansion before an asynchronous pane close completes during deactivation", async () => {
    const view = await showRoot();
    const response = deferred();
    const closing = deferred();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(response.promise),
    );
    const pending = view.expand(view.root);
    const icons = view.iconDisposables;
    let closeStarted = false;
    const listener = lumine.workspace.paneForItem(view).onWillDestroyItem(() => {
      closeStarted = true;
      return closing.promise;
    });
    const deactivation = lumine.packages.deactivatePackage("hierarchy-view");
    try {
      await conditionPromise(() => closeStarted);
      response.resolve(children());
      await pending;
      assert.equal(view.iconDisposables, icons);
    } finally {
      closing.resolve();
      await deactivation;
      listener.dispose();
    }
    assert.equal(lumine.workspace.paneForItem(view), undefined);
    view.iconDisposables.dispose();
  });

  it("does not prepare or open a hierarchy after session discovery outlives deactivation", async () => {
    const sessions = deferred();
    service.activeSessionsForEditor.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(sessions.promise),
    );
    const pending = main.showHierarchy("call", "up");
    const { signal } = service.activeSessionsForEditor.mock.calls.at(-1).arguments[1];
    await lumine.packages.deactivatePackage("hierarchy-view");
    assert.equal(signal.aborted, true);
    await pending;
    sessions.resolve([session]);

    assert.equal(session.request.mock.callCount(), 0);
    assert.equal(main.view, null);
  });

  it("does not open a prepared hierarchy after its package deactivates", async () => {
    const response = deferred();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(response.promise),
    );
    const pending = main.showHierarchy("call", "up");
    await flushMicrotasks();
    const { signal } = session.request.mock.calls.at(-1).arguments[2];
    await lumine.packages.deactivatePackage("hierarchy-view");
    assert.equal(signal.aborted, true);
    await pending;
    response.resolve([root]);

    assert.equal(main.view, null);
  });

  it("keeps the newest prepared hierarchy when an older request resolves last", async () => {
    const response = deferred();
    session.request.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([response.promise, Promise.resolve([{ ...root, name: "newest" }])]),
    );
    const pending = main.showHierarchy("call", "up");
    await flushMicrotasks();
    await main.showHierarchy("call", "up");
    response.resolve([{ ...root, name: "older" }]);
    await pending;

    assert.equal(main.view.root.item.name, "newest");
  });

  it("suppresses an obsolete prepare error but preserves current warnings", async (t) => {
    const response = deferred();
    session.request.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(response.promise),
    );
    const pending = main.showHierarchy("call", "up");
    await flushMicrotasks();
    await lumine.packages.deactivatePackage("hierarchy-view");
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    response.reject(new Error("retired prepare"));
    await pending;

    assert.equal(warning.mock.callCount(), 0);
  });

  it("keeps the original editor and cursor query through a tab and caret change", async () => {
    const sessions = deferred();
    service.activeSessionsForEditor.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(sessions.promise),
    );
    const pending = main.showHierarchy("call", "up");
    const uri = root.uri;
    editor.setCursorBufferPosition([0, 5]);
    await lumine.workspace.open();
    sessions.resolve([session]);
    await pending;

    const [method, params, options] = session.request.mock.calls.at(-1).arguments;
    assert.equal(method, "textDocument/prepareCallHierarchy");
    assert.deepEqual(params, {
      textDocument: { uri },
      position: { line: 0, character: 2 },
    });
    assert.equal(options.editor, editor);
    assert.equal(options.signal.aborted, true);
    assert.equal(main.view.root.item.name, "root");
  });
});
