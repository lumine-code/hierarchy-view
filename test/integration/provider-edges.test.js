const { beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { CompositeDisposable, Disposable } = require("lumine");

beforeEach((t) => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    if (!(typeof lumine.shell[method]?.mock?.callCount === "function"))
      t.mock.method(lumine.shell, method, async () => {});
  if (!(typeof lumine.application.openWindow?.mock?.callCount === "function"))
    t.mock.method(lumine.application, "openWindow", async () => {});
});

describe("Hierarchy View independent service edges", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, scratch, temporary, leases;
  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("hierarchy-view"))
      await lumine.packages.unloadPackage("hierarchy-view");
    temporary = fs.realpathSync.native(os.tmpdir());
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, "hierarchy-edges-")));
    const file = path.join(scratch, "symbol.txt");
    fs.writeFileSync(file, "symbol\n");
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open(file);
    main = (await lumine.packages.activatePackage("hierarchy-view")).mainModule;
    leases = [];
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    if (lumine.packages.isPackageLoaded("hierarchy-view"))
      await lumine.packages.unloadPackage("hierarchy-view");
    editor?.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(fs.realpathSync.native(scratch)) !== temporary ||
      !path.basename(scratch).startsWith("hierarchy-edges-")
    )
      throw new Error("Hierarchy fixture cleanup escaped its private temporary root");
    // Windows can briefly retain delete-pending entries after watcher teardown.
    await fs.promises.rm(scratch, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  function makeProvider(t, name) {
    const item = {
      name,
      kind: 12,
      uri: pathToFileURL(editor.getPath()).href,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
    };
    const session = {
      supports: () => true,
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([item]),
      ),
    };
    const service = {
      activeSessionsForEditor: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([session]),
      ),
    };
    return { service, session };
  }

  function provide(t, name) {
    const { service, session } = makeProvider(t, name);
    const lease = lumine.packages.serviceHub.provide("ide", "1.0.0", service);
    leases.push(lease);
    return { service, session, lease };
  }
  async function show(name) {
    await lumine.commands.dispatch(editor.getElement(), "hierarchy-view:incoming-calls");
    assert.equal(main.view?.element.querySelector(".hierarchy-view-name")?.textContent, name);
  }

  function expectLookup(service) {
    const lookup = service.activeSessionsForEditor;
    assert.equal(lookup.mock.callCount(), 1);
    const [target, { signal }] = lookup.mock.calls.at(-1).arguments;
    assert.equal(target, editor);
    assert.equal(signal.aborted, true);
  }
  it("restores the earlier live hub when the latest provider withdraws", async (t) => {
    const older = provide(t, "older");
    const newer = provide(t, "newer");
    newer.lease.dispose();
    await show("older");
    expectLookup(older.service);
    assert.equal(newer.session.request.mock.callCount(), 0);
  });
  it("retains the latest hub when an earlier provider withdraws", async (t) => {
    const older = provide(t, "older");
    const newer = provide(t, "newer");
    older.lease.dispose();
    await show("newer");
    expectLookup(newer.service);
    assert.equal(older.session.request.mock.callCount(), 0);
  });
  it("uses the latest hub for an ordinary hierarchy command", async (t) => {
    const older = provide(t, "older");
    const newer = provide(t, "newer");
    await show("newer");
    expectLookup(newer.service);
    assert.equal(older.session.request.mock.callCount(), 0);
  });

  it("routes commands started during IDE provider retirement to the earlier live hub", async (t) => {
    const older = provide(t, "older");
    const retiring = makeProvider(t, "retiring");
    const hub = lumine.packages.serviceHub;
    const activation = { registrations: new CompositeDisposable() };
    const trigger = "spec.before-hierarchy-provider";
    let duringRetirement;
    leases.push(
      activation.registrations,
      hub.consume(
        trigger,
        "1.0.0",
        () =>
          new Disposable(() => {
            duringRetirement = lumine.commands.dispatch(
              editor.element,
              "hierarchy-view:incoming-calls",
            );
          }),
      ),
    );
    hub.provideForActivation(trigger, { "1.0.0": {} }, activation);
    hub.provideForActivation("ide", { "1.0.0": retiring.service }, activation);

    activation.registrations.dispose();
    await duringRetirement;

    assert.equal(retiring.service.activeSessionsForEditor.mock.callCount(), 0);
    assert.equal(older.session.request.mock.callCount(), 1);
    assert.equal(main.view.root.item.name, "older");
  });

  it("keeps an existing tree on its preparing hub and aborts its work when that hub retires", async (t) => {
    const older = provide(t, "older");
    await show("older");
    older.session.request.mock.mockImplementation(() => new Promise(() => {}));
    const view = main.view;
    const pending = view.expand(view.root);
    const { signal } = older.session.request.mock.calls.at(-1).arguments[2];

    const newer = provide(t, "newer");
    assert.equal(signal.aborted, false);
    assert.equal(view.root.item.name, "older");
    assert.equal(newer.session.request.mock.callCount(), 0);

    older.lease.dispose();
    assert.equal(signal.aborted, true);
    await pending;
    assert.equal(view.root, null);
    await show("newer");
  });
});
