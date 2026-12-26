const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { Icon } = require("lumine");

function waitFor(condition, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = () => {
      let value;
      try {
        value = condition();
      } catch (error) {
        reject(error);
        return;
      }
      if (value) {
        resolve(value);
      } else if (Date.now() - start > timeout) {
        reject(new Error("Timed out waiting for condition"));
      } else {
        setTimeout(poll, 20);
      }
    };
    poll();
  });
}

function makeItem(name, uri, line, character) {
  return {
    name,
    kind: 12,
    uri,
    range: { start: { line, character: 0 }, end: { line: line + 2, character: 0 } },
    selectionRange: {
      start: { line, character },
      end: { line, character: character + name.length },
    },
  };
}

// A session stub whose `supports()` behaves the way the hub's does: the
// prepare method is gated on the provider field, the follow-up requests are
// not gated at all — they are what a server registers dynamically under.
function makeSession(t, id, capabilities, respond) {
  return {
    state: "running",
    capabilities,
    adapter: { id, displayName: id },
    supports(method) {
      if (method === "textDocument/prepareCallHierarchy")
        return !!this.capabilities.callHierarchyProvider;
      if (method === "textDocument/prepareTypeHierarchy")
        return !!this.capabilities.typeHierarchyProvider;
      return true;
    },
    request: t.mock.fn(respond),
  };
}

describe("hierarchy-view", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule, editor, tempDir, originPath, targetPath;
  let service, session, sessions, respond, serviceDisposable, iconRegistration;

  function names(view) {
    return Array.from(view.element.querySelectorAll(".hierarchy-view-name")).map(
      (el) => el.textContent,
    );
  }

  function requestCalls(method, target = session) {
    return target.request.mock.calls.filter((call) => call.arguments[0] === method);
  }

  async function show(command) {
    await lumine.commands.dispatch(lumine.views.getView(editor), command);
    const view = await waitFor(() => mainModule.view);
    await waitFor(() => view.element.querySelector("li.hierarchy-view-entry"));
    return view;
  }

  const showIncoming = () => show("hierarchy-view:incoming-calls");
  const showSupertypes = () => show("hierarchy-view:supertypes");

  function badges(view) {
    return Array.from(view.element.querySelectorAll(".hierarchy-view-count")).map(
      (el) => el.textContent,
    );
  }

  async function expandSelected(view, expected) {
    lumine.commands.dispatch(view.element, "core:move-right");
    await waitFor(
      () => view.element.querySelectorAll("li.hierarchy-view-entry").length === expected,
    );
  }

  it("navigates a large branch and collapses back onto its parent", async () => {
    const view = await showIncoming();
    view.list.style.cssText = "height:200px;overflow:auto;flex:none";
    const root = view.root;
    root.children = Array.from({ length: 5000 }, (_, i) =>
      view.createNode(makeItem("node" + i, root.item.uri, i, 0), null, root),
    );
    root.expanded = true;
    view.render();
    assert.ok(names(view).length < 80);
    view.select(root.children[4999].id);
    assert.equal(view.list.querySelector(".selected .hierarchy-view-name").textContent, "node4999");
    view.moveDelta(-1);
    assert.equal(view.selectedNode(), root.children[4998]);
    view.collapse(root);
    assert.equal(view.selectedNode(), root);
    assert.deepEqual(names(view), [root.item.name]);
  });

  async function expandRoot(view) {
    lumine.commands.dispatch(view.element, "core:move-right");
    await waitFor(() => view.element.querySelectorAll("li.hierarchy-view-entry").length === 3);
  }

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hierarchy-view-"));
    originPath = path.join(tempDir, "origin.js");
    targetPath = path.join(tempDir, "target.js");
    fs.writeFileSync(originPath, "function alpha() {}\n");
    fs.writeFileSync(targetPath, "function beta() { alpha(); }\nfunction gamma() { alpha(); }\n");

    const pack = await lumine.packages.activatePackage("hierarchy-view");
    mainModule = pack.mainModule;
    editor = await lumine.workspace.open(originPath);

    // A stub of the `ide` service. Calls: one prepared item at the
    // cursor, two incoming callers in another file, no outgoing calls — and
    // `gamma` calls it twice, which is what the count badge reports. Types:
    // Rectangle, with a two-level supertype chain and one subtype, so both
    // directions need more than a single expansion. Type replies are bare
    // item arrays, exactly as the protocol specifies.
    const rootItem = makeItem("alpha", pathToFileURL(originPath).href, 0, 9);
    const typeRoot = makeItem("Rectangle", pathToFileURL(targetPath).href, 0, 7);
    const supertypes = { Rectangle: ["Polygon"], Polygon: ["Shape"], Shape: [] };
    const subtypes = { Rectangle: ["Square"], Square: [] };
    const asTypes = (fromTable, item) =>
      (fromTable[item.name] ?? []).map((name) =>
        makeItem(name, pathToFileURL(targetPath).href, 0, 7),
      );
    respond = async (method, params) => {
      if (method === "textDocument/prepareCallHierarchy") return [rootItem];
      if (method === "textDocument/prepareTypeHierarchy") return [typeRoot];
      if (method === "typeHierarchy/supertypes") return asTypes(supertypes, params.item);
      if (method === "typeHierarchy/subtypes") return asTypes(subtypes, params.item);
      if (method === "callHierarchy/incomingCalls") {
        const uri = pathToFileURL(targetPath).href;
        return [
          {
            from: makeItem("beta", uri, 0, 9),
            fromRanges: [{ start: { line: 0, character: 18 }, end: { line: 0, character: 23 } }],
          },
          {
            from: makeItem("gamma", uri, 1, 9),
            fromRanges: [
              { start: { line: 1, character: 19 }, end: { line: 1, character: 24 } },
              { start: { line: 1, character: 27 }, end: { line: 1, character: 32 } },
            ],
          },
        ];
      }
      if (method === "callHierarchy/outgoingCalls") return [];
      return null;
    };
    session = makeSession(
      t,
      "Stub Server",
      { callHierarchyProvider: true, typeHierarchyProvider: true },
      respond,
    );
    sessions = [session];
    service = { activeSessionsForEditor: async () => sessions };
    serviceDisposable = mainModule.consumeIde(service);
  });

  afterEach(async () => {
    iconRegistration?.dispose();
    serviceDisposable?.dispose();
    await lumine.packages.deactivatePackage("hierarchy-view");
    for (const openEditor of lumine.workspace.getTextEditors()) openEditor.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    // Retries because Windows keeps a directory non-empty until the last handle on a child
    // closes, and `force` swallows only ENOENT.
    await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  describe("workspace serialization", () => {
    it("restores only a validated hierarchy mode and no live LSP tree", async (t) => {
      await lumine.packages.deactivatePackage("hierarchy-view");
      const pack = lumine.packages.getLoadedPackage("hierarchy-view");
      mainModule = pack.mainModule;
      const activate = t.mock.method(mainModule, "activate");
      const originalHasActivatedInitialPackages = lumine.packages.hasActivatedInitialPackages;
      const initialActivation = t.mock.method(
        lumine.packages,
        "hasActivatedInitialPackages",
        () => false,
      );
      const state = {
        deserializer: "hierarchy-view/HierarchyView",
        kind: "type",
        direction: "down",
      };
      const restored = lumine.deserializers.deserialize(state);

      assert.deepEqual(restored.serialize(), state);
      assert.equal(restored.root, null);
      assert.equal(restored.session, null);
      assert.ok(restored.element.querySelectorAll("li.hierarchy-view-entry").length === 0);
      assert.ok(restored.element.textContent.includes("No Types"));
      const empty = restored.element.querySelector(".panel-empty-state");
      assert.equal(empty.querySelector("background-tips .centered").textContent, "No Types");
      assert.equal(empty.contains(restored.element.querySelector(".hierarchy-view-header")), false);
      assert.equal(session.request.mock.callCount(), 0);
      assert.equal(mainModule.getView(), restored);
      assert.equal(lumine.deserializers.deserialize(restored.serialize()), restored);
      assert.equal(activate.mock.callCount(), 0);

      initialActivation.mock.mockImplementation(originalHasActivatedInitialPackages);
      await lumine.packages.activatePackage("hierarchy-view");
      assert.equal(activate.mock.callCount(), 1);
      assert.equal(mainModule.getView(), restored);

      restored.destroy();
      assert.equal(mainModule.view, null);
      const fallback = lumine.deserializers.deserialize({
        deserializer: "hierarchy-view/HierarchyView",
        kind: "unknown",
        direction: "sideways",
        root: { name: "must not be restored" },
      });
      assert.deepEqual(fallback.serialize(), {
        deserializer: "hierarchy-view/HierarchyView",
        kind: "call",
        direction: "up",
      });
      assert.equal(fallback.root, null);
      assert.equal(fallback.session, null);
      assert.equal(session.request.mock.callCount(), 0);
    });
  });

  it("shows the prepared symbol as the tree root in a dock item", async () => {
    editor.setCursorBufferPosition([0, 12]);
    const view = await showIncoming();

    assert.deepEqual(names(view), ["alpha"]);
    assert.equal(
      view.element.querySelector(".hierarchy-view-direction").textContent,
      "Incoming calls",
    );
    // The function kind renders with the same Octicon vocabulary as the outline.
    assert.equal(
      view.element.querySelector(".hierarchy-view-name").classList.contains("icon-gear"),
      true,
    );
    // The dock item is open in the right dock by default.
    assert.ok(lumine.workspace.getRightDock().getPaneItems().includes(view));

    const [, params, options] = requestCalls("textDocument/prepareCallHierarchy")[0].arguments;
    assert.deepEqual(params, {
      textDocument: { uri: pathToFileURL(originPath).href },
      position: { line: 0, character: 12 },
    });
    assert.equal(options.editor, editor);
    assert.equal(options.signal.aborted, true);
  });

  it("uses and live-updates the shared kind icon registry", async () => {
    const view = await showIncoming();
    assert.ok(view.element.querySelector(".hierarchy-view-name.icon-gear") instanceof HTMLElement);

    iconRegistration = lumine.icons.addProvider(
      {
        id: "hierarchy-view-spec",
        handles: ["kind"],
        usesContext: true,
        iconFor(target) {
          return target.context === "hierarchy-view" && target.kind === "function"
            ? Icon.classes(["icon-flame"])
            : null;
        },
      },
      { priority: 100 },
    );
    await waitFor(() => view.element.querySelector(".hierarchy-view-name.icon-flame"));

    iconRegistration.dispose();
    iconRegistration = null;
    await waitFor(() => view.element.querySelector(".hierarchy-view-name.icon-gear"));
  });

  it("lazily expands a node into its callers and caches the result", async () => {
    const view = await showIncoming();
    assert.ok(requestCalls("callHierarchy/incomingCalls").length === 0);

    await expandRoot(view);
    assert.deepEqual(names(view), ["alpha", "beta", "gamma"]);
    const incoming = requestCalls("callHierarchy/incomingCalls");
    assert.equal(incoming.length, 1);
    assert.equal(incoming[0].arguments[1].item.name, "alpha");

    // Collapse and re-expand: the children come from the per-node cache.
    lumine.commands.dispatch(view.element, "core:move-left");
    assert.equal(view.element.querySelectorAll("li.hierarchy-view-entry").length, 1);
    await expandRoot(view);
    assert.deepEqual(names(view), ["alpha", "beta", "gamma"]);
    assert.equal(requestCalls("callHierarchy/incomingCalls").length, 1);
  });

  it("opens the call site when a child entry is confirmed", async (t) => {
    const view = await showIncoming();
    await expandRoot(view);

    lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(
      view.element.querySelector("li.selected .hierarchy-view-name").textContent,
      "beta",
    );

    t.mock.method(lumine.workspace, "open", () => {});
    lumine.commands.dispatch(view.element, "core:confirm");
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lumine.workspace.open.mock.calls,
        [
          targetPath,
          {
            initialLine: 0,
            initialColumn: 9,
            pending: true,
          },
        ],
      ),
    );
  });

  it("reveals transient chrome for confirmation without scrolling the hierarchy", async (t) => {
    const view = await showIncoming();
    // Give the real scrollport its own layout, independent of dock visibility
    // and the height of tree rows in the current theme.
    const viewport = document.createElement("div");
    viewport.style.cssText = "position: fixed; top: 0; left: -1000px; width: 360px; height: 120px";
    globalThis.attachToDOM(viewport);
    viewport.appendChild(view.element);
    view.element.style.width = "360px";
    view.element.style.height = "120px";
    const list = view.list;
    list.style.flex = "0 0 28px";
    list.style.height = "28px";
    list.style.overflowY = "auto";
    list.firstElementChild.style.minHeight = "96px";
    const controller = lumine.scrollbars.attach(list, {
      kind: "panel",
      layout: "overlay",
      policy: "hover",
    });
    try {
      assert.ok(list.clientWidth > 0);
      assert.ok(list.clientHeight > 0);
      assert.ok(list.scrollHeight > list.clientHeight);
      list.scrollTop = 16;
      await waitFor(
        () => controller.publicGeometry?.canScrollVertically && controller.geometry.visible,
      );
      const position = [list.scrollTop, list.scrollLeft];
      assert.equal(position[0], 16);
      assert.equal(controller.layer.classList.contains("is-revealed"), false);
      const reveal = t.mock.method(lumine.scrollbars, "reveal");
      const open = t.mock.method(lumine.workspace, "open", () => {});

      await lumine.commands.dispatch(view.element, "core:confirm");

      assert.ok(open.mock.callCount() > 0);
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[list]],
      );
      assert.equal(reveal.mock.calls.at(-1).result, true);
      assert.equal(controller.layer.classList.contains("is-revealed"), true);
      assert.deepEqual([list.scrollTop, list.scrollLeft], position);
    } finally {
      controller.dispose();
      viewport.remove();
    }
  });

  it("does not reveal for confirmation without a selected node or for background rendering", async (t) => {
    const view = await showIncoming();
    view.selectedId = null;
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    const open = t.mock.method(lumine.workspace, "open", () => {});

    await lumine.commands.dispatch(view.element, "core:confirm");
    view.render();

    assert.equal(open.mock.callCount(), 0);
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("reveals a clicked node once without depending on mutable selection", async (t) => {
    const view = await showIncoming();
    const name = view.list.querySelector(".hierarchy-view-name");
    const position = [view.list.scrollTop, view.list.scrollLeft];
    const open = t.mock.method(lumine.workspace, "open", () => {});
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {
      view.selectedId = "replaced-selection";
    });
    name.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        clientX: name.getBoundingClientRect().left + 1,
      }),
    );
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[view.list]],
    );
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [
        [
          originPath,
          {
            initialLine: 0,
            initialColumn: 9,
            pending: true,
          },
        ],
      ],
    );
    assert.deepEqual([view.list.scrollTop, view.list.scrollLeft], position);
  });

  it("reports clicked expansion and collapse once, excluding background rendering", async (t) => {
    const view = await showIncoming();
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    const clickCaret = () => {
      const entry = view.list.querySelector("li.hierarchy-view-entry");
      const name = entry.querySelector(".hierarchy-view-name");
      entry.firstElementChild.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          clientX: name.getBoundingClientRect().left - 1,
        }),
      );
    };
    clickCaret();
    await waitFor(() => view.list.querySelectorAll("li.hierarchy-view-entry").length === 3);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[view.list]],
    );
    reveal.mock.resetCalls();
    clickCaret();
    assert.equal(view.list.querySelectorAll("li.hierarchy-view-entry").length, 1);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[view.list]],
    );
    reveal.mock.resetCalls();
    view.render();
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("ignores stale nodes, non-file targets and context clicks", async (t) => {
    const view = await showIncoming();
    const node = view.selectedNode();
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    const open = t.mock.method(lumine.workspace, "open", () => {});
    const row = view.list.querySelector("li.hierarchy-view-entry");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 2 }));
    node.item.uri = "untitled:diagnostic";
    view.openSelected();
    view.nodes.delete(node.id);
    view.openNode(node);
    view.toggleNode(node);
    assert.equal(reveal.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
  });

  it("switches direction and re-queries the same root", async () => {
    const view = await showIncoming();
    await expandRoot(view);

    view.element.querySelector(".hierarchy-view-switch").dispatchEvent(new MouseEvent("click"));
    assert.equal(
      view.element.querySelector(".hierarchy-view-direction").textContent,
      "Outgoing calls",
    );
    assert.deepEqual(names(view), ["alpha"]);

    // The stub reports no outgoing calls, so expanding turns the root into a leaf.
    lumine.commands.dispatch(view.element, "core:move-right");
    await waitFor(() => view.element.querySelector("li.hierarchy-view-entry.list-item"));
    assert.equal(requestCalls("callHierarchy/outgoingCalls").length, 1);
    assert.deepEqual(names(view), ["alpha"]);
  });

  it("shows an empty state when the session lacks hierarchy-view support", async () => {
    session.capabilities = {};
    lumine.notifications.clear();
    lumine.commands.dispatch(lumine.views.getView(editor), "hierarchy-view:incoming-calls");

    const notification = await waitFor(() => lumine.notifications.getNotifications()[0]);
    assert.equal(notification.getType(), "info");
    assert.ok(notification.getMessage().includes("does not support call hierarchy"));
    assert.equal(mainModule.view.list.textContent, notification.getMessage());
    assert.equal(mainModule.view.list.querySelector(".dock-loading"), null);
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("shows the prepared type as the tree root", async () => {
    const view = await showSupertypes();

    assert.deepEqual(names(view), ["Rectangle"]);
    assert.equal(view.element.querySelector(".hierarchy-view-direction").textContent, "Supertypes");
    assert.equal(
      view.element.querySelector(".hierarchy-view-direction").classList.contains("icon-arrow-up"),
      true,
    );
    assert.equal(view.getTitle(), "Type Hierarchy");
    assert.equal(view.getIconName(), "organization");
    const [, params, options] = requestCalls("textDocument/prepareTypeHierarchy")[0].arguments;
    assert.deepEqual(params, {
      textDocument: { uri: pathToFileURL(originPath).href },
      position: { line: 0, character: 0 },
    });
    assert.equal(options.editor, editor);
    assert.equal(options.signal.aborted, true);
  });

  it("expands a bare TypeHierarchyItem array, at depth", async () => {
    // supertypes/subtypes answer with the items themselves, not the
    // {from, fromRanges} wrapper call hierarchy uses.
    const view = await showSupertypes();
    await expandSelected(view, 2);
    assert.deepEqual(names(view), ["Rectangle", "Polygon"]);

    lumine.commands.dispatch(view.element, "core:move-down");
    await expandSelected(view, 3);
    assert.deepEqual(names(view), ["Rectangle", "Polygon", "Shape"]);
  });

  it("badges a repeated call site but never a type entry", async () => {
    // A type child has no fromRanges at all, so the badge disappears without
    // the view branching on the hierarchy anywhere.
    const calls = await showIncoming();
    await expandSelected(calls, 3);
    assert.deepEqual(badges(calls), ["2"]);

    const types = await showSupertypes();
    await expandSelected(types, 2);
    assert.deepEqual(badges(types), []);
  });

  it("switches supertypes to subtypes and re-queries the same root", async () => {
    const view = await showSupertypes();
    await expandSelected(view, 2);

    view.element.querySelector(".hierarchy-view-switch").dispatchEvent(new MouseEvent("click"));
    assert.equal(view.element.querySelector(".hierarchy-view-direction").textContent, "Subtypes");
    assert.deepEqual(names(view), ["Rectangle"]);

    await expandSelected(view, 2);
    assert.deepEqual(names(view), ["Rectangle", "Square"]);
    // The prepared item is direction-independent, so no second prepare.
    assert.equal(requestCalls("textDocument/prepareTypeHierarchy").length, 1);
  });

  it("retitles the dock item when the other hierarchy replaces it", async () => {
    // One pane item serves both, so the tab has to be told. It renders the
    // title and icon once and then follows these emitters.
    const view = await showIncoming();
    assert.equal(view.getTitle(), "Call Hierarchy");

    const titles = [];
    const icons = [];
    view.onDidChangeTitle((title) => titles.push(title));
    view.onDidChangeIcon((icon) => icons.push(icon));

    await showSupertypes();
    assert.deepEqual(titles, ["Type Hierarchy"]);
    assert.deepEqual(icons, ["organization"]);
    assert.deepEqual(names(view), ["Rectangle"]);
  });

  it("refuses one hierarchy while still serving the other", async () => {
    session.capabilities = { callHierarchyProvider: true };
    lumine.notifications.clear();
    lumine.commands.dispatch(lumine.views.getView(editor), "hierarchy-view:supertypes");

    const notification = await waitFor(() => lumine.notifications.getNotifications()[0]);
    assert.equal(notification.getMessage(), "The Stub Server does not support type hierarchy.");
    assert.equal(mainModule.view.list.textContent, notification.getMessage());
    assert.equal(mainModule.view.list.querySelector(".dock-loading"), null);

    const view = await showIncoming();
    assert.deepEqual(names(view), ["alpha"]);
  });

  it("asks the server that supports it, not the one that registered first", async (t) => {
    // Two servers on one file is the normal case — a type checker beside a
    // linter. Taking sessions[0] reported the linter's "no call hierarchy" as
    // the file's answer while the checker sat right there.
    const linter = makeSession(t, "Linter", {}, respond);
    sessions = [linter, session];

    const view = await showIncoming();
    assert.deepEqual(names(view), ["alpha"]);
    assert.equal(linter.request.mock.callCount(), 0);
    assert.equal(requestCalls("textDocument/prepareCallHierarchy").length, 1);
  });

  it("honours a capability the server registered dynamically", async () => {
    // A dynamic registration leaves `capabilities` empty, so the old direct
    // read of capabilities.callHierarchyProvider refused a server that in fact
    // serves it. supports() is the only check that sees both.
    session.capabilities = {};
    session.supports = () => true;

    const view = await showIncoming();
    assert.deepEqual(names(view), ["alpha"]);
  });

  it("keeps the whole tree on the session that prepared the root", async (t) => {
    // An item's `data` is opaque and means nothing to another server, so a
    // second capable session must never be handed an expansion.
    const other = makeSession(t, "Other", { callHierarchyProvider: true }, respond);
    sessions = [session, other];

    const view = await showIncoming();
    await expandRoot(view);
    assert.deepEqual(names(view), ["alpha", "beta", "gamma"]);
    assert.equal(other.request.mock.callCount(), 0);
  });

  it("stays generic when several servers are attached and none can serve it", async (t) => {
    sessions = [makeSession(t, "Linter", {}, respond), makeSession(t, "Other", {}, respond)];
    lumine.notifications.clear();
    lumine.commands.dispatch(lumine.views.getView(editor), "hierarchy-view:incoming-calls");

    const notification = await waitFor(() => lumine.notifications.getNotifications()[0]);
    assert.equal(
      notification.getMessage(),
      "No language server for this file supports call hierarchy.",
    );
    assert.equal(mainModule.view.list.textContent, notification.getMessage());
    assert.equal(mainModule.view.list.querySelector(".dock-loading"), null);
  });

  it("notifies when no language server is attached at all", async () => {
    sessions = [];
    lumine.notifications.clear();
    lumine.commands.dispatch(lumine.views.getView(editor), "hierarchy-view:incoming-calls");

    const notification = await waitFor(() => lumine.notifications.getNotifications()[0]);
    assert.equal(notification.getMessage(), "No language server is active for this file.");
    assert.equal(mainModule.view.list.textContent, notification.getMessage());
    assert.equal(mainModule.view.list.querySelector(".dock-loading"), null);
  });

  it("notifies when the server finds no symbol at the cursor", async () => {
    session.request.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })(null),
    );
    lumine.notifications.clear();
    lumine.commands.dispatch(lumine.views.getView(editor), "hierarchy-view:incoming-calls");

    const notification = await waitFor(() => lumine.notifications.getNotifications()[0]);
    assert.equal(notification.getType(), "info");
    assert.equal(notification.getMessage(), "No symbol at cursor");
    assert.equal(mainModule.view.list.textContent, notification.getMessage());
    assert.equal(mainModule.view.list.querySelector(".dock-loading"), null);
  });
});
